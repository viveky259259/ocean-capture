#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { ADAPTERS, adapterById } from "./adapters/index.ts";
import { capture, DEFAULT_GRACE_MINUTES, DEFAULT_SINCE_DAYS, type CaptureReport } from "./capture.ts";
import { EXIT_NOTHING_FOUND, EXIT_OK, EXIT_USAGE, CaptureError } from "./errors.ts";
import { openRepo, relativeTo, tryGit, type Repo } from "./git.ts";
import { hookStatus, installHook, removeHook } from "./hook.ts";
import { LINK_TEXT, search, why, type WhyChat, type WhyResult } from "./query.ts";
import { githubRepository, messages, runGh, share, unshare, type ShareDeps } from "./share.ts";
import { Store, type StoredEvent, type StoredSession } from "./store.ts";

// Reading compressed Codex sessions uses a Node feature that prints an "experimental" warning on some versions.
process.removeAllListeners("warning");

const USAGE = `Usage: capture [command] [options]

Keeps your coding-agent chats next to the commits and lines they produced.

Commands:
  (none), run              Read this repository's chats into the store (any time, also mid-chat)
  why <file>[:<line>]      Which chat and commit last changed a file, or one line of it, and what was asked
  search <words...>        Find past requests by their words
  show <id> [<from>-<to>]  Print a stored chat's requests, or some of its events
  list                     Every stored chat, newest first
  hook install|remove      Capture after every commit / stop doing that
  status                   Where the store is, what is in it, where chats are looked for
  share <id> --pr <n>      Send one chat to your Ocean hub for the review of a pull request (shows it, asks first)
  share --delete <chat_id> Delete a chat you shared from the hub (asks first)

Options:
  --json                   Machine-readable output
  --repo <path>            Repository to work in (default: current folder)
  --store <path>           Store folder (default: .capture in the repository, or CAPTURE_STORE)
  --since <days|all>       capture: only transcripts changed in the last N days (default ${DEFAULT_SINCE_DAYS})
  --agent <name>           capture: only this agent (${ADAPTERS.map((adapter) => adapter.id).join(", ")}); repeatable
  --no-thinking            capture: do not store the agent's thinking (remembered)
  --no-tool-output         capture: do not store what tools printed (remembered)
  --grace <minutes>        capture: how long after a chat's last event a commit can still be its (default ${DEFAULT_GRACE_MINUTES})
  --limit <n>              search, why, list: how many results (default 10)
  --full                   show: do not shorten long events
  --quiet                  capture: print nothing unless something is wrong
  --pr <n>                 share: the pull request the chat belongs to
  --github-repo <o/name>   share: its GitHub repository (default: from the origin remote)
  --dry-run                share: print what would be sent, and send nothing (with --json: only the body)
  --hub <origin>           share: your Ocean hub, e.g. https://hub.example.com (or CAPTURE_HUB)
  -y, --yes                share: send or delete without asking (what is sent is still shown)
  -h, --help               Show this help
  -v, --version            Show the version

Exit codes: 0 done, 1 nothing found, 2 wrong usage, 3 not a git repository, or git or gh failed, 4 store missing or
unreadable, 5 share: sign-in or the hub failed, 6 share: not sent (declined, refused, or not fit to send).
No network: only \`capture share\` uses the network, and only when you run it. It signs in with
CAPTURE_AUTH_CLIENT_ID, CAPTURE_AUTH_DEVICE_URL, CAPTURE_AUTH_TOKEN_URL and, if your hub gives one,
CAPTURE_AUTH_RESOURCE, and what it sends is private to Ocean review, never posted on the pull request.
`;

function usage(message: string, hint = "Run `capture --help` to see the commands."): CaptureError {
  return new CaptureError(EXIT_USAGE, message, hint);
}

function wholeNumber(flag: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) throw usage(`${flag} must be a whole number from 1 to ${max}, got '${raw}'.`);
  return value;
}

function day(iso: string | null): string {
  return iso === null ? "unknown date" : iso.slice(0, 16).replace("T", " ");
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function agentLabel(id: string): string {
  return adapterById(id)?.label ?? id;
}

function print(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function chatLines(chat: WhyChat, indent: string, showLink: boolean): string[] {
  const lines = [`${indent}chat ${chat.id} (${agentLabel(chat.agent)})${chat.request === null ? "" : `, request ${chat.request.n}${chat.wroteLine ? " (wrote this line)" : ""}`}${showLink ? `, link: ${LINK_TEXT[chat.link]}` : ""}`];
  if (chat.request !== null) {
    lines.push(`${indent}asked: "${oneLine(chat.request.text, 160)}"`);
    lines.push(`${indent}read:  capture show ${chat.id} ${chat.request.events[0]}-${chat.request.events[1]}`);
  }
  for (const request of chat.earlier) {
    // With the line's own request shown, the commit's later requests can be listed here too.
    const when = chat.request !== null && request.n > chat.request.n ? "later" : "earlier";
    lines.push(`${indent}${when}, request ${request.n}: "${oneLine(request.text, 140)}"`);
  }
  return lines;
}

function formatWhy(result: WhyResult, hookInstalled: boolean): string {
  const lines = [result.line === null ? result.file : `${result.file}:${result.line}`];
  if (result.uncommittedLine) lines.push("  This line has changes that are not committed yet, so git cannot name a commit for it.");
  for (const commit of result.commits) {
    const renamed = commit.path !== result.file ? `  (then named ${commit.path})` : "";
    lines.push(`  commit ${commit.sha.slice(0, 7)}  ${commit.at.slice(0, 10)}  ${commit.author}  "${oneLine(commit.subject, 80)}"${renamed}`);
    if (commit.afterCapture) lines.push("    not seen by the last `capture` (committed or fetched since), so no chat is linked to it yet");
    else if (commit.chats.length === 0) lines.push("    no stored chat explains this commit");
    for (const chat of commit.chats) lines.push(...chatLines(chat, "    ", true));
    if (commit.moreRunning > 0) lines.push(`    ...and ${commit.moreRunning} more chats were running at the time`);
  }
  if (result.uncommitted.length > 0) {
    lines.push("  edited in a chat, not in a linked commit yet:");
    for (const chat of result.uncommitted) lines.push(...chatLines(chat, "    ", false));
  }
  if (result.commits.length === 0 && result.uncommitted.length === 0 && !result.uncommittedLine) lines.push("  git has no commit for this file yet.");
  if (result.afterCapture) {
    lines.push("", "If an agent chat made it, run `capture` to link it, then ask again.");
    if (!hookInstalled) lines.push("`capture hook install` does that after every commit.");
  } else if (!result.explained) {
    lines.push("", "No stored chat explains this. If an agent wrote it, run `capture` and ask again;", "chats older than 30 days need `capture --since all`.");
  }
  return lines.join("\n");
}

function formatEvent(event: StoredEvent, full: boolean): string {
  const label = event.kind === "tool" ? `tool ${event.tool ?? ""}`.trim() : event.kind;
  const text = full || event.text.length <= 800 ? event.text : `${event.text.slice(0, 800)}\n[... ${event.text.length - 800} more characters, use --full ...]`;
  const body = text
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `[${event.n}] ${label}${event.at === null ? "" : `  ${day(event.at)}`}\n${body}`;
}

function formatSession(session: StoredSession): string {
  const lines = [
    `${session.id}  ${agentLabel(session.agent)}  ${day(session.startedAt)} to ${day(session.endedAt)}${session.branch === null ? "" : `  branch ${session.branch}`}`,
    session.title === null ? "" : `"${oneLine(session.title, 100)}"`,
    `${session.events.length} events, ${session.requests.length} requests, ${session.commits.length} linked commits, ${session.redactions} redactions`,
    "",
    "Requests:",
  ];
  for (const request of session.requests) {
    lines.push(`  ${String(request.n).padStart(2)}. events ${request.event}-${request.lastEvent}  ${oneLine(request.text, 110)}`);
    for (const commit of session.commits.filter((candidate) => candidate.request === request.n)) {
      lines.push(`      commit ${commit.sha.slice(0, 7)} "${oneLine(commit.subject, 70)}" (${LINK_TEXT[commit.how]})`);
    }
  }
  const loose = session.commits.filter((commit) => commit.request === null);
  for (const commit of loose) lines.push(`  commit ${commit.sha.slice(0, 7)} "${oneLine(commit.subject, 70)}" (${LINK_TEXT[commit.how]})`);
  lines.push("", `Read events with: capture show ${session.id} 1-${Math.min(session.events.length, 20)}`);
  return lines.filter((line, i) => line.length > 0 || i > 1).join("\n");
}

function formatCapture(report: CaptureReport): string {
  const lines: string[] = [];
  if (report.created) lines.push(`Created the store at ${report.store}${report.excluded ? " (added to .git/info/exclude, so git ignores it)" : ""}.`);
  for (const entry of report.stored) {
    lines.push(`  ${entry.change.padEnd(8)} ${entry.id}  ${entry.requests} requests, ${entry.commits} commits  ${entry.title === null ? "" : `"${oneLine(entry.title, 60)}"`}`);
  }
  lines.push(
    `${report.stored.length} chats stored or updated, ${report.unchanged} unchanged, ${report.totalChats} in the store. ${report.redactions} secrets blanked.`,
  );
  if (report.totalChats === 0) {
    lines.push("", "No chat of this repository was found. Capture looked in:");
    for (const [agent, folders] of Object.entries(report.locations)) lines.push(`  ${agentLabel(agent)}: ${folders.join(", ")} (${report.scanned[agent] ?? 0} transcripts)`);
    lines.push("Start a chat with a coding agent from inside this folder, ask it to change a file, then run `capture` again.");
    lines.push("Chats older than 30 days need `capture --since all`.");
  } else if (report.stored.length > 0) {
    lines.push("Next: capture why <file>:<line>");
  }
  for (const warning of report.warnings.slice(0, 5)) lines.push(`warning: ${warning}`);
  if (report.warnings.length > 5) lines.push(`warning: ...and ${report.warnings.length - 5} more`);
  return lines.join("\n");
}

/** `src/a.ts:12` to a repository-relative path and a line. A Windows drive letter's colon is not a line. */
function parseTarget(repo: Repo, cwd: string, target: string): { file: string; line: number | null } {
  const match = /^(.*?):(\d+)$/.exec(target);
  const rawFile = match?.[1] !== undefined && match[1].length > 0 ? match[1] : target;
  const line = match?.[2] !== undefined && match[1] !== undefined && match[1].length > 0 ? Number(match[2]) : null;
  if (line !== null && line < 1) throw usage(`Line numbers start at 1, got ${line}.`);
  const absolute = isAbsolute(rawFile) ? rawFile : resolve(cwd, rawFile);
  const relative = relativeTo(repo.root, absolute);
  if (relative === null || relative.length === 0) throw usage(`${rawFile} is not a file inside ${repo.root}.`, "Give a path to a file in this repository, for example `capture why src/app.js:10`.");
  return { file: relative, line };
}

/** Asks on stderr and reads one line of stdin, a terminal or a pipe. Only "y" or "yes" is a yes; end of input is a no. */
async function askOnStdin(question: string): Promise<boolean> {
  process.stderr.write(question);
  const lines = createInterface({ input: process.stdin, terminal: false });
  const answer = await new Promise<string>((resolveAnswer) => {
    lines.once("line", resolveAnswer);
    lines.once("close", () => resolveAnswer(""));
  });
  lines.close();
  return /^\s*y(?:es)?\s*$/i.test(answer);
}

function run(argv: readonly string[]): number | Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      allowNegative: true,
      options: {
        json: { type: "boolean", default: false },
        repo: { type: "string" },
        store: { type: "string" },
        since: { type: "string" },
        agent: { type: "string", multiple: true },
        thinking: { type: "boolean" },
        "tool-output": { type: "boolean" },
        grace: { type: "string" },
        limit: { type: "string" },
        full: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        pr: { type: "string" },
        "github-repo": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        hub: { type: "string" },
        delete: { type: "string" },
        yes: { type: "boolean", short: "y", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error: unknown) {
    throw usage(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  // With no command the tool does what it is named for.
  const [command = "run", ...rest] = positionals;
  if (values.help || command === "help") {
    print(USAGE);
    return EXIT_OK;
  }
  if (values.version) {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    print(manifest.version);
    return EXIT_OK;
  }
  const cwd = values.repo === undefined ? process.cwd() : resolve(values.repo);
  if (!existsSync(cwd)) throw usage(`The folder ${cwd} does not exist.`, "Check the path given to --repo.");
  const json = (value: unknown): void => print(JSON.stringify(value, null, 2));
  const limit = wholeNumber("--limit", values.limit, 10, 1000);

  switch (command) {
    case "run":
    case "capture": {
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      for (const agent of values.agent ?? []) {
        if (adapterById(agent) === undefined) throw usage(`Unknown agent '${agent}'.`, `Known agents: ${ADAPTERS.map((adapter) => adapter.id).join(", ")}.`);
      }
      const remembered = store.exists() ? store.readConfig() : { thinking: true, toolOutput: true };
      const sinceDays = values.since === "all" ? null : wholeNumber("--since", values.since, DEFAULT_SINCE_DAYS, 36_500);
      const report = capture(repo, store, {
        agents: values.agent ?? [],
        sinceDays,
        graceMinutes: wholeNumber("--grace", values.grace, DEFAULT_GRACE_MINUTES, 100_000),
        config: { thinking: values.thinking ?? remembered.thinking, toolOutput: values["tool-output"] ?? remembered.toolOutput },
        env: process.env,
      });
      if (values.json) json(report);
      else if (!values.quiet) print(formatCapture(report));
      else for (const warning of report.warnings) process.stderr.write(`capture: ${warning}\n`);
      return EXIT_OK;
    }
    case "why": {
      const [target, ...extra] = rest;
      if (target === undefined || extra.length > 0) throw usage("why needs one file, with an optional line.", "Example: capture why src/app.js:10");
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      store.requireExisting();
      const { file, line } = parseTarget(repo, process.cwd(), target);
      if (!existsSync(resolve(repo.root, file)) && line !== null) throw usage(`${file} does not exist in this repository.`, "Check the spelling; paths are relative to where you are.");
      const result = why(repo, store, file, line, limit);
      if (result.commits.length === 0 && result.uncommitted.length === 0 && !existsSync(resolve(repo.root, file))) {
        throw usage(`${file} does not exist in this repository, and git has no history for it.`, "Check the spelling; paths are relative to where you are.");
      }
      if (values.json) json(result);
      else print(formatWhy(result, hookStatus(repo).installed));
      return result.explained ? EXIT_OK : EXIT_NOTHING_FOUND;
    }
    case "search": {
      if (rest.length === 0) throw usage("search needs at least one word.", "Example: capture search login redirect");
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      store.requireExisting();
      const hits = search(store, rest.join(" "), limit);
      if (values.json) json({ query: rest.join(" "), hits });
      else if (hits.length === 0) print(`No stored request mentions '${rest.join(" ")}'. Try fewer or different words, or run \`capture\` first.`);
      else {
        print(
          hits
            .map((hit, i) =>
              [
                `${i + 1}. ${hit.id} request ${hit.request.n}  ${day(hit.request.at)}${hit.commits.length > 0 ? `  commits ${hit.commits.map((sha) => sha.slice(0, 7)).join(", ")}` : ""}`,
                `   asked: "${oneLine(hit.request.text, 140)}"`,
                hit.snippet.length > 0 ? `   match: ${oneLine(hit.snippet, 200)}` : "",
                `   read:  capture show ${hit.id} ${hit.request.events[0]}-${hit.request.events[1]}`,
              ]
                .filter((line) => line.length > 0)
                .join("\n"),
            )
            .join("\n"),
        );
      }
      return hits.length > 0 ? EXIT_OK : EXIT_NOTHING_FOUND;
    }
    case "show": {
      const [id, range, ...extra] = rest;
      if (id === undefined || extra.length > 0) throw usage("show needs a chat id, and optionally a range of events.", "Example: capture show claude-5e6f7a8b9c 1-20. `capture list` prints the ids.");
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      store.requireExisting();
      const session = store.resolveSession(id);
      if (range === undefined) {
        if (values.json) json(session);
        else print(formatSession(session));
        return EXIT_OK;
      }
      const match = /^(\d+)(?:-(\d+))?$/.exec(range);
      if (match?.[1] === undefined) throw usage(`'${range}' is not a range of events.`, "Write it as FROM-TO, for example 1-20, or a single number.");
      const from = Number(match[1]);
      const to = match[2] === undefined ? from : Number(match[2]);
      const events = session.events.filter((event) => event.n >= from && event.n <= to);
      if (events.length === 0) {
        throw new CaptureError(EXIT_NOTHING_FOUND, `${session.id} has no events ${range}.`, `It has events 1 to ${session.events.length}.`);
      }
      if (values.json) json({ id: session.id, agent: session.agent, title: session.title, events });
      else print(events.map((event) => formatEvent(event, values.full)).join("\n\n"));
      return EXIT_OK;
    }
    case "list": {
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      store.requireExisting();
      const sessions = Object.values(store.readIndex().sessions)
        .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))
        .slice(0, values.limit === undefined ? 50 : limit);
      if (values.json) json({ sessions });
      else if (sessions.length === 0) print("The store is empty. Run `capture`.");
      else {
        print(sessions.map((s) => `${s.id.padEnd(18)} ${day(s.endedAt)}  ${String(s.requests).padStart(3)} requests ${String(s.commits).padStart(3)} commits  ${oneLine(s.title ?? "", 70)}`).join("\n"));
      }
      return EXIT_OK;
    }
    case "hook": {
      const [action, ...extra] = rest;
      const repo = openRepo(cwd);
      if (extra.length > 0 || (action !== "install" && action !== "remove" && action !== "status")) throw usage("hook needs install, remove or status.", "Example: capture hook install");
      const status =
        action === "install"
          ? installHook(repo, process.execPath, realpathSync(fileURLToPath(import.meta.url)), values.store === undefined ? undefined : resolve(values.store))
          : action === "remove"
            ? removeHook(repo)
            : hookStatus(repo);
      if (values.json) json(status);
      else if (action === "install") print(`Installed: git will run \`capture\` after every commit (${status.path}).\nUndo with: capture hook remove`);
      else if (action === "remove") print("removed" in status && status.removed ? `Removed Capture's hook from ${status.path}.` : "Capture's hook was not installed; nothing to remove.");
      else print(status.installed ? `Installed in ${status.path}.` : "Not installed. `capture hook install` captures after every commit.");
      return EXIT_OK;
    }
    case "status": {
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      const index = store.exists() ? store.readIndex() : null;
      const discover = { home: homedir(), env: process.env };
      const status = {
        repository: repo.root,
        store: store.dir,
        storeExists: store.exists(),
        chats: index === null ? 0 : Object.keys(index.sessions).length,
        linkedCommits: index === null ? 0 : Object.keys(index.commits).length,
        config: store.exists() ? store.readConfig() : null,
        hook: hookStatus(repo),
        agents: ADAPTERS.map((adapter) => ({ id: adapter.id, label: adapter.label, locations: adapter.locations(discover).map((folder) => ({ folder, exists: existsSync(folder) })) })),
      };
      if (values.json) json(status);
      else {
        print(
          [
            `Repository: ${status.repository}`,
            `Store:      ${status.store}${status.storeExists ? `  (${status.chats} chats, ${status.linkedCommits} linked commits)` : "  (not created yet: run `capture`)"}`,
            status.config === null ? "" : `Keeps:      thinking ${status.config.thinking ? "yes" : "no"}, tool output ${status.config.toolOutput ? "yes" : "no"}`,
            `Hook:       ${status.hook.installed ? "installed" : "not installed"}`,
            ...status.agents.map((agent) => `${`${agent.label}:`.padEnd(12)}${agent.locations.map((location) => `${location.folder} ${location.exists ? "(found)" : "(not found)"}`).join(", ")}`),
          ]
            .filter((line) => line.length > 0)
            .join("\n"),
        );
      }
      return EXIT_OK;
    }
    case "share": {
      const deps: ShareDeps = {
        gh: runGh,
        fetch: globalThis.fetch,
        sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
        now: () => Date.now(),
        confirm: askOnStdin,
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
        env: process.env,
        home: homedir(),
      };
      if (values.delete !== undefined) {
        if (rest.length > 0) throw usage("--delete takes a hub chat id instead of a stored chat: give one or the other.", "Example: capture share --delete chat_01JX... (the id `capture share` printed).");
        return unshare({ chatId: values.delete, yes: values.yes, json: values.json, hub: values.hub }, deps);
      }
      const [id, ...extra] = rest;
      if (id === undefined || extra.length > 0) throw usage("share needs one chat id and --pr.", "Example: capture share claude-5e6f7a8b9c --pr 42 --dry-run");
      if (values.pr === undefined || !/^[1-9][0-9]{0,15}$/.test(values.pr)) throw usage(`--pr must be a pull request number, got '${values.pr ?? ""}'.`, "Example: capture share claude-5e6f7a8b9c --pr 42");
      const repo = openRepo(cwd);
      const store = Store.locate(repo, values.store, process.env);
      store.requireExisting();
      const before = storedBefore(store, id);
      refreshBeforeShare(repo, store);
      const session = store.resolveSession(id);
      const added = before?.id === session.id ? messages(session).length - before.messages : 0;
      const given = values["github-repo"];
      if (given !== undefined && !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(given)) throw usage(`--github-repo must be owner/name, got '${given}'.`);
      const origin = tryGit(repo.root, ["remote", "get-url", "origin"]);
      return share(
        {
          session,
          added,
          repository: given ?? (origin === null ? null : githubRepository(origin)),
          pr: Number(values.pr),
          dryRun: values["dry-run"],
          json: values.json,
          yes: values.yes,
          hub: values.hub,
        },
        deps,
      );
    }
    default:
      throw usage(`Unknown command '${command}'.`);
  }
}

/** How much of the chat was stored before the refresh; null when no single stored chat matches yet. */
function storedBefore(store: Store, id: string): { id: string; messages: number } | null {
  try {
    const session = store.resolveSession(id);
    return { id: session.id, messages: messages(session).length };
  } catch (error: unknown) {
    // The refresh may store the chat; if it does not, the same lookup after it reports the error.
    if (error instanceof CaptureError) return null;
    throw error;
  }
}

/**
 * Captures once more before a share. The commit hook runs in the middle of a chat, so whatever was said after the
 * last commit is not stored yet. A refresh that fails never stops a share: the preview shows exactly what will go.
 */
function refreshBeforeShare(repo: Repo, store: Store): void {
  try {
    const { warnings } = capture(repo, store, {
      agents: [],
      sinceDays: DEFAULT_SINCE_DAYS,
      graceMinutes: DEFAULT_GRACE_MINUTES,
      config: store.readConfig(),
      env: process.env,
    });
    for (const warning of warnings) process.stderr.write(`capture: ${warning}\n`);
  } catch (error: unknown) {
    process.stderr.write(`capture: the chat could not be refreshed (${error instanceof Error ? error.message : String(error)}); sharing the copy stored earlier.\n`);
  }
}

async function main(): Promise<void> {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error: unknown) {
    if (error instanceof CaptureError) {
      process.stderr.write(`capture: ${error.message}\n${error.hint}\n`);
      process.exitCode = error.exitCode;
      return;
    }
    process.stderr.write(`capture: unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\nThis is a bug in Capture. Please report it with the command you ran.\n`);
    process.exitCode = 70;
  }
}

void main();
