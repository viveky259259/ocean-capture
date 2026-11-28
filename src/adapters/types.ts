export type EventKind = "user" | "assistant" | "thinking" | "tool" | "result" | "system";

/** A file a tool call was pointed at, as the agent wrote it: absolute, or relative to the event's folder. */
export interface RawFile {
  readonly path: string;
  readonly how: "edit" | "read";
}

/** One thing that happened in a chat, before paths are made relative, secrets blanked or events numbered. */
export interface RawEvent {
  /** Milliseconds since the epoch, or null when the transcript gives no time. */
  at: number | null;
  kind: EventKind;
  text: string;
  /** Tool name, for `tool` events. */
  tool?: string;
  /** The agent's id for a tool call; a `result` carries the id of the call it answers. */
  callId?: string;
  /** The folder the agent was working in when this happened. */
  cwd?: string;
  files?: RawFile[];
  /** A `result` whose tool said it failed: an edit that did not apply changed nothing. */
  failed?: boolean;
}

/** A chat as its agent left it on disk. */
export interface RawChat {
  sessionId: string;
  title: string | null;
  /** The folder the chat started in. */
  cwd: string | null;
  branch: string | null;
  events: RawEvent[];
}

/** A transcript file found on disk. */
export interface TranscriptRef {
  readonly agent: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** The folder the chat ran in, when the adapter can tell without reading the whole file. */
  readonly cwd: string | null;
}

export interface DiscoverOptions {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  /** Skip files last modified before this time (ms). Null reads everything. */
  readonly sinceMs: number | null;
  /** Something the person should know, such as files that could not be read. */
  warn(message: string): void;
}

/**
 * One coding agent's transcripts. To add an agent: implement this in a new file, add it to
 * `adapters/index.ts`, and write a fixture test. Adapters only read; they never write to the agent's files.
 */
export interface AgentAdapter {
  /** Stable name used in the store and in `--agent`, e.g. "claude-code". No spaces. */
  readonly id: string;
  /** Short prefix for chat ids, e.g. "claude". */
  readonly short: string;
  /** Name shown to people. */
  readonly label: string;
  /** Where this adapter looks, for `status` and for error messages. */
  locations(options: Pick<DiscoverOptions, "home" | "env">): string[];
  discover(options: DiscoverOptions): TranscriptRef[];
  /**
   * Optional: the folder a chat ran in, read from the start of its file, for refs whose `cwd` is null. Lets a
   * capture skip another project's transcript without reading all of it. Null when it cannot tell.
   */
  peekCwd?(ref: TranscriptRef): string | null;
  /** Null when the file is not a chat of this agent after all. Must tolerate a half-written last line. */
  read(ref: TranscriptRef, options: DiscoverOptions): RawChat | null;
}

/** Parses one JSON line; a half-written or damaged line is skipped, not an error. */
export function parseLine(line: string): Record<string, unknown> | null {
  if (line.length === 0 || line.charCodeAt(0) !== 123) return null;
  try {
    const value: unknown = JSON.parse(line);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function timeOf(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Text from a content value that is a string or a list of `{type, text}` blocks. */
export function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (isObject(block) && typeof block["text"] === "string") parts.push(block["text"]);
  }
  return parts.join("\n");
}

/**
 * True for text a harness put in the user's turn: none of it is something the person typed. Besides each agent's
 * known openers, anything that opens with a lower-case tag holding a hyphen or underscore (`<task-notification>`,
 * `<environment_context>`) is treated as injected: HTML a person pastes does not start that way.
 */
export function isInjected(text: string, prefixes: readonly string[]): boolean {
  const start = text.trimStart();
  return prefixes.some((prefix) => start.startsWith(prefix)) || /^<[a-z]+[-_][a-z_-]*>/.test(start);
}
