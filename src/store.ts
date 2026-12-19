import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { EventKind } from "./adapters/types.ts";
import { EXIT_NOTHING_FOUND, EXIT_STORE, CaptureError } from "./errors.ts";
import { relativeTo, type CommitFile, type Repo } from "./git.ts";

export const FORMAT = 1;
export const STORE_FOLDER = ".capture";

export interface StoredFile {
  path: string;
  how: "edit" | "read";
}

export interface StoredEvent {
  n: number;
  at: string | null;
  kind: EventKind;
  text: string;
  tool?: string;
  files?: StoredFile[];
  /** Characters dropped from the middle of a long text. */
  cut?: number;
}

export interface StoredRequest {
  /** 1-based number among the chat's requests. */
  n: number;
  /** The event that holds the request, and the last event before the next request. */
  event: number;
  lastEvent: number;
  at: string | null;
  text: string;
  /** Files edited with the agent's edit tool while answering this request, relative to the repository. */
  edited: string[];
}

export type LinkHow = "commit-output" | "files" | "time";

export interface StoredCommit {
  sha: string;
  at: string;
  author: string;
  subject: string;
  how: LinkHow;
  /** The request this commit belongs to, or null when the chat had none before it. */
  request: number | null;
  files: CommitFile[];
}

export interface StoredSession {
  format: number;
  id: string;
  agent: string;
  sessionId: string;
  title: string | null;
  branch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  capturedAt: string;
  source: { path: string; size: number; mtimeMs: number };
  options: CaptureConfig;
  /** How many pieces the redactor blanked. */
  redactions: number;
  /** Commit ids (as printed, usually 7 characters) the chat's own `git commit` output showed, with the request they came under. */
  evidence: { sha: string; request: number | null }[];
  events: StoredEvent[];
  requests: StoredRequest[];
  commits: StoredCommit[];
}

export interface CaptureConfig {
  thinking: boolean;
  toolOutput: boolean;
}

export interface SessionSummary {
  id: string;
  agent: string;
  title: string | null;
  branch: string | null;
  startedAt: string | null;
  endedAt: string | null;
  requests: number;
  commits: number;
  events: number;
}

export interface Index {
  format: number;
  sessions: Record<string, SessionSummary>;
  /** Full commit id to the chats linked to it. */
  commits: Record<string, { id: string; request: number | null; how: LinkHow }[]>;
  /** Repository-relative file to the chats that edited it with an edit tool. */
  touches: Record<string, { id: string; request: number | null; at: string | null; event: number }[]>;
  /** Branch and HEAD commits when the store was last written; absent in stores from v0.1.0 and in a rebuilt index. */
  tips?: string[];
}

export interface CacheEntry {
  size: number;
  mtimeMs: number;
  /** `foreign`: not a chat of this repository. `open`: stored, may still gain commits. `settled`: stored, window closed. */
  state: "foreign" | "open" | "settled";
  id?: string;
  /** For `open` chats: when their commit window closes (ms). */
  until?: number;
}

export interface Cache {
  format: number;
  options: CaptureConfig & { grace: number };
  files: Record<string, CacheEntry>;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Writes through a temporary file so a reader, or a second capture, never sees half a file. */
function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  renameSync(temporary, path);
}

export class Store {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** The store for a repository: `--store`, then `CAPTURE_STORE`, then `.capture` at the top of the checkout. */
  static locate(repo: Repo, explicit: string | undefined, env: NodeJS.ProcessEnv): Store {
    const chosen = explicit ?? env["CAPTURE_STORE"];
    return new Store(chosen === undefined || chosen.length === 0 ? join(repo.root, STORE_FOLDER) : resolve(chosen));
  }

  exists(): boolean {
    return existsSync(join(this.dir, "sessions"));
  }

  /** Stops with advice when nothing has been captured yet. */
  requireExisting(): void {
    if (!this.exists()) {
      throw new CaptureError(EXIT_STORE, `No stored chats yet (looked in ${this.dir}).`, "Run `capture` in this repository first.");
    }
  }

  /**
   * Creates the store. When it sits inside the repository, adds it to `.git/info/exclude` so git ignores it
   * without a change to `.gitignore`. Only done when the store is first made: removing that line later is how a
   * person opts in to committing the store, and it is not put back.
   */
  create(repo: Repo): { created: boolean; excluded: boolean } {
    if (this.exists()) return { created: false, excluded: false };
    mkdirSync(join(this.dir, "sessions"), { recursive: true });
    const inside = relativeTo(repo.root, this.dir);
    if (inside === null || inside.length === 0) return { created: true, excluded: false };
    const line = `/${inside}/`;
    const excludeFile = join(repo.commonDir, "info", "exclude");
    let current = "";
    try {
      current = readFileSync(excludeFile, "utf8");
    } catch {
      mkdirSync(join(repo.commonDir, "info"), { recursive: true });
    }
    if (current.split(/\r?\n/).includes(line)) return { created: true, excluded: true };
    appendFileSync(excludeFile, `${current.length > 0 && !current.endsWith("\n") ? "\n" : ""}# Capture: stored agent chats stay on this machine\n${line}\n`);
    return { created: true, excluded: true };
  }

  readConfig(): CaptureConfig {
    const raw = readJson(join(this.dir, "config.json"));
    const value = typeof raw === "object" && raw !== null ? (raw as Partial<CaptureConfig>) : {};
    return { thinking: value.thinking !== false, toolOutput: value.toolOutput !== false };
  }

  writeConfig(config: CaptureConfig): void {
    writeJson(join(this.dir, "config.json"), { format: FORMAT, ...config });
  }

  readCache(options: Cache["options"]): Cache {
    const raw = readJson(join(this.dir, "cache.json")) as Cache | undefined;
    const same =
      raw !== undefined &&
      raw.format === FORMAT &&
      typeof raw.files === "object" &&
      raw.options?.thinking === options.thinking &&
      raw.options.toolOutput === options.toolOutput &&
      raw.options.grace === options.grace;
    // Different options mean every chat must be read again, so the old answers are dropped.
    return same ? raw : { format: FORMAT, options, files: {} };
  }

  writeCache(cache: Cache): void {
    writeJson(join(this.dir, "cache.json"), cache);
  }

  sessionPath(id: string): string {
    return join(this.dir, "sessions", `${id}.json`);
  }

  readSession(id: string): StoredSession | null {
    const raw = readJson(this.sessionPath(id)) as StoredSession | undefined;
    return raw !== undefined && typeof raw === "object" && Array.isArray(raw.events) ? raw : null;
  }

  writeSession(session: StoredSession): void {
    writeJson(this.sessionPath(session.id), session);
  }

  sessionIds(): string[] {
    try {
      return readdirSync(join(this.dir, "sessions"))
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -".json".length))
        .sort();
    } catch {
      return [];
    }
  }

  /** The index, rebuilt from the session files when it is missing or damaged. */
  readIndex(): Index {
    const raw = readJson(join(this.dir, "index.json")) as Index | undefined;
    if (raw !== undefined && raw.format === FORMAT && typeof raw.sessions === "object" && typeof raw.commits === "object" && typeof raw.touches === "object") {
      return raw;
    }
    const index: Index = { format: FORMAT, sessions: {}, commits: {}, touches: {} };
    for (const id of this.sessionIds()) {
      const session = this.readSession(id);
      if (session !== null) indexSession(index, session);
    }
    return index;
  }

  writeIndex(index: Index): void {
    writeJson(join(this.dir, "index.json"), index);
  }

  /** A chat by its id, a unique start of it, or a unique part of the agent's own session id. */
  resolveSession(wanted: string): StoredSession {
    const ids = this.sessionIds();
    const needle = wanted.toLowerCase();
    let matches = ids.filter((id) => id === needle);
    if (matches.length === 0) matches = ids.filter((id) => id.startsWith(needle));
    if (matches.length === 0) matches = ids.filter((id) => id.includes(needle));
    if (matches.length === 0) {
      const index = this.readIndex();
      matches = ids.filter((id) => index.sessions[id] !== undefined && this.readSession(id)?.sessionId.toLowerCase().includes(needle) === true);
    }
    if (matches.length === 0) throw new CaptureError(EXIT_NOTHING_FOUND, `No stored chat matches '${wanted}'.`, "Run `capture list` to see the ids of stored chats.");
    if (matches.length > 1) {
      throw new CaptureError(EXIT_NOTHING_FOUND, `'${wanted}' matches ${matches.length} chats: ${matches.slice(0, 5).join(", ")}${matches.length > 5 ? ", ..." : ""}.`, "Give more of the id.");
    }
    const session = this.readSession(matches[0] ?? "");
    if (session === null) throw new CaptureError(EXIT_STORE, `The stored chat ${matches[0]} cannot be read.`, "Delete that file and run `capture` again.");
    return session;
  }
}

/** Puts one chat into the index, replacing whatever the index held for it before. */
export function indexSession(index: Index, session: StoredSession): void {
  for (const [sha, links] of Object.entries(index.commits)) {
    const kept = links.filter((link) => link.id !== session.id);
    if (kept.length === 0) delete index.commits[sha];
    else index.commits[sha] = kept;
  }
  for (const [path, touches] of Object.entries(index.touches)) {
    const kept = touches.filter((touch) => touch.id !== session.id);
    if (kept.length === 0) delete index.touches[path];
    else index.touches[path] = kept;
  }
  index.sessions[session.id] = {
    id: session.id,
    agent: session.agent,
    title: session.title,
    branch: session.branch,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    requests: session.requests.length,
    commits: session.commits.length,
    events: session.events.length,
  };
  for (const commit of session.commits) {
    (index.commits[commit.sha] ??= []).push({ id: session.id, request: commit.request, how: commit.how });
  }
  for (const event of session.events) {
    for (const file of event.files ?? []) {
      if (file.how !== "edit") continue;
      const request = session.requests.findLast((candidate) => candidate.event <= event.n)?.n ?? null;
      const touches = (index.touches[file.path] ??= []);
      if (!touches.some((touch) => touch.id === session.id && touch.request === request)) {
        touches.push({ id: session.id, request, at: event.at, event: event.n });
      }
    }
  }
}
