import { isAbsolute, posix } from "node:path";

/** Tool names whose input is a shell command: Claude Code's `Bash`, Codex's shell calls. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "shell", "exec_command", "local_shell", "local_shell_call", "shell_command", "container.exec"]);

/** A file a shell command wrote, and the lines it put there when the command says them (a heredoc, an echo). */
export interface ShellWrite {
  path: string;
  added: string[];
}

interface Word {
  text: string;
  /** Holds a variable, a command substitution or a glob: what it names is not known from the text. */
  dynamic: boolean;
}

interface Redirect {
  op: string;
  fd: string | null;
  target: Word;
}

interface Command {
  words: Word[];
  redirects: Redirect[];
  /** What heredocs fed this command, in order. */
  stdin: string[];
  /** How many subshells `( ... )` it runs in: a `cd` inside one does not move the commands after it. */
  depth: number;
}

interface PendingHeredoc {
  command: Command;
  delimiter: string;
  stripTabs: boolean;
}

/**
 * Splits a shell script into simple commands with their words, redirections and heredoc bodies. Covers what agents
 * write (quotes, escapes, `&&`, pipes, heredocs, `$(...)`); anything it cannot read is marked dynamic, never guessed.
 */
function parse(script: string, tildeIsHome: boolean): Command[] {
  const commands: Command[] = [];
  let depth = 0;
  let command: Command = { words: [], redirects: [], stdin: [], depth };
  let word: Word | null = null;
  let pendingOp: { op: string; fd: string | null } | null = null;
  const heredocs: PendingHeredoc[] = [];
  let i = 0;

  const endWord = (): void => {
    if (word === null) return;
    if (pendingOp !== null) {
      if (pendingOp.op === "<<" || pendingOp.op === "<<-") {
        heredocs.push({ command, delimiter: word.text, stripTabs: pendingOp.op === "<<-" });
      } else {
        command.redirects.push({ op: pendingOp.op, fd: pendingOp.fd, target: word });
      }
      pendingOp = null;
    } else {
      command.words.push(word);
    }
    word = null;
  };
  const endCommand = (): void => {
    endWord();
    pendingOp = null;
    if (command.words.length > 0 || command.redirects.length > 0) commands.push(command);
    command = { words: [], redirects: [], stdin: [], depth };
  };
  const current = (): Word => (word ??= { text: "", dynamic: false });
  /** Reads `$(...)`, `${...}` or a backtick span starting at `start`, returns the index after it. */
  const balanced = (start: number, open: string, close: string): number => {
    let depth = 0;
    for (let j = start; j < script.length; j += 1) {
      const c = script[j];
      if (c === open) depth += 1;
      else if (c === close) {
        depth -= 1;
        if (depth === 0) return j + 1;
      }
    }
    return script.length;
  };
  const readHeredocBodies = (): void => {
    // `i` is at the newline that ends the line holding the `<<`.
    for (const pending of heredocs.splice(0)) {
      const lines: string[] = [];
      while (i < script.length) {
        const end = script.indexOf("\n", i + 1);
        const line = script.slice(i + 1, end === -1 ? script.length : end);
        i = end === -1 ? script.length : end;
        const compared = pending.stripTabs ? line.replace(/^\t+/, "") : line;
        if (compared === pending.delimiter) break;
        lines.push(compared);
      }
      pending.command.stdin.push(lines.join("\n"));
    }
  };

  while (i < script.length) {
    const c = script[i] ?? "";
    if (c === "\n") {
      endCommand();
      if (heredocs.length > 0) readHeredocBodies();
      i += 1;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i += 1;
    } else if (word === null && command.words.length === 0 && (script.startsWith("((", i) || /^\[\[\s/.test(script.slice(i, i + 3)))) {
      // `(( n > 3 ))` and `[[ $a > b ]]` compare; their `>` writes nothing. Skipped whole.
      const close = script.startsWith("((", i) ? "))" : "]]";
      const end = script.indexOf(close, i + 2);
      i = end === -1 ? script.length : end + 2;
    } else if (c === "#" && word === null) {
      while (i < script.length && script[i] !== "\n") i += 1;
    } else if (c === ";" || c === "|" || c === "(" || c === ")" || (c === "&" && script[i + 1] !== ">")) {
      endCommand();
      if (c === "(") depth += 1;
      else if (c === ")") depth = Math.max(0, depth - 1);
      command.depth = depth;
      i += c === "&" || c === "|" ? (script[i + 1] === c || script[i + 1] === "&" ? 2 : 1) : 1;
    } else if (c === ">" || c === "<" || c === "&") {
      // A word of digits right before `>` is the file descriptor it redirects.
      const w = word as Word | null;
      const fd = w !== null && /^\d+$/.test(w.text) && !w.dynamic ? w.text : null;
      if (fd !== null) word = null;
      else endWord();
      const ahead = script.slice(i, i + 3);
      let op: string;
      if (ahead.startsWith("&>>")) op = ">>";
      else if (ahead.startsWith("&>")) op = ">";
      else if (ahead.startsWith(">&") || ahead.startsWith("<&")) op = "dup";
      else if (ahead.startsWith("<<<")) op = "<<<";
      else if (ahead.startsWith("<<-")) op = "<<-";
      else op = [">>", ">|", "<<", "<>"].find((candidate) => ahead.startsWith(candidate)) ?? c;
      i += c === "&" ? op.length + 1 : op === "dup" ? 2 : op.length;
      if (op === "dup") {
        // `2>&1`, `>&2`: a descriptor, not a file.
        while (i < script.length && /[0-9-]/.test(script[i] ?? "")) i += 1;
      } else {
        pendingOp = { op, fd };
      }
    } else if (c === "'") {
      const end = script.indexOf("'", i + 1);
      current().text += script.slice(i + 1, end === -1 ? script.length : end);
      i = end === -1 ? script.length : end + 1;
    } else if (c === '"') {
      const w = current();
      i += 1;
      while (i < script.length && script[i] !== '"') {
        const d = script[i] ?? "";
        if (d === "\\" && i + 1 < script.length) {
          const next = script[i + 1] ?? "";
          w.text += '"\\$`\n'.includes(next) ? (next === "\n" ? "" : next) : `\\${next}`;
          i += 2;
        } else if (d === "$" || d === "`") {
          w.dynamic = true;
          const end = d === "`" ? script.indexOf("`", i + 1) + 1 || script.length : script[i + 1] === "(" ? balanced(i + 1, "(", ")") : script[i + 1] === "{" ? balanced(i + 1, "{", "}") : i + 1;
          w.text += script.slice(i, end);
          i = end;
        } else {
          w.text += d;
          i += 1;
        }
      }
      i += 1;
    } else if (c === "\\") {
      if (script[i + 1] !== "\n") current().text += script[i + 1] ?? "";
      i += 2;
    } else if (c === "$" || c === "`") {
      const w = current();
      w.dynamic = true;
      const end = c === "`" ? script.indexOf("`", i + 1) + 1 || script.length : script[i + 1] === "(" ? balanced(i + 1, "(", ")") : script[i + 1] === "{" ? balanced(i + 1, "{", "}") : i + 1;
      w.text += script.slice(i, end);
      i = end;
    } else {
      const w = current();
      // `~user` and, in a live command, `~` itself name a folder the text does not say.
      const homeTilde = tildeIsHome && /^(?:[/\s;&|()<>]|$)/.test(script[i + 1] ?? "");
      if (c === "*" || c === "?" || c === "[" || (c === "~" && w.text.length === 0 && !homeTilde)) w.dynamic = true;
      w.text += c;
      i += 1;
    }
  }
  endCommand();
  return commands;
}

/** Commands that only run the one after them. */
const WRAPPERS = new Set(["sudo", "command", "env", "time", "nohup", "exec"]);

function positional(words: readonly Word[]): Word[] {
  return words.filter((w) => !w.text.startsWith("-") || w.text === "-");
}

/** `\n` and `\t` as printf and `echo -e` write them. */
function unescape(text: string): string {
  return text.replaceAll("\\n", "\n").replaceAll("\\t", "\t");
}

/** The lines a command wrote, split and kept like an edit's added lines: short lines prove nothing. */
function lines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 4);
}

/** The files named in `sed -i` / `perl -i` arguments, after the script. */
function inPlaceFiles(name: string, args: readonly Word[]): Word[] | null {
  let inPlace = false;
  let scriptGiven = false;
  const rest: Word[] = [];
  for (let k = 0; k < args.length; k += 1) {
    const arg = args[k];
    if (arg === undefined) continue;
    const text = arg.text;
    if (text === "--") continue;
    if (text.startsWith("-") && text.length > 1) {
      if (name === "sed") {
        if (text === "-e" || text === "-f" || text === "--expression" || text === "--file") {
          scriptGiven = true;
          k += 1;
        } else if (text.startsWith("--expression=") || text.startsWith("--file=")) {
          scriptGiven = true;
        } else if (text === "-i") {
          inPlace = true;
          // BSD sed: `-i ''` or `-i .bak` gives the backup suffix as the next word.
          const next = args[k + 1];
          if (next !== undefined && (next.text === "" || /^\.[\w.-]*$/.test(next.text))) k += 1;
        } else if (text.startsWith("--in-place") || /^-[a-zA-Z]*i/.test(text)) {
          inPlace = true;
        }
      } else {
        // perl: `-pi -e script`, `-pie script`, `-i.bak`.
        const flags = text.slice(1);
        if (/^[a-zA-Z]*i/.test(flags)) inPlace = true;
        if (/^[a-zA-Z]*e$/.test(flags)) {
          scriptGiven = true;
          k += 1;
        }
      }
      continue;
    }
    rest.push(arg);
  }
  if (!inPlace) return null;
  return scriptGiven ? rest : rest.slice(1);
}

export interface ShellWritesOptions {
  /**
   * The text was stored with the user's home folder written as `~` (see redact.ts), so a leading `~/` is that known
   * folder, not something to guess at, and a path under it is as good as an absolute one.
   */
  tildeIsHome?: boolean;
}

/**
 * The files a shell command writes, as far as its text says: output redirection (`>`, `>>`), `tee`, `sed -i`,
 * `perl -i`, `cp`, `mv`, `rm`, `touch`, `git mv`, `git rm`. Paths are as written, joined to a `cd` the same command
 * made. A path built from a variable or a glob is left out: Capture does not guess. A program that edits files
 * itself (a formatter, `npm install`, a Python script) is not seen.
 */
export function shellWrites(script: string, options: ShellWritesOptions = {}): ShellWrite[] {
  const tildeIsHome = options.tildeIsHome === true;
  const rooted = (path: string): boolean => isAbsolute(path) || (tildeIsHome && (path === "~" || path.startsWith("~/")));
  // A patch sent through the shell (`apply_patch`) is code, not shell: its `=>` and `>` write nothing. Its files
  // are read from the patch headers.
  if (script.includes("*** Begin Patch")) return [];
  const found = new Map<string, Set<string>>();
  /** The folder relative paths are in: "" for the event's own folder, null once a `cd` went somewhere unknown. */
  let folder: string | null = "";
  const add = (target: Word, added: readonly string[]): void => {
    if (target.dynamic || target.text.length === 0 || target.text.startsWith("/dev/")) return;
    let path = target.text;
    if (!rooted(path)) {
      if (folder === null) return;
      path = folder.length === 0 ? posix.normalize(path) : posix.join(folder, path);
    }
    const entry = found.get(path) ?? new Set<string>();
    for (const line of added) entry.add(line);
    found.set(path, entry);
  };

  const outer: (string | null)[] = [];
  for (const command of parse(script, tildeIsHome)) {
    // Entering a subshell keeps the folder it started in; leaving it goes back there.
    while (outer.length < command.depth) outer.push(folder);
    while (outer.length > command.depth) folder = outer.pop() ?? null;
    let words = command.words;
    while (words.length > 0 && (WRAPPERS.has(words[0]?.text ?? "") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]?.text ?? ""))) words = words.slice(1);
    const name = posix.basename(words[0]?.text ?? "");
    const args = words.slice(1);
    const stdin = command.stdin.join("\n");

    if (name === "cd") {
      const target = args[0];
      if (target === undefined || target.dynamic || target.text === "-") folder = null;
      else if (rooted(target.text)) folder = posix.normalize(target.text);
      else if (folder !== null) folder = folder.length === 0 ? posix.normalize(target.text) : posix.join(folder, target.text);
      continue;
    }

    let written: string[] = [];
    if (name === "cat" && stdin.length > 0) written = lines(stdin);
    else if (name === "echo" || name === "printf") written = lines(unescape(positional(args).map((w) => w.text).join(name === "echo" ? " " : "")));
    for (const redirect of command.redirects) {
      if ((redirect.op === ">" || redirect.op === ">>" || redirect.op === ">|") && (redirect.fd === null || redirect.fd === "1")) add(redirect.target, written);
    }

    if (name === "tee") for (const target of positional(args)) add(target, lines(stdin));
    else if (name === "sed" || name === "perl") for (const target of inPlaceFiles(name, args) ?? []) add(target, []);
    else if ((name === "cp" || name === "install") && !args.some((w) => w.text === "-t" || w.text.startsWith("--target-directory"))) {
      // With `-t DIR` the destination comes first; the files it makes are not named, so none is claimed.
      const paths = positional(args);
      const destination = paths.at(-1);
      if (paths.length >= 2 && destination !== undefined) add(destination, []);
    } else if (name === "mv" || name === "rm" || name === "touch" || name === "truncate" || name === "unlink") {
      for (const target of positional(args)) add(target, []);
    } else if (name === "git" && (args[0]?.text === "mv" || args[0]?.text === "rm")) {
      for (const target of positional(args.slice(1))) add(target, []);
    }
  }
  return [...found].map(([path, added]) => ({ path, added: [...added] }));
}
