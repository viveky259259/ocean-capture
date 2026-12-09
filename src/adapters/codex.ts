import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";

import { SHELL_TOOLS, shellWrites } from "../shell.ts";
import {
  blockText,
  isInjected,
  isObject,
  parseLine,
  str,
  timeOf,
  type AgentAdapter,
  type DiscoverOptions,
  type RawChat,
  type RawEvent,
  type RawFile,
  type TranscriptRef,
} from "./types.ts";

/** Text the harness puts in the user's turn. */
const INJECTED_PREFIXES = [
  "<heartbeat>",
  "<skill>",
  "<environment_context>",
  "<user_instructions>",
  "<turn_aborted>",
  "<user_action>",
  "<subagent_notification>",
  "<system-reminder>",
  "<permissions instructions>",
  "# AGENTS.md instructions",
];

/** Older Codex sessions are stored zstd-compressed. Node gained zstd in 22.15, so look it up instead of assuming. */
const zstdDecompress = (zlib as unknown as { zstdDecompressSync?: (data: Buffer) => Buffer }).zstdDecompressSync;

/** How much of a session's start is read to learn its folder; the first line holds it. */
const HEAD_BYTES = 128 * 1024;
/** A transcript larger than this on disk is not read into memory (seen in the wild: a 2.7 GB compressed session). */
const MAX_BYTES = 256 * 1024 * 1024;

function base(options: Pick<DiscoverOptions, "home" | "env">): string {
  return options.env["CAPTURE_CODEX_HOME"] ?? options.env["CODEX_HOME"] ?? join(options.home, ".codex");
}

function isTranscript(name: string): boolean {
  return name.endsWith(".jsonl") || name.endsWith(".jsonl.zst");
}

function readText(path: string): string | null {
  const data = readFileSync(path);
  if (!path.endsWith(".zst")) return data.toString("utf8");
  if (zstdDecompress === undefined) return null;
  return zstdDecompress(data).toString("utf8");
}

/** Files named by an `apply_patch` body: `*** Update File: path`, `*** Add File: path`, `*** Delete File: path`. */
function patchFiles(text: string): RawFile[] {
  const files: RawFile[] = [];
  for (const match of text.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
    const path = match[1]?.trim();
    if (path !== undefined && path.length > 0) files.push({ path, how: "edit" });
  }
  for (const match of text.matchAll(/^\*\*\* Move to: (.+)$/gm)) {
    const path = match[1]?.trim();
    if (path !== undefined && path.length > 0) files.push({ path, how: "edit" });
  }
  return files;
}

/** A function call's arguments are a JSON string; a shell call's command is the part worth reading. */
function callText(argumentsText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return argumentsText;
  }
  if (!isObject(parsed)) return argumentsText;
  const command = parsed["command"] ?? parsed["cmd"];
  if (typeof command === "string") return command;
  if (Array.isArray(command)) {
    const parts = command.filter((part): part is string => typeof part === "string");
    // ["bash", "-lc", "the script"] reads better as the script alone.
    const last = parts.at(-1);
    return parts.length === 3 && parts[1]?.startsWith("-") === true && last !== undefined ? last : parts.join(" ");
  }
  return argumentsText;
}

/** A tool's output: a string, a list of text blocks, or a JSON string holding `output` and an exit code. */
function outputOf(value: unknown): { text: string; failed: boolean } {
  if (typeof value !== "string") return { text: blockText(value), failed: false };
  if (value.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isObject(parsed) && typeof parsed["output"] === "string") {
        const metadata = parsed["metadata"];
        const exitCode = isObject(metadata) ? metadata["exit_code"] : undefined;
        return { text: parsed["output"], failed: typeof exitCode === "number" && exitCode !== 0 };
      }
    } catch {
      // Not JSON after all: keep the text as it is.
    }
  }
  return { text: value, failed: false };
}

/**
 * Codex CLI: one JSON object per line in `<home>/sessions/YYYY/MM/DD/rollout-*.jsonl` and
 * `<home>/archived_sessions/`, zstd-compressed (`.jsonl.zst`) once a session is old.
 */
export const codex: AgentAdapter = {
  id: "codex",
  short: "codex",
  label: "Codex CLI",

  locations(options) {
    return [join(base(options), "sessions"), join(base(options), "archived_sessions")];
  },

  discover(options) {
    const refs: TranscriptRef[] = [];
    for (const folder of this.locations(options)) {
      let names: string[];
      try {
        names = readdirSync(folder, { recursive: true, encoding: "utf8" });
      } catch {
        continue;
      }
      for (const name of names) {
        if (!isTranscript(name)) continue;
        try {
          const path = join(folder, name);
          const stat = statSync(path);
          if (!stat.isFile() || (options.sinceMs !== null && stat.mtimeMs < options.sinceMs)) continue;
          refs.push({ agent: "codex", path, size: stat.size, mtimeMs: stat.mtimeMs, cwd: null });
        } catch {
          // Removed while we were listing.
        }
      }
    }
    return refs;
  },

  peekCwd(ref) {
    let fd: number | undefined;
    try {
      fd = openSync(ref.path, "r");
      const buffer = Buffer.alloc(Math.min(HEAD_BYTES, ref.size));
      const head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
      // A cut-off zstd stream still decompresses as far as it goes when asked to flush instead of finish.
      const text = ref.path.endsWith(".zst")
        ? zlib.zstdDecompressSync(head, { finishFlush: zlib.constants.ZSTD_e_flush }).toString("utf8")
        : head.toString("utf8");
      const match = /"cwd":("(?:[^"\\]|\\.)*")/.exec(text.split("\n")[0] ?? "");
      if (match?.[1] === undefined) return null;
      const value: unknown = JSON.parse(match[1]);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  },

  read(ref, options) {
    if (ref.size > MAX_BYTES) {
      options.warn(`Skipped ${ref.path}: at ${Math.round(ref.size / 1024 / 1024)} MB it is too large to read in this version.`);
      return null;
    }
    const text = readText(ref.path);
    if (text === null) {
      options.warn(`Skipped a compressed Codex session (${ref.path}): reading .zst needs Node 22.15 or later.`);
      return null;
    }
    const chat: RawChat = { sessionId: "", title: null, cwd: null, branch: null, events: [] };
    let cwd: string | undefined;
    for (const line of text.split("\n")) {
      const record = parseLine(line);
      if (record === null) continue;
      const payload = record["payload"];
      if (!isObject(payload)) continue;
      const at = timeOf(record["timestamp"]);

      if (record["type"] === "session_meta") {
        chat.sessionId ||= str(payload["id"]) ?? str(payload["session_id"]) ?? "";
        cwd = str(payload["cwd"]) ?? cwd;
        chat.cwd ??= cwd ?? null;
        const git = payload["git"];
        if (isObject(git)) chat.branch = str(git["branch"]) ?? chat.branch;
        continue;
      }
      if (record["type"] === "turn_context") {
        cwd = str(payload["cwd"]) ?? cwd;
        continue;
      }
      if (record["type"] !== "response_item") continue;

      const event = (kind: RawEvent["kind"], body: string): RawEvent => (cwd === undefined ? { at, kind, text: body } : { at, kind, text: body, cwd });
      const callId = str(payload["call_id"]);
      const withCall = (e: RawEvent): RawEvent => (callId === undefined ? e : { ...e, callId });

      switch (payload["type"]) {
        case "message": {
          const body = blockText(payload["content"]);
          if (body.trim().length === 0) break;
          const role = payload["role"];
          if (role === "assistant") chat.events.push(event("assistant", body));
          else if (role === "user") {
            chat.events.push(event(isInjected(body, INJECTED_PREFIXES) ? "system" : "user", body));
          }
          break;
        }
        case "reasoning": {
          const body = blockText(payload["summary"]);
          if (body.trim().length > 0) chat.events.push(event("thinking", body));
          break;
        }
        case "function_call":
        case "local_shell_call":
        case "custom_tool_call": {
          const name = str(payload["name"]) ?? "shell";
          const raw = str(payload["input"]) ?? str(payload["arguments"]) ?? JSON.stringify(payload["action"] ?? {});
          const body = payload["type"] === "custom_tool_call" ? raw : callText(raw);
          const files = patchFiles(body);
          if (payload["type"] !== "custom_tool_call" && SHELL_TOOLS.has(name)) {
            for (const write of shellWrites(body)) if (!files.some((file) => file.path === write.path)) files.push({ path: write.path, how: "edit" });
          }
          const e = withCall({ ...event("tool", body), tool: name });
          chat.events.push(files.length > 0 ? { ...e, files } : e);
          break;
        }
        case "function_call_output":
        case "custom_tool_call_output": {
          const output = outputOf(payload["output"]);
          chat.events.push(withCall({ ...event("result", output.text), failed: output.failed }));
          break;
        }
        default:
          break;
      }
    }
    return chat.sessionId.length > 0 ? chat : null;
  },
};
