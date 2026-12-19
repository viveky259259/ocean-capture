import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { CaptureError, EXIT_GIT } from "./errors.ts";

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** Runs git with an argument vector (never a shell string). Returns stdout, or null when git exits non-zero. */
export function tryGit(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", ["--no-optional-locks", "-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error: unknown) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
      throw new CaptureError(EXIT_GIT, "git was not found on your PATH.", "Install git (https://git-scm.com/downloads), open a new terminal, and try again.");
    }
    return null;
  }
}

export function git(cwd: string, args: readonly string[]): string {
  const output = tryGit(cwd, args);
  if (output === null) throw new CaptureError(EXIT_GIT, `git ${args.slice(0, 3).join(" ")} failed in ${cwd}.`, "Run the same git command yourself to see why.");
  return output;
}

/** A path resolved through symlinks as far as it exists, with forward slashes and no trailing slash. */
export function canonicalPath(path: string): string {
  let head = resolve(path);
  let tail = "";
  for (;;) {
    try {
      head = realpathSync.native(head);
      break;
    } catch {
      // Gone or never there: resolve the nearest folder that exists and keep the rest as spelled.
      const parent = dirname(head);
      if (parent === head) break;
      tail = tail.length === 0 ? basename(head) : `${basename(head)}/${tail}`;
      head = parent;
    }
  }
  const forward = head.replaceAll("\\", "/").replace(/\/+$/, "");
  return tail.length === 0 ? forward : `${forward}/${tail}`;
}

/** macOS and Windows file systems ignore case by default, so paths are compared without it there. */
function comparable(path: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
}

export function samePath(a: string, b: string): boolean {
  return comparable(canonicalPath(a)) === comparable(canonicalPath(b));
}

/** The part of `path` below `root` with forward slashes, "" for the root itself, or null when it is outside. */
export function relativeTo(root: string, path: string): string | null {
  const a = canonicalPath(root);
  const b = canonicalPath(path);
  if (comparable(a) === comparable(b)) return "";
  return comparable(b).startsWith(`${comparable(a)}/`) ? b.slice(a.length + 1) : null;
}

export interface Repo {
  /** Top of the checkout the command runs in. */
  readonly root: string;
  /** The repository's shared .git folder (the same for every worktree). */
  readonly commonDir: string;
  /** Every checkout of this repository: the main one and each worktree. */
  readonly checkouts: readonly string[];
}

export function openRepo(path: string): Repo {
  const top = tryGit(path, ["rev-parse", "--show-toplevel"])?.trim();
  if (top === undefined || top.length === 0) {
    throw new CaptureError(EXIT_GIT, `${path} is not inside a git repository.`, "cd into your project folder, or run `git init` there first, then try again.");
  }
  const root = resolve(top);
  const common = git(root, ["rev-parse", "--git-common-dir"]).trim();
  const commonDir = isAbsolute(common) ? resolve(common) : resolve(root, common);
  const checkouts = [root];
  for (const line of (tryGit(root, ["worktree", "list", "--porcelain"]) ?? "").split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const checkout = resolve(line.slice("worktree ".length).trim());
    if (!checkouts.some((known) => samePath(known, checkout))) checkouts.push(checkout);
  }
  return { root, commonDir, checkouts };
}

export interface CommitFile {
  path: string;
  /** Line ranges in the commit's version of the file, 1-based and inclusive. Empty for a deletion or a binary file. */
  ranges: [number, number][];
  /** The lines the commit added, trimmed. Only used while linking; never stored. */
  added?: string[];
}

export interface CommitInfo {
  sha: string;
  /** Committer time, ms. */
  at: number;
  author: string;
  subject: string;
  files: CommitFile[];
}

const RECORD = "\u001e";
const FIELD = "\u001f";

/** Git quotes a path with unusual characters as a C string. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  try {
    const value: unknown = JSON.parse(path);
    return typeof value === "string" ? value : path;
  } catch {
    return path.slice(1, -1);
  }
}

/** Parses `git log -p -U0` output made with the format below into commits with the lines each one changed. */
export function parseLog(output: string): CommitInfo[] {
  const commits: CommitInfo[] = [];
  for (const record of output.split(RECORD)) {
    const newline = record.indexOf("\n");
    const header = (newline === -1 ? record : record.slice(0, newline)).split(FIELD);
    const [sha, seconds, author, subject] = header;
    if (sha === undefined || !/^[0-9a-f]{40,64}$/.test(sha) || seconds === undefined) continue;
    const commit: CommitInfo = { sha, at: Number(seconds) * 1000, author: author ?? "", subject: subject ?? "", files: [] };
    let current: CommitFile | undefined;
    let oldPath: string | undefined;
    const open = (path: string): CommitFile => {
      const existing = commit.files.find((file) => file.path === path);
      if (existing !== undefined) return existing;
      const created: CommitFile = { path, ranges: [] };
      commit.files.push(created);
      return created;
    };
    for (const line of newline === -1 ? [] : record.slice(newline + 1).split("\n")) {
      if (line.startsWith("diff --git ")) {
        current = undefined;
        oldPath = undefined;
      } else if (line.startsWith("--- ")) {
        const path = unquote(line.slice(4).trimEnd());
        oldPath = path === "/dev/null" ? undefined : path.replace(/^a\//, "");
      } else if (line.startsWith("+++ ")) {
        const path = unquote(line.slice(4).trimEnd());
        current = path === "/dev/null" ? (oldPath === undefined ? undefined : open(oldPath)) : open(path.replace(/^b\//, ""));
      } else if (line.startsWith("Binary files ")) {
        const match = / and (?:b\/(.+)|\/dev\/null) differ$/.exec(line);
        const removed = /^Binary files a\/(.+) and \/dev\/null differ$/.exec(line);
        const path = match?.[1] ?? removed?.[1];
        if (path !== undefined) open(unquote(path));
      } else if (line.startsWith("rename to ")) {
        open(unquote(line.slice("rename to ".length)));
      } else if (line.startsWith("@@ ") && current !== undefined) {
        const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (match?.[1] === undefined) continue;
        const start = Number(match[1]);
        const count = match[2] === undefined ? 1 : Number(match[2]);
        if (count > 0) current.ranges.push([start, start + count - 1]);
      } else if (line.startsWith("+") && current !== undefined) {
        const text = line.slice(1).trim();
        if (text.length > 0) (current.added ??= []).push(text);
      }
    }
    commits.push(commit);
  }
  return commits;
}

const LOG_FORMAT = `--format=${RECORD}%H${FIELD}%ct${FIELD}%an${FIELD}%s`;
const PATCH_ARGS = ["-p", "-U0", "--no-color", "--no-ext-diff", "--diff-merges=first-parent", "--src-prefix=a/", "--dst-prefix=b/"];

/** Commits on any branch whose committer time is within the window (ms), oldest first, with the lines they changed. */
export function commitsBetween(root: string, fromMs: number, toMs: number): CommitInfo[] {
  const output = tryGit(root, ["log", "--all", `--since=@${Math.floor(fromMs / 1000)}`, `--until=@${Math.ceil(toMs / 1000)}`, LOG_FORMAT, ...PATCH_ARGS]);
  // A repository with no commits yet makes `git log` fail: that is "no commits", not an error.
  return parseLog(output ?? "").sort((a, b) => a.at - b.at || a.sha.localeCompare(b.sha));
}

/** Commits that changed a file, newest first, following renames. */
export function fileHistory(root: string, path: string, limit: number): CommitInfo[] {
  const output = tryGit(root, ["log", "--follow", "-n", String(limit), LOG_FORMAT, ...PATCH_ARGS, "--", path]);
  return parseLog(output ?? "");
}

export interface BlameResult {
  /** Null when the line is not committed yet. */
  commit: CommitInfo | null;
  /** What the file was called in that commit. */
  path: string;
  /** The line as it is now. */
  text: string;
}

/** The commit that last changed one line. Throws a CaptureError a person can act on when the line cannot be blamed. */
export function blameLine(root: string, path: string, line: number): BlameResult {
  const output = tryGit(root, ["blame", "-L", `${line},${line}`, "--porcelain", "--", path]);
  if (output === null) {
    const total = tryGit(root, ["show", `HEAD:${path}`])?.split("\n").length;
    if (total === undefined) throw new CaptureError(1, `${path} has no committed version yet.`, "Commit the file first (`git add` then `git commit`), or ask about the whole file: `capture why " + path + "`.");
    throw new CaptureError(2, `${path} has no line ${line}.`, `The committed file has about ${Math.max(total - 1, 1)} lines. Pick a line in that range.`);
  }
  const lines = output.split("\n");
  const sha = lines[0]?.split(" ")[0] ?? "";
  const field = (name: string): string => lines.find((entry) => entry.startsWith(`${name} `))?.slice(name.length + 1) ?? "";
  const filename = field("filename") || path;
  // Porcelain output ends with the line itself, after a tab.
  const text = lines.find((entry) => entry.startsWith("\t"))?.slice(1) ?? "";
  if (/^0+$/.test(sha)) return { commit: null, path: filename, text };
  return { commit: { sha, at: Number(field("committer-time")) * 1000, author: field("author"), subject: field("summary"), files: [] }, path: filename, text };
}

/** The commits every branch and every checkout's HEAD point at: what a capture has seen of the history. */
export function tips(repo: Repo): string[] {
  const found = new Set<string>();
  for (const line of (tryGit(repo.root, ["for-each-ref", "--format=%(objectname)", "refs/heads"]) ?? "").split("\n")) if (line.trim().length > 0) found.add(line.trim());
  for (const checkout of repo.checkouts) {
    const head = tryGit(checkout, ["rev-parse", "--verify", "--quiet", "HEAD"])?.trim();
    if (head !== undefined && head.length > 0) found.add(head);
  }
  return [...found].sort();
}

/** True when no commit in `known` has `sha` in its history: the commit was made after they were recorded. */
export function newerThan(root: string, sha: string, known: readonly string[]): boolean {
  if (known.length === 0) return true;
  let output = tryGit(root, ["rev-list", "--max-count=1", sha, "--not", ...known]);
  if (output === null) {
    // A recorded tip that is gone (a deleted branch after gc, another repository's store) makes rev-list fail:
    // ask again with the tips that still exist. With none left, nothing is claimed.
    const present = known.filter((tip) => tryGit(root, ["cat-file", "-e", `${tip}^{commit}`]) !== null);
    if (present.length === 0 || present.length === known.length) return false;
    output = tryGit(root, ["rev-list", "--max-count=1", sha, "--not", ...present]);
  }
  return output !== null && output.trim().length > 0;
}
