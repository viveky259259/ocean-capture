import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import test from "node:test";

import { CaptureError, EXIT_GIT, EXIT_NOT_SENT, EXIT_USAGE } from "../src/errors.ts";
import { createShareRedactor, type Redactor } from "../src/redact.ts";
import { agentToken, buildShareBody, githubRepository, MAX_TURN_BYTES, resolvePullRequest, type PullRequestRef, type ShareBody } from "../src/share.ts";
import type { StoredEvent } from "../src/store.ts";
import { createTestRepo, git } from "./helpers/repo.ts";
import { fakeGh, writeStoredSession } from "./helpers/share.ts";
import { leakedSecrets, SECRET_LEAK_CASES } from "./fixtures/secret-leak-cases.ts";

/**
 * The upload body of ADR-0021 (ocean-platform), `ocean.agent-chat.v2`. The golden file is copied unchanged from
 * ocean-assurance commit e4f30448, `fintech-review/test/fixtures/agent-chat-v2.golden.json`; its `request` is
 * what a client sends. Every repository that writes or reads the format tests against the same file.
 */
interface Golden {
  request: ShareBody;
}
const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/agent-chat-v2.golden.json", import.meta.url), "utf8")) as Golden;
const PR: PullRequestRef = GOLDEN.request.pull_request;

/** The golden chat's turns, as Capture stores them, with the events `share` must leave out around them. */
const GOLDEN_EVENTS: Omit<StoredEvent, "n">[] = [
  { at: "2026-12-07T09:59:00.000Z", kind: "system", text: "<system-reminder>harness text, not a request</system-reminder>" },
  { at: "2026-12-07T10:00:00.000Z", kind: "user", text: "Cap every refund at the captured amount. The staging key is API_KEY=[redacted]." },
  { at: "2026-12-07T10:01:00.000Z", kind: "thinking", text: "The cap is the captured amount." },
  { at: "2026-12-07T10:01:10.000Z", kind: "tool", tool: "Edit", text: "src/refund.ts" },
  { at: "2026-12-07T10:01:11.000Z", kind: "result", text: "The file has been updated." },
  { at: "2026-12-07T10:02:00.000Z", kind: "assistant", text: "I will cap refunds at the captured amount and add a test for a refund above it." },
  { at: null, kind: "user", text: "Also refuse a refund on a cancelled payment." },
];

function shareEnv(gh: { dir: string }): Record<string, string | undefined> {
  return { PATH: `${gh.dir}${delimiter}${process.env["PATH"] ?? ""}`, CAPTURE_HUB: undefined, CAPTURE_AUTH_CLIENT_ID: undefined, CAPTURE_AUTH_DEVICE_URL: undefined, CAPTURE_AUTH_TOKEN_URL: undefined, CAPTURE_AUTH_RESOURCE: undefined };
}

function session(events: Omit<StoredEvent, "n">[], agent = "claude-code"): Parameters<typeof buildShareBody>[0] {
  return {
    format: 1,
    id: "claude-5e6f7a8b9c",
    agent,
    sessionId: "s",
    title: null,
    branch: null,
    startedAt: null,
    endedAt: null,
    capturedAt: "2026-12-07T11:00:00.000Z",
    source: { path: "", size: 0, mtimeMs: 0 },
    options: { thinking: true, toolOutput: true },
    redactions: 0,
    evidence: [],
    events: events.map((event, i) => ({ ...event, n: i + 1 })),
    requests: [],
    commits: [],
  };
}

test("share --dry-run --json prints exactly the golden request for a stored chat holding the same turns", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), GOLDEN.request, "stdout is the body and nothing else");
  assert.equal(result.stderr, "", "nothing to say about an untrimmed chat");
  assert.deepEqual(gh.calls(), ["api repos/ocean/test --jq .id", "pr view 7 --repo ocean/test --json headRefOid --jq .headRefOid"]);
});

test("share takes the repository from the origin remote when --github-repo is not given", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  git(repo.root, "remote", "add", "origin", "git@github.com:ocean/test.git");
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  const result = repo.run(["share", "claude-5e6f", "--pr", "7", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), GOLDEN.request);
});

test("share without --github-repo or a GitHub origin says how to name the repository", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, EXIT_USAGE);
  assert.match(result.stderr, /--github-repo/);
  assert.equal(result.stdout, "");
  assert.deepEqual(gh.calls(), []);
});

test("share needs gh, and says so when it is missing or the pull request is unknown", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  // The system folders only: git is there, gh is not.
  const bare = "/usr/bin:/bin";
  if (existsSync("/usr/bin/gh") || existsSync("/bin/gh") || !existsSync("/usr/bin/git")) return t.skip("needs git, and no gh, in /usr/bin");
  const missing = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: { PATH: bare } });
  assert.equal(missing.status, EXIT_GIT, missing.stderr);
  assert.match(missing.stderr, /gh, the GitHub CLI, was not found/);
  assert.equal(missing.stdout, "");

  const unknown = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "8", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(unknown.status, EXIT_GIT);
  assert.match(unknown.stderr, /gh pr view failed: GraphQL: Could not resolve to a PullRequest/);
});

test("share --pr must be a pull request number", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  for (const args of [["--pr", "0"], ["--pr", "seven"], []]) {
    const result = repo.run(["share", "claude-5e6f7a8b9c", ...args, "--github-repo", "ocean/test", "--dry-run", "--json"]);
    assert.equal(result.status, EXIT_USAGE, args.join(" "));
    assert.match(result.stderr, /--pr/);
  }
});

test("the body holds user and assistant events only, in order, with their times", () => {
  const { body, trimmed } = buildShareBody(session(GOLDEN_EVENTS), PR, { home: null });
  assert.equal(trimmed, null);
  assert.deepEqual(body, GOLDEN.request);
  assert.deepEqual(Object.keys(body), ["schema_version", "pull_request", "origin", "agent", "session_id", "redaction", "redactions", "turns"]);
});

test("the agent is one short token, as the hub requires", () => {
  assert.equal(agentToken("claude-code"), "claude-code");
  assert.equal(agentToken("codex"), "codex");
  assert.equal(agentToken("Claude Code"), "claude-code");
  assert.equal(agentToken("  Some Agent/2.0 "), "some-agent-2.0");
  assert.equal(agentToken("!!!"), "unknown");
  assert.equal(agentToken("a".repeat(80)).length, 64);
});

test("a GitHub remote names its repository; other remotes do not", () => {
  for (const url of ["git@github.com:ocean/test.git", "https://github.com/ocean/test.git", "https://github.com/ocean/test", "ssh://git@github.com/ocean/test.git", "https://user@github.com/ocean/test/"]) {
    assert.equal(githubRepository(url), "ocean/test", url);
  }
  for (const url of ["git@gitlab.com:ocean/test.git", "/srv/git/test.git", "https://github.com/ocean", "https://github.com.evil.test/ocean/test"]) {
    assert.equal(githubRepository(url), null, url);
  }
});

test("the pull request's repository id and head come from gh, and are checked", () => {
  const calls: string[] = [];
  const gh = (answers: Record<string, string>) => (args: readonly string[]) => {
    calls.push(args.join(" "));
    return answers[args[0] ?? ""] ?? "";
  };
  assert.deepEqual(resolvePullRequest("ocean/test", 7, gh({ api: "44\n", pr: `${PR.head_sha}\n` })), PR);
  assert.deepEqual(calls, ["api repos/ocean/test --jq .id", "pr view 7 --repo ocean/test --json headRefOid --jq .headRefOid"]);
  assert.throws(() => resolvePullRequest("ocean/test", 7, gh({ api: "not-a-number", pr: PR.head_sha })), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_GIT);
  assert.throws(() => resolvePullRequest("ocean/test", 7, gh({ api: "44", pr: "main" })), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_GIT);
});

test("every leak case is blanked before the body is printed, in requests and replies alike", (t) => {
  const repo = createTestRepo(t);
  const events: Omit<StoredEvent, "n">[] = SECRET_LEAK_CASES.flatMap(({ text }, i) => [
    { at: `2026-12-07T10:${String(i).padStart(2, "0")}:00.000Z`, kind: "user" as const, text },
    { at: `2026-12-07T10:${String(i).padStart(2, "0")}:30.000Z`, kind: "assistant" as const, text: `You wrote: ${text}` },
  ]);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", events);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    leakedSecrets(result.stdout).map(({ text }) => text),
    [],
    "no raw value reaches the body",
  );
  const body = JSON.parse(result.stdout) as ShareBody;
  assert.equal(body.turns.length, 2 * SECRET_LEAK_CASES.length);
  assert.equal(body.redactions, 2 * SECRET_LEAK_CASES.length, "each blanked value is counted once");
  for (const turn of body.turns) assert.match(turn.text, /\[redacted: [a-z ]+\]/);
});

test("each leak case alone is blanked by the share redactor, and blanking again finds nothing more", () => {
  for (const { text, secret } of SECRET_LEAK_CASES) {
    const redactor = createShareRedactor(null);
    const once = redactor.clean(text);
    assert.ok(!once.includes(secret), `${secret} survived: ${once}`);
    const again = createShareRedactor(null);
    assert.equal(again.clean(once), once, `not stable: ${once}`);
    assert.equal(again.count, 0);
  }
});

test("a secret that survives redaction stops the body: nothing is printed, and the secret is not echoed", (t) => {
  const broken: Redactor = { clean: (text) => text, count: 0 };
  for (const { text, secret } of SECRET_LEAK_CASES) {
    assert.throws(
      () => buildShareBody(session([{ at: null, kind: "user", text }]), PR, { home: null, redactor: broken }),
      (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT && /turn 1/.test(error.message) && !error.message.includes(secret) && !error.hint.includes(secret),
      text,
    );
  }
  t.diagnostic("the check is independent of the redactor that cleaned the text");
});

test("a chat over 256 KiB keeps its earliest turns that fit, and says so", (t) => {
  const repo = createTestRepo(t);
  const big = (c: string): string => c.repeat(100 * 1024);
  const events: Omit<StoredEvent, "n">[] = [
    { at: null, kind: "user", text: big("a") },
    { at: null, kind: "assistant", text: big("b") },
    { at: null, kind: "user", text: big("c") },
    { at: null, kind: "assistant", text: "short" },
  ];
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", events);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);

  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, 0, result.stderr);
  const body = JSON.parse(result.stdout) as ShareBody;
  assert.deepEqual(
    body.turns.map((turn) => turn.text[0]),
    ["a", "b"],
    "the third turn would pass 256 KiB, so it and every later turn are left out",
  );
  assert.ok(body.turns.reduce((bytes, turn) => bytes + Buffer.byteLength(turn.text), 0) <= MAX_TURN_BYTES);
  assert.match(result.stderr, /kept the first 2 of 4 turns/);

  const { trimmed } = buildShareBody(session(events), PR, { home: null });
  assert.deepEqual(trimmed, { kept: 2, total: 4, bytes: 2 * 100 * 1024 });
});

test("a chat with no non-blank request is refused, before and after trimming", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", [
    { at: null, kind: "system", text: "harness" },
    { at: null, kind: "user", text: "  \n " },
    { at: null, kind: "assistant", text: "Hello." },
  ]);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);
  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, EXIT_NOT_SENT);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /no request from you/);

  // The only request lies past 256 KiB: trimming would leave none, so the chat is refused too.
  assert.throws(
    () =>
      buildShareBody(
        session([
          { at: null, kind: "assistant", text: "x".repeat(MAX_TURN_BYTES) },
          { at: null, kind: "user", text: "the request" },
        ]),
        PR,
        { home: null },
      ),
    (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT && /no request from you/.test(error.message),
  );
});

test("a dry run without --json shows the summary and the body, and sends nothing", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", GOLDEN_EVENTS);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, PR.head_sha);
  const result = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--dry-run"], repo.root, { env: shareEnv(gh) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ocean\/test#7/);
  assert.match(result.stdout, /3 turns \(2 requests, 1 reply\)/);
  assert.match(result.stdout, /Nothing was sent \(--dry-run\)/);
  assert.ok(result.stdout.includes(JSON.stringify(GOLDEN.request, null, 2)));
});

test("share is listed in the help, with what it sends and where", (t) => {
  const repo = createTestRepo(t);
  const help = repo.run(["--help"]);
  assert.match(help.stdout, /share <id> --pr <n>/);
  assert.match(help.stdout, /only `capture share` uses the network/i);
});

test("review cases (ocean-capture#1): a value led by punctuation or dressed as a marker is blanked; a real marker stays", () => {
  const leaked = ["pwd=,letmein99", "password=;hunter2hunter2", "pwd=a,bcdef99", "pwd=[redacted-but-real-8f93]", `token: "[redacted-but-real-8f93]"`];
  for (const text of leaked) {
    const redactor = createShareRedactor(null);
    const once = redactor.clean(text);
    assert.doesNotMatch(once, /letmein99|hunter2hunter2|bcdef99|but-real-8f93/, `survived: ${once}`);
    assert.equal(redactor.count, 1, text);
    const again = createShareRedactor(null);
    assert.equal(again.clean(once), once, `not stable: ${once}`);
  }
  for (const marker of ["API_KEY=[redacted]", "pwd=[redacted: credential]", `token: "[redacted: credential]"`, "password=[redacted], then"]) {
    const redactor = createShareRedactor(null);
    assert.equal(redactor.clean(marker), marker);
    assert.equal(redactor.count, 0, marker);
  }
  // Mid-sentence, a trailing comma is punctuation, not part of the value (at a line start the stored pattern takes it too).
  assert.equal(createShareRedactor(null).clean("then password=abc12, next"), "then password=[redacted: credential], next");
});
