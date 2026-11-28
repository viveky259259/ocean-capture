import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";

import { at } from "./repo.ts";

/**
 * Hand-written fixture transcripts in the two agents' on-disk shapes. Nothing here is copied from a real chat.
 */

export type Line = Record<string, unknown>;

export class ClaudeChat {
  readonly sessionId: string;
  readonly cwd: string;
  readonly lines: Line[] = [];
  private calls = 0;

  constructor(sessionId: string, cwd: string) {
    this.sessionId = sessionId;
    this.cwd = cwd;
  }

  private record(type: "user" | "assistant", seconds: number, content: unknown, extra: Line = {}): this {
    this.lines.push({ type, uuid: `u-${this.lines.length}`, isSidechain: false, timestamp: at(seconds), cwd: this.cwd, sessionId: this.sessionId, gitBranch: "main", message: { role: type, content }, ...extra });
    return this;
  }

  user(seconds: number, text: string, extra: Line = {}): this {
    return this.record("user", seconds, text, extra);
  }

  say(seconds: number, text: string): this {
    return this.record("assistant", seconds, [{ type: "text", text }]);
  }

  think(seconds: number, text: string): this {
    return this.record("assistant", seconds, [{ type: "thinking", thinking: text, signature: "sig" }]);
  }

  /** A tool call and its result, one second apart. */
  tool(seconds: number, name: string, input: Line, output: string, isError = false): this {
    const id = `toolu_${++this.calls}`;
    this.record("assistant", seconds, [{ type: "tool_use", id, name, input }]);
    return this.record("user", seconds + 1, [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: output }], ...(isError ? { is_error: true } : {}) }]);
  }

  title(text: string): this {
    this.lines.push({ type: "custom-title", customTitle: text, sessionId: this.sessionId });
    return this;
  }

  /** Writes the transcript where the agent would; `partial` appends a half-written last line, as a running chat can have. */
  write(claudeHome: string, partial = false): string {
    const folder = join(claudeHome, "projects", this.cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    const path = join(folder, `${this.sessionId}.jsonl`);
    writeFileSync(path, `${this.lines.map((line) => JSON.stringify(line)).join("\n")}\n${partial ? '{"type":"assistant","message":{"role":"assis' : ""}`);
    return path;
  }
}

export class CodexChat {
  readonly sessionId: string;
  readonly lines: Line[] = [];
  private calls = 0;

  constructor(sessionId: string, cwd: string) {
    this.sessionId = sessionId;
    this.push(0, "session_meta", { id: sessionId, session_id: sessionId, cwd, cli_version: "0.0.0-fixture", git: { branch: "main" } });
    this.push(0, "response_item", { type: "message", role: "developer", content: [{ type: "input_text", text: "You are a coding agent." }] });
    this.push(0, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] });
  }

  private push(seconds: number, type: string, payload: Line): this {
    this.lines.push({ timestamp: at(seconds), ordinal: this.lines.length, type, payload });
    return this;
  }

  user(seconds: number, text: string): this {
    return this.push(seconds, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
  }

  say(seconds: number, text: string): this {
    return this.push(seconds, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  }

  shell(seconds: number, command: string, output: string, exitCode = 0): this {
    const call_id = `call_${++this.calls}`;
    this.push(seconds, "response_item", { type: "function_call", name: "shell", call_id, arguments: JSON.stringify({ command: ["bash", "-lc", command] }) });
    return this.push(seconds + 1, "response_item", { type: "function_call_output", call_id, output: JSON.stringify({ output, metadata: { exit_code: exitCode } }) });
  }

  patch(seconds: number, file: string, removed: string, added: string): this {
    const call_id = `call_${++this.calls}`;
    const input = `*** Begin Patch\n*** Update File: ${file}\n@@\n-${removed}\n+${added}\n*** End Patch`;
    this.push(seconds, "response_item", { type: "custom_tool_call", name: "apply_patch", call_id, input });
    return this.push(seconds + 1, "response_item", { type: "custom_tool_call_output", call_id, output: [{ type: "input_text", text: "Success. Updated the following files:\nM " + file }] });
  }

  write(codexHome: string, options: { compressed?: boolean; archived?: boolean } = {}): string {
    const folder = options.archived === true ? join(codexHome, "archived_sessions") : join(codexHome, "sessions", "2026", "11", "28");
    mkdirSync(folder, { recursive: true });
    const body = `${this.lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
    const path = join(folder, `rollout-2026-11-28T10-00-00-${this.sessionId}.jsonl${options.compressed === true ? ".zst" : ""}`);
    writeFileSync(path, options.compressed === true ? zlib.zstdCompressSync(Buffer.from(body)) : body);
    return path;
  }
}
