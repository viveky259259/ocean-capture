import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import { EXIT_OK } from "../src/errors.ts";
import type { ShareBody } from "../src/share.ts";
import { at, createTestRepo, type TestRepo } from "./helpers/repo.ts";
import { fakeGh, writeStoredSession } from "./helpers/share.ts";
import { ClaudeChat } from "./helpers/transcripts.ts";

const HEAD = "a".repeat(40);

function dryRun(repo: TestRepo, id: string): { body: ShareBody; stderr: string } {
  const gh = fakeGh(dirname(repo.root), "ocean/test", "123", 7, HEAD);
  const env = { PATH: `${gh.dir}${delimiter}${process.env["PATH"] ?? ""}` };
  const result = repo.run(["share", id, "--pr", "7", "--github-repo", "ocean/test", "--dry-run", "--json"], repo.root, { env });
  assert.equal(result.status, EXIT_OK, result.stderr);
  return { body: JSON.parse(result.stdout) as ShareBody, stderr: result.stderr };
}

/** A chat Capture recorded, which then went on: the store is behind the transcript. */
function chatThatWentOn(repo: TestRepo): ClaudeChat {
  const chat = new ClaudeChat("00000000-0000-4000-8000-005e6f7a8b9c", repo.root).user(10, "Round refunds down.").say(20, "Done.");
  chat.write(repo.claudeHome);
  assert.equal(repo.run(["run", "--quiet"]).status, EXIT_OK);
  chat.user(30, "Also refuse a refund on a cancelled payment.").say(40, "Refused now.");
  chat.write(repo.claudeHome);
  return chat;
}

test("share sends what was said after the last capture", (t) => {
  const repo = createTestRepo(t);
  chatThatWentOn(repo);
  const { body } = dryRun(repo, "claude-5e6f7a8b9c");
  assert.deepEqual(
    body.turns.map((turn) => turn.text),
    ["Round refunds down.", "Done.", "Also refuse a refund on a cancelled payment.", "Refused now."],
  );
  assert.equal(body.turns.at(-1)?.at, at(40));
});

test("share says how many messages were added since the last capture, and only when some were", (t) => {
  const repo = createTestRepo(t);
  const chat = chatThatWentOn(repo);
  assert.match(dryRun(repo, "claude-5e6f7a8b9c").stderr, /2 messages added since the last capture/);
  // That dry run captured them, so a second one has nothing to report.
  assert.equal(dryRun(repo, "claude-5e6f7a8b9c").stderr, "");
  chat.user(50, "One more.").think(55, "Not a message.");
  chat.write(repo.claudeHome);
  assert.match(dryRun(repo, "claude-5e6f7a8b9c").stderr, /1 message added since the last capture/);
});

test("a chat captured for the first time by share reports nothing added", (t) => {
  const repo = createTestRepo(t);
  assert.equal(repo.run(["run", "--quiet"]).status, EXIT_OK);
  new ClaudeChat("00000000-0000-4000-8000-005e6f7a8b9c", repo.root).user(10, "Round refunds down.").write(repo.claudeHome);
  assert.equal(dryRun(repo, "claude-5e6f7a8b9c").stderr, "");
});

test("the refresh keeps the store's choice to leave thinking and tool output out", (t) => {
  const repo = createTestRepo(t);
  const chat = chatThatWentOn(repo);
  assert.equal(repo.run(["run", "--quiet", "--no-thinking", "--no-tool-output"]).status, EXIT_OK);
  chat.think(50, "private reasoning").say(60, "One more thing.");
  chat.write(repo.claudeHome);
  dryRun(repo, "claude-5e6f7a8b9c");
  const stored = repo.json<{ events: { kind: string; text: string }[] }>(["show", "claude-5e6f7a8b9c"]);
  assert.ok(JSON.stringify(stored).includes("One more thing."));
  assert.ok(!JSON.stringify(stored).includes("private reasoning"));
});

test("a chat whose transcript is gone is shared as stored", (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", [{ kind: "user", at: at(10), text: "Round refunds down." } as never]);
  assert.deepEqual(
    dryRun(repo, "claude-5e6f7a8b9c").body.turns.map((turn) => turn.text),
    ["Round refunds down."],
  );
});

test("a refresh that fails says so and leaves the stored chat to be shared", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const repo = createTestRepo(t);
  chatThatWentOn(repo);
  const sessions = join(repo.root, ".capture", "sessions");
  chmodSync(sessions, 0o555);
  try {
    const { body, stderr } = dryRun(repo, "claude-5e6f7a8b9c");
    assert.equal(body.turns.length, 2);
    assert.match(stderr, /could not be refreshed .*sharing the copy stored/);
  } finally {
    chmodSync(sessions, 0o755);
  }
});
