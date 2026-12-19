import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { ADAPTERS } from "./adapters/index.ts";
import type { AgentAdapter, DiscoverOptions, RawChat, TranscriptRef } from "./adapters/types.ts";
import { commitsBetween, relativeTo, tips, type Repo } from "./git.ts";
import { commandReadsEnvFile, createRedactor, isEnvFile } from "./redact.ts";
import { SHELL_TOOLS, type ShellWrite, shellWrites } from "./shell.ts";
import {
  FORMAT,
  indexSession,
  type CaptureConfig,
  type Store,
  type StoredCommit,
  type StoredEvent,
  type StoredFile,
  type StoredRequest,
  type StoredSession,
} from "./store.ts";

/** How much of each kind of text is kept. What is dropped is counted in the event's `cut`. */
const LIMITS = { said: 20_000, thinking: 6_000, tool: 12_000, resultEnd: 1_500 };
/** How much of one tool result is looked at at all, half from each end, before secrets are blanked. */
const RESULT_READ = 200_000;
export const DEFAULT_GRACE_MINUTES = 60;
export const DEFAULT_SINCE_DAYS = 30;

/** `[main 3f9c2ab] subject`, `[main (root-commit) 3f9c2ab] subject`: what `git commit` prints. */
const COMMIT_OUTPUT = /^\[[^\]\n]*?\b([0-9a-f]{7,40})\]/gm;

export interface CaptureOptions {
  readonly agents: readonly string[];
  /** Null reads transcripts of any age. */
  readonly sinceDays: number | null;
  readonly graceMinutes: number;
  readonly config: CaptureConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly now?: number;
}

export interface CaptureReport {
  store: string;
  created: boolean;
  excluded: boolean;
  /** Transcript files looked at, per agent. */
  scanned: Record<string, number>;
  stored: { id: string; agent: string; title: string | null; requests: number; commits: number; change: "new" | "updated" | "relinked" }[];
  unchanged: number;
  /** Transcripts that belong to another folder. */
  elsewhere: number;
  totalChats: number;
  redactions: number;
  warnings: string[];
  locations: Record<string, string[]>;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

function middleCut(text: string, head: number, tail: number): { text: string; cut: number } {
  if (text.length <= head + tail) return { text, cut: 0 };
  const cut = text.length - head - tail;
  return { text: `${text.slice(0, head)}\n[... ${cut} characters cut ...]\n${tail > 0 ? text.slice(text.length - tail) : ""}`, cut };
}

function belongs(chat: RawChat, repo: Repo): boolean {
  const folders = new Set<string>();
  if (chat.cwd !== null) folders.add(chat.cwd);
  for (const event of chat.events) if (event.cwd !== undefined) folders.add(event.cwd);
  for (const folder of folders) {
    if (repo.checkouts.some((checkout) => relativeTo(checkout, folder) !== null)) return true;
  }
  return false;
}

export function requestAt(requests: readonly StoredRequest[], event: number): number | null {
  return requests.findLast((request) => request.event <= event)?.n ?? null;
}

/** Turns a chat as the agent left it into the record that is stored. Every kept string passes the redactor here. */
export function normalize(chat: RawChat, adapter: AgentAdapter, ref: TranscriptRef, repo: Repo, config: CaptureConfig, home: string, now: number): StoredSession {
  const redactor = createRedactor(home);
  const failedCalls = new Set<string>();
  for (const event of chat.events) if (event.kind === "result" && event.failed === true && event.callId !== undefined) failedCalls.add(event.callId);

  const place = (path: string, cwd: string | undefined): { path: string; inside: boolean } => {
    const absolute = isAbsolute(path) ? path : resolve(cwd ?? chat.cwd ?? repo.root, path);
    for (const checkout of repo.checkouts) {
      const relative = relativeTo(checkout, absolute);
      if (relative !== null && relative.length > 0) return { path: relative, inside: true };
    }
    return { path: redactor.clean(absolute.replaceAll("\\", "/")), inside: false };
  };

  const events: StoredEvent[] = [];
  const requests: StoredRequest[] = [];
  const evidence: StoredSession["evidence"] = [];
  const envCalls = new Set<string>();
  let first: number | null = null;
  let last: number | null = null;

  for (const raw of chat.events) {
    if (raw.at !== null) {
      first = first === null ? raw.at : Math.min(first, raw.at);
      last = last === null ? raw.at : Math.max(last, raw.at);
    }
    if (raw.kind === "result") {
      // Read before anything is dropped: this is the strongest tie between a chat and a commit.
      for (const match of raw.text.matchAll(COMMIT_OUTPUT)) {
        if (match[1] !== undefined) evidence.push({ sha: match[1], request: requests.at(-1)?.n ?? null });
      }
      if (!config.toolOutput) continue;
    }
    if (raw.kind === "thinking" && !config.thinking) continue;

    const n = events.length + 1;
    const event: StoredEvent = { n, at: iso(raw.at), kind: raw.kind, text: raw.text };
    let limit = LIMITS.said;
    let tail = 0;

    if (raw.kind === "tool") {
      limit = LIMITS.tool;
      if (raw.tool !== undefined) event.tool = raw.tool;
      const failed = raw.callId !== undefined && failedCalls.has(raw.callId);
      const files: StoredFile[] = [];
      let touchesEnv = false;
      for (const file of raw.files ?? []) {
        const placed = place(file.path, raw.cwd);
        touchesEnv ||= isEnvFile(file.path);
        // Outside the repository a path is kept for reading, but it cannot be tied to a commit here.
        files.push({ path: placed.path, how: failed || !placed.inside ? "read" : file.how });
      }
      if (files.length > 0) event.files = files;
      if (touchesEnv) {
        event.text = `${files.map((file) => file.path).join(", ")}\n[redacted: content of an env file]`;
        if (raw.callId !== undefined) envCalls.add(raw.callId);
      } else if (commandReadsEnvFile(raw.text) && raw.callId !== undefined) {
        envCalls.add(raw.callId);
      }
    } else if (raw.kind === "result") {
      limit = LIMITS.resultEnd;
      tail = LIMITS.resultEnd;
      if (raw.callId !== undefined && envCalls.has(raw.callId)) event.text = "[redacted: output of a tool that read an env file]";
      else event.text = middleCut(raw.text, RESULT_READ / 2, RESULT_READ / 2).text;
    } else if (raw.kind === "thinking") {
      limit = LIMITS.thinking;
    }

    const shortened = middleCut(redactor.clean(event.text), limit, tail);
    event.text = shortened.text;
    const cut = shortened.cut + (raw.kind === "result" ? Math.max(raw.text.length - RESULT_READ, 0) : 0);
    if (cut > 0) event.cut = cut;
    events.push(event);

    if (raw.kind === "user") {
      const previous = requests.at(-1);
      if (previous !== undefined) previous.lastEvent = n - 1;
      requests.push({ n: requests.length + 1, event: n, lastEvent: n, at: event.at, text: event.text.slice(0, 2_000), edited: [] });
    }
  }
  const final = requests.at(-1);
  if (final !== undefined) final.lastEvent = events.length;
  for (const event of events) {
    const request = requests.findLast((candidate) => candidate.event <= event.n);
    if (request === undefined) continue;
    for (const file of event.files ?? []) if (file.how === "edit" && !request.edited.includes(file.path)) request.edited.push(file.path);
  }

  const tailId = chat.sessionId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const title = chat.title ?? requests[0]?.text.split("\n").find((line) => line.trim().length > 0)?.trim().slice(0, 100) ?? null;
  return {
    format: FORMAT,
    id: `${adapter.short}-${tailId.slice(-10) || "unknown"}`,
    agent: adapter.id,
    sessionId: chat.sessionId,
    title: title === null ? null : redactor.clean(title),
    branch: chat.branch,
    startedAt: iso(first),
    endedAt: iso(last),
    capturedAt: new Date(now).toISOString(),
    source: { path: redactor.clean(ref.path.replaceAll("\\", "/")), size: ref.size, mtimeMs: ref.mtimeMs },
    options: config,
    redactions: redactor.count,
    evidence,
    events,
    requests,
    commits: [],
  };
}

/** The lines a tool call's text says it added: `+ line` in an edit, `+line` in a patch. Short lines prove nothing. */
function addedLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const trimmed = line.slice(1).trim();
    if (trimmed.length >= 4) lines.push(trimmed);
  }
  return lines;
}

/**
 * The write a shell command made to a stored, repository-relative path. A written path is relative to the command's
 * folder, or absolute (`~/...` once stored), so it may be longer or shorter than the stored one. When several writes
 * fit, the closest wins: the same path, else the shortest that ends with the stored path (the fewest folders above
 * the repository), else the longest the stored path ends with. One file never takes another file's lines.
 */
function ownWrite(stored: string, writes: readonly ShellWrite[]): ShellWrite | undefined {
  let longer: ShellWrite | undefined;
  let shorter: ShellWrite | undefined;
  for (const write of writes) {
    const path = write.path.replaceAll("\\", "/");
    if (path === stored) return write;
    if (path.endsWith(`/${stored}`) && (longer === undefined || path.length < longer.path.length)) longer = write;
    else if (stored.endsWith(`/${path}`) && (shorter === undefined || path.length > shorter.path.length)) shorter = write;
  }
  return longer ?? shorter;
}

/** One file a chat changed in one event, with the lines the event says it added (empty when it does not say). */
export interface ChatEdit {
  at: number;
  event: number;
  path: string;
  added: string[];
}

/** Every edit of a stored chat, in order. */
export function chatEdits(session: StoredSession): ChatEdit[] {
  const edits: ChatEdit[] = [];
  for (const event of session.events) {
    if (event.at === null) continue;
    // A shell command's text is the command, not a diff: the lines it wrote are in its heredocs and echoes.
    const patched = addedLines(event.text);
    // Stored text has the home folder written as `~`: a path under it is still a known path.
    const writes = event.tool !== undefined && SHELL_TOOLS.has(event.tool) ? shellWrites(event.text, { tildeIsHome: true }) : [];
    for (const file of event.files ?? []) {
      if (file.how !== "edit") continue;
      // Each file gets only the lines written to it, plus any patch lines the event carries.
      const own = ownWrite(file.path, writes);
      edits.push({ at: Date.parse(event.at), event: event.n, path: file.path, added: own === undefined ? patched : [...patched, ...own.added] });
    }
  }
  return edits;
}

/** Finds the commits a stored chat explains. Git says what happened; the chat only has to be tied to it. */
export function linkCommits(session: StoredSession, repo: Repo, graceMs: number): StoredCommit[] {
  if (session.startedAt === null || session.endedAt === null) return [];
  // A chat explains nothing that was committed before its first request.
  const start = Date.parse(session.requests[0]?.at ?? session.startedAt);
  const end = Date.parse(session.endedAt);
  const edits = chatEdits(session);
  const linked: StoredCommit[] = [];
  for (const commit of commitsBetween(repo.root, start - 2_000, end + graceMs)) {
    // A commit's time is in whole seconds; an event a fraction of a second "after" it may have come before.
    const upTo = commit.at + 999;
    const files = commit.files.map((file) => ({ path: file.path, ranges: file.ranges }));
    const base = { sha: commit.sha, at: new Date(commit.at).toISOString(), author: commit.author, subject: commit.subject, files };
    const printed = session.evidence.find((entry) => commit.sha.startsWith(entry.sha));
    if (printed !== undefined) {
      linked.push({ ...base, how: "commit-output", request: printed.request });
      continue;
    }
    // The same file is not enough when two chats work in one repository: the commit must also carry text this
    // chat's edit added (an edit can be part of a line). An edit whose text names no added line (an unknown tool) is matched by file alone.
    const edit = edits.findLast((candidate) => {
      if (candidate.at > upTo) return false;
      const file = commit.files.find((entry) => entry.path === candidate.path);
      if (file === undefined) return false;
      return candidate.added.length === 0 || candidate.added.some((line) => file.added?.some((added) => added.includes(line)) === true);
    });
    if (edit !== undefined) {
      linked.push({ ...base, how: "files", request: requestAt(session.requests, edit.event) });
      continue;
    }
    if (commit.at <= end) {
      const request = session.requests.findLast((candidate) => candidate.at !== null && Date.parse(candidate.at) <= upTo)?.n ?? null;
      linked.push({ ...base, how: "time", request });
    }
  }
  return linked;
}

function sameCommits(a: readonly StoredCommit[], b: readonly StoredCommit[]): boolean {
  return a.length === b.length && a.every((commit, i) => commit.sha === b[i]?.sha && commit.how === b[i]?.how && commit.request === b[i]?.request);
}

/** Reads this repository's chats from every agent into the store. Safe to run at any time, as often as you like. */
export function capture(repo: Repo, store: Store, options: CaptureOptions): CaptureReport {
  const now = options.now ?? Date.now();
  const home = options.home ?? homedir();
  const graceMs = options.graceMinutes * 60_000;
  const made = store.create(repo);
  store.writeConfig(options.config);
  const cache = store.readCache({ ...options.config, grace: options.graceMinutes });
  const index = store.readIndex();
  const warnings: string[] = [];
  const discover: DiscoverOptions = {
    home,
    env: options.env,
    sinceMs: options.sinceDays === null ? null : now - options.sinceDays * 86_400_000,
    warn: (message) => void warnings.push(message),
  };
  const report: CaptureReport = {
    store: store.dir,
    created: made.created,
    excluded: made.excluded,
    scanned: {},
    stored: [],
    unchanged: 0,
    elsewhere: 0,
    totalChats: 0,
    redactions: 0,
    warnings,
    locations: {},
  };

  for (const adapter of ADAPTERS) {
    if (options.agents.length > 0 && !options.agents.includes(adapter.id) && !options.agents.includes(adapter.short)) continue;
    report.locations[adapter.id] = adapter.locations(discover);
    const refs = adapter.discover(discover);
    report.scanned[adapter.id] = refs.length;
    for (const ref of refs) {
      const known = cache.files[ref.path];
      const same = known !== undefined && known.size === ref.size && known.mtimeMs === ref.mtimeMs;
      if (same && known.state === "foreign") {
        report.elsewhere += 1;
        continue;
      }
      if (same && known.id !== undefined) {
        const stored = known.state === "settled" ? null : store.readSession(known.id);
        if (stored !== null) {
          // The chat did not change, but a commit made since the last capture may be its.
          const commits = linkCommits(stored, repo, graceMs);
          if (!sameCommits(commits, stored.commits)) {
            stored.commits = commits;
            store.writeSession(stored);
            indexSession(index, stored);
            report.stored.push({ id: stored.id, agent: stored.agent, title: stored.title, requests: stored.requests.length, commits: commits.length, change: "relinked" });
          } else {
            report.unchanged += 1;
          }
          if (known.until !== undefined && now > known.until) known.state = "settled";
          continue;
        }
        if (known.state === "settled" && index.sessions[known.id] !== undefined) {
          report.unchanged += 1;
          continue;
        }
      }

      const foreign = (): void => {
        cache.files[ref.path] = { size: ref.size, mtimeMs: ref.mtimeMs, state: "foreign" };
        report.elsewhere += 1;
      };
      const startedIn = ref.cwd ?? adapter.peekCwd?.(ref) ?? null;
      if (startedIn !== null && !repo.checkouts.some((checkout) => relativeTo(checkout, startedIn) !== null)) {
        foreign();
        continue;
      }
      let chat: RawChat | null;
      try {
        chat = adapter.read(ref, discover);
      } catch (error: unknown) {
        // Remembered like another project's chat, so the same file is not tried, and warned about, on every capture.
        warnings.push(`Could not read ${ref.path}: ${error instanceof Error ? error.message : String(error)}`);
        foreign();
        report.elsewhere -= 1;
        continue;
      }
      if (chat === null || chat.events.length === 0 || !belongs(chat, repo)) {
        foreign();
        continue;
      }
      const session = normalize(chat, adapter, ref, repo, options.config, home, now);
      const existing = store.readSession(session.id);
      if (existing !== null && existing.sessionId !== session.sessionId) {
        // Two chats whose ids end alike: give this one a longer id.
        session.id = `${adapter.short}-${session.sessionId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-20)}`;
      }
      session.commits = linkCommits(session, repo, graceMs);
      store.writeSession(session);
      indexSession(index, session);
      const until = session.endedAt === null ? now : Date.parse(session.endedAt) + graceMs;
      cache.files[ref.path] = { size: ref.size, mtimeMs: ref.mtimeMs, state: now > until ? "settled" : "open", id: session.id, until };
      report.redactions += session.redactions;
      report.stored.push({
        id: session.id,
        agent: session.agent,
        title: session.title,
        requests: session.requests.length,
        commits: session.commits.length,
        change: existing === null ? "new" : "updated",
      });
    }
  }
  // Lets `why` tell a commit made after this capture from one no chat explains.
  index.tips = tips(repo);
  store.writeIndex(index);
  store.writeCache(cache);
  report.totalChats = Object.keys(index.sessions).length;
  return report;
}
