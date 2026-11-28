import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { EXIT_USAGE, CaptureError } from "./errors.ts";
import { git, relativeTo, type Repo } from "./git.ts";

const BEGIN = "# >>> capture (managed block, remove with `capture hook remove`) >>>";
const END = "# <<< capture <<<";
const HOOK = "post-commit";

function hookPath(repo: Repo): string {
  const raw = git(repo.root, ["rev-parse", "--git-path", `hooks/${HOOK}`]).trim();
  return isAbsolute(raw) ? raw : resolve(repo.root, raw);
}

function shellQuote(text: string): string {
  return `'${text.replaceAll("\\", "/").replaceAll("'", `'\\''`)}'`;
}

function withoutBlock(content: string): string {
  const start = content.indexOf(BEGIN);
  const end = content.indexOf(END);
  if (start === -1 || end === -1 || end < start) return content;
  return content.slice(0, start) + content.slice(end + END.length).replace(/^\r?\n/, "");
}

export interface HookStatus {
  path: string;
  installed: boolean;
}

export function hookStatus(repo: Repo): HookStatus {
  const path = hookPath(repo);
  return { path, installed: existsSync(path) && readFileSync(path, "utf8").includes(BEGIN) };
}

/**
 * Adds a post-commit hook that runs `capture` after each commit. An existing hook is kept: Capture only adds
 * its own marked block, and a failing or missing Capture never fails the commit.
 */
export function installHook(repo: Repo, nodePath: string, cliPath: string, storeDir: string | undefined): HookStatus {
  const path = hookPath(repo);
  const tracked = relativeTo(repo.root, path);
  if (tracked !== null && !tracked.startsWith(".git/")) {
    throw new CaptureError(
      EXIT_USAGE,
      `This repository keeps its git hooks in a folder that is part of the project (${tracked}).`,
      `Capture will not edit a file your team commits. Add this line to that hook yourself, or run \`capture\` by hand:\n  ${shellQuote(nodePath)} ${shellQuote(cliPath)} run --quiet || true`,
    );
  }
  const store = storeDir === undefined ? "" : ` --store ${shellQuote(storeDir)}`;
  const block = `${BEGIN}\n${shellQuote(nodePath)} ${shellQuote(cliPath)} run --quiet${store} >/dev/null 2>&1 || true\n${END}\n`;
  let content = existsSync(path) ? withoutBlock(readFileSync(path, "utf8")) : "#!/bin/sh\n";
  if (content.length > 0 && !content.endsWith("\n")) content += "\n";
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content + block);
  chmodSync(path, 0o755);
  return { path, installed: true };
}

/** Removes Capture's block. A hook file that held nothing else is deleted; anything else in it is left as it was. */
export function removeHook(repo: Repo): HookStatus & { removed: boolean } {
  const path = hookPath(repo);
  if (!existsSync(path)) return { path, installed: false, removed: false };
  const content = readFileSync(path, "utf8");
  if (!content.includes(BEGIN)) return { path, installed: false, removed: false };
  const rest = withoutBlock(content);
  if (rest.replace(/^#!.*$/m, "").trim().length === 0) rmSync(path);
  else writeFileSync(path, rest);
  return { path, installed: false, removed: true };
}
