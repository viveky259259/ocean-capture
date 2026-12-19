import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Tests drive real git. Isolate them from the developer's own git config (signing, hooks, default branch)
 * so results depend only on what each test sets up.
 */
const isolatedGlobalConfig = join(realpathSync(mkdtempSync(join(tmpdir(), "capture-gitconfig-"))), "gitconfig");
writeFileSync(isolatedGlobalConfig, "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: isolatedGlobalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Capture Test",
  GIT_AUTHOR_EMAIL: "run@example.test",
  GIT_COMMITTER_NAME: "Capture Test",
  GIT_COMMITTER_EMAIL: "run@example.test",
});
delete process.env["CAPTURE_STORE"];

const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));

/** Fixture chats happen "twenty minutes ago", so their commit window is still open when a test captures them. */
export const T0 = Math.floor(Date.now() / 1000) * 1000 - 20 * 60_000;

/** A time `seconds` after the fixture start, as ISO 8601. */
export function at(seconds: number): string {
  return new Date(T0 + seconds * 1000).toISOString();
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function writeRepoFile(root: string, relativePath: string, content: string): void {
  const absolute = join(root, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

/** Commits everything at fixture second `seconds` and returns the full commit id. */
export function commitAll(cwd: string, message: string, seconds: number): string {
  git(cwd, "add", "-A");
  const date = at(seconds);
  execFileSync("git", ["commit", "-q", "-m", message], { cwd, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, stdio: ["ignore", "pipe", "pipe"] });
  return git(cwd, "rev-parse", "HEAD").trim();
}

export const MONEY_JS = ["export function refund(amount) {", "  return Math.floor(amount);", "}", "", "export function charge(amount) {", "  return amount;", "}", ""].join("\n");

export interface RunOptions {
  /** Added to (or, with undefined, removed from) the environment the CLI runs with. */
  env?: Record<string, string | undefined>;
  /** What the CLI reads on stdin. */
  input?: string;
}

export interface TestRepo {
  /** The repository: no remote, one commit on `main` made before any fixture chat. */
  readonly root: string;
  /** A fake home folder holding the fixture transcripts. */
  readonly home: string;
  readonly claudeHome: string;
  readonly codexHome: string;
  /** Runs the CLI inside the repository (or `cwd`) and returns what it printed and its exit code. */
  run(args: string[], cwd?: string, options?: RunOptions): { stdout: string; stderr: string; status: number };
  /** Like `run`, without blocking this process, so a test server in it can answer the CLI. */
  runAsync(args: string[], options?: RunOptions): Promise<{ stdout: string; stderr: string; status: number }>;
  /** Runs the CLI with --json and parses the output. */
  json<T>(args: string[]): T;
}

/** @param options.underHome put the repository inside the fake home folder, so stored paths are written as `~/...`. */
export function createTestRepo(t: TestContext, options: { underHome?: boolean } = {}): TestRepo {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "capture-test-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const root = options.underHome === true ? join(home, "project") : join(base, "project");
  const claudeHome = join(home, ".claude");
  const codexHome = join(home, ".codex");
  mkdirSync(home);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeRepoFile(root, "src/money.js", MONEY_JS);
  writeRepoFile(root, "README.md", "# project\n");
  commitAll(root, "base", -3600);

  const environment = (extra: RunOptions["env"] = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, CAPTURE_CLAUDE_HOME: claudeHome, CAPTURE_CODEX_HOME: codexHome };
    for (const [name, value] of Object.entries(extra)) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    return env;
  };
  const run = (args: string[], cwd = root, options: RunOptions = {}): { stdout: string; stderr: string; status: number } => {
    const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: environment(options.env), input: options.input ?? "" });
    return { stdout: result.stdout, stderr: result.stderr, status: result.status ?? -1 };
  };
  const runAsync = (args: string[], options: RunOptions = {}): Promise<{ stdout: string; stderr: string; status: number }> =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: environment(options.env), stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolvePromise({ stdout, stderr, status: code ?? -1 }));
      child.stdin.end(options.input ?? "");
    });
  return {
    root,
    home,
    claudeHome,
    codexHome,
    run,
    runAsync,
    json<T>(args: string[]): T {
      const result = run([...args, "--json"]);
      try {
        return JSON.parse(result.stdout) as T;
      } catch {
        throw new Error(`capture ${args.join(" ")} did not print JSON (exit ${result.status}): ${result.stdout}\n${result.stderr}`);
      }
    },
  };
}
