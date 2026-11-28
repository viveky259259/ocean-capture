import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import type { AgentAdapter } from "./types.ts";

/** Every agent Capture can read. Add a new adapter here. */
export const ADAPTERS: readonly AgentAdapter[] = [claudeCode, codex];

export function adapterById(id: string): AgentAdapter | undefined {
  return ADAPTERS.find((adapter) => adapter.id === id || adapter.short === id);
}
