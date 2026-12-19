import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { CaptureReport } from "../src/capture.ts";
import type { SearchHit, WhyResult } from "../src/query.ts";
import type { StoredSession } from "../src/store.ts";
import { at, commitAll, createTestRepo, git, MONEY_JS, writeRepoFile, type TestRepo } from "./helpers/repo.ts";
import { ClaudeChat, CodexChat } from "./helpers/transcripts.ts";

const CLAUDE_ID = "11111111-2222-3333-4444-5e6f7a8b9c0d";
const CLAUDE = "claude-6f7a8b9c0d";
const CODEX_ID = "01a15385-ffff-7021-858f-76328e724e4b";
const CODEX = "codex-328e724e4b";
const ROUNDED = MONEY_JS.replace("Math.floor(amount)", "Math.round(amount)");

/**
 * The story most tests share: a Claude Code chat rounds refunds and commits it itself; a Codex chat edits
 * charge() and the person commits that by hand a little later.
 */
function story(repo: TestRepo): { claudeCommit: string; codexCommit: string } {
  writeRepoFile(repo.root, "src/money.js", ROUNDED);
  const claudeCommit = commitAll(repo.root, "round refunds to the nearest paise", 30);
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(0, "<system-reminder>harness text, not a request</system-reminder>")
    .user(10, "refunds should round to the nearest paise, not truncate")
    .think(12, "Math.floor truncates; Math.round is what they want.")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .tool(29, "Bash", { command: 'git commit -am "round refunds to the nearest paise"' }, `[main ${claudeCommit.slice(0, 7)}] round refunds to the nearest paise\n 1 file changed, 1 insertion(+), 1 deletion(-)`)
    .say(35, "Refunds now round to the nearest paise.")
    .user(40, "thanks, what does charge do?")
    .say(42, "It returns the amount unchanged.")
    .write(repo.claudeHome);

  writeRepoFile(repo.root, "src/money.js", ROUNDED.replace("  return amount;", "  return retry(amount);"));
  const codexCommit = commitAll(repo.root, "retry the charge", 400);
  new CodexChat(CODEX_ID, repo.root)
    .user(100, "add a retry to the charge call")
    .patch(110, "src/money.js", "  return amount;", "  return retry(amount);")
    .say(120, "Added the retry. I did not commit it.")
    .write(repo.codexHome);
  return { claudeCommit, codexCommit };
}

test("capture then why: a line is traced to its commit, chat and request, in a repository with no remote", (t) => {
  const repo = createTestRepo(t);
  const { claudeCommit, codexCommit } = story(repo);
  assert.equal(git(repo.root, "remote").trim(), "", "the fixture repository has no remote");

  const report = repo.json<CaptureReport>(["capture"]);
  assert.equal(report.created, true);
  assert.deepEqual(report.stored.map((entry) => [entry.id, entry.change, entry.commits]).sort(), [
    [CLAUDE, "new", 1],
    [CODEX, "new", 1],
  ]);

  const refund = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.equal(refund.commits.length, 1);
  assert.equal(refund.commits[0]?.sha, claudeCommit);
  assert.deepEqual(
    refund.commits[0]?.chats.map((chat) => [chat.id, chat.link, chat.request?.n, chat.request?.text]),
    [[CLAUDE, "commit-output", 1, "refunds should round to the nearest paise, not truncate"]],
  );

  const charge = repo.json<WhyResult>(["why", "src/money.js:6"]);
  assert.equal(charge.commits[0]?.sha, codexCommit);
  assert.deepEqual(
    charge.commits[0]?.chats.map((chat) => [chat.id, chat.link, chat.request?.text]),
    [[CODEX, "files", "add a retry to the charge call"]],
    "a hand-made commit is tied to the chat that edited its file",
  );

  const text = repo.run(["why", "src/money.js:2"]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, new RegExp(`commit ${claudeCommit.slice(0, 7)} .*"round refunds to the nearest paise"`));
  assert.match(text.stdout, new RegExp(`chat ${CLAUDE} \\(Claude Code\\), request 1 \\(wrote this line\\), link: the chat ran this commit`));
  assert.match(text.stdout, /asked: "refunds should round to the nearest paise, not truncate"/);
  assert.match(text.stdout, new RegExp(`read:  capture show ${CLAUDE} \\d+-\\d+`));

  const file = repo.json<WhyResult>(["why", "src/money.js"]);
  assert.deepEqual(
    file.commits.map((commit) => [commit.subject, commit.chats.map((chat) => chat.id)]),
    [
      ["retry the charge", [CODEX]],
      ["round refunds to the nearest paise", [CLAUDE]],
      ["base", []],
    ],
  );
});

test("the store stays out of git: ignored through .git/info/exclude, with .gitignore untouched", (t) => {
  const repo = createTestRepo(t);
  story(repo);
  repo.run(["capture"]);
  assert.ok(existsSync(join(repo.root, ".capture", "sessions", `${CLAUDE}.json`)));
  assert.equal(git(repo.root, "status", "--porcelain").trim(), "");
  assert.match(readFileSync(join(repo.root, ".git", "info", "exclude"), "utf8"), /^\/\.capture\/$/m);
  assert.equal(existsSync(join(repo.root, ".gitignore")), false);

  // Removing the line is how a person opts in to committing the store; a later capture does not put it back.
  const exclude = join(repo.root, ".git", "info", "exclude");
  writeFileSync(exclude, readFileSync(exclude, "utf8").replace("/.capture/\n", ""));
  repo.run(["capture"]);
  assert.doesNotMatch(readFileSync(exclude, "utf8"), /^\/\.capture\/$/m);
});

test("why follows a line that later commits moved, and a file that was renamed", (t) => {
  const repo = createTestRepo(t);
  const { claudeCommit } = story(repo);
  repo.run(["capture"]);

  // A later hand-made commit, long after both chats, pushes the refund line from 2 to 6 and renames the file.
  const current = readFileSync(join(repo.root, "src/money.js"), "utf8");
  writeRepoFile(repo.root, "src/money.js", `// Money helpers.\n// Amounts are in paise.\n// Added by hand.\n\n${current}`);
  const header = commitAll(repo.root, "add a header comment", 9000);
  git(repo.root, "mv", "src/money.js", "src/payments.js");
  commitAll(repo.root, "rename money to payments", 9100);

  assert.match(readFileSync(join(repo.root, "src/payments.js"), "utf8").split("\n")[5] ?? "", /Math\.round/);
  const moved = repo.json<WhyResult>(["why", "src/payments.js:6"]);
  assert.equal(moved.commits[0]?.sha, claudeCommit);
  assert.equal(moved.commits[0]?.path, "src/money.js");
  assert.equal(moved.commits[0]?.chats[0]?.id, CLAUDE);

  assert.match(repo.run(["why", "src/payments.js:1"]).stdout, /not seen by the last `capture`/);
  repo.run(["capture"]);
  const added = repo.run(["why", "src/payments.js:1"]);
  assert.equal(added.status, 1, "a line no chat wrote is reported as unexplained once the store has seen its commit");
  assert.match(added.stdout, new RegExp(`commit ${header.slice(0, 7)}`));
  assert.match(added.stdout, /no stored chat explains this commit/);
});

test("capture can run mid-chat and again later: the stored chat is updated and new commits are linked", (t) => {
  const repo = createTestRepo(t);
  const chat = new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "refunds should round to the nearest paise, not truncate")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.");
  chat.write(repo.claudeHome, true);
  writeRepoFile(repo.root, "src/money.js", ROUNDED);

  assert.deepEqual(repo.json<CaptureReport>(["capture"]).stored.map((entry) => [entry.change, entry.commits]), [["new", 0]]);
  const before = repo.json<WhyResult>(["why", "src/money.js"]);
  assert.deepEqual(before.uncommitted.map((entry) => [entry.id, entry.request?.n]), [[CLAUDE, 1]], "an edit no commit carries yet is still reported");
  assert.equal(before.explained, true);
  assert.equal(repo.json<WhyResult>(["why", "src/money.js:2"]).uncommittedLine, true);

  // The person commits by hand; the transcript has not changed, only git has.
  commitAll(repo.root, "round refunds", 200);
  assert.deepEqual(repo.json<CaptureReport>(["capture"]).stored.map((entry) => [entry.change, entry.commits]), [["relinked", 1]]);
  assert.equal(repo.json<WhyResult>(["why", "src/money.js:2"]).commits[0]?.chats[0]?.link, "files");

  // A short follow-up that edits the same file and is committed: why also shows the request that began the work.
  chat
    .user(210, "yes, and name the constant")
    .tool(215, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.round(amount)", new_string: "Math.round(amount * UNIT) / UNIT" }, "The file has been updated.")
    .write(repo.claudeHome);
  writeRepoFile(repo.root, "src/money.js", ROUNDED.replace("Math.round(amount)", "Math.round(amount * UNIT) / UNIT"));
  commitAll(repo.root, "name the unit", 230);
  repo.run(["capture"]);
  const followUp = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.equal(followUp.commits[0]?.chats[0]?.request?.text, "yes, and name the constant");
  assert.deepEqual(followUp.commits[0]?.chats[0]?.earlier.map((request) => request.n), [1]);
  assert.deepEqual(followUp.uncommitted, []);
  writeRepoFile(repo.root, "src/money.js", ROUNDED);
  const sha = commitAll(repo.root, "round refunds again", 240);

  // The chat goes on.
  chat.user(300, "now add a test for it").say(305, "Added.").write(repo.claudeHome);
  const third = repo.json<CaptureReport>(["capture"]);
  assert.deepEqual(third.stored.map((entry) => [entry.change, entry.requests, entry.commits]), [["updated", 3, 3]]);
  assert.equal(repo.json<CaptureReport>(["capture"]).stored.length, 0, "nothing changed, nothing rewritten");
  assert.equal(repo.json<WhyResult>(["why", "src/money.js:2"]).commits[0]?.sha, sha);
});

test("a commit made while a chat ran, with nothing else tying them, is a weak link that a stronger one hides", (t) => {
  const repo = createTestRepo(t);
  const { claudeCommit } = story(repo);
  // A second chat was only talking while the first one committed.
  new ClaudeChat("99999999-0000-0000-0000-00000000abcd", repo.root).user(5, "explain the folder layout").say(60, "src holds the code.").write(repo.claudeHome);
  writeRepoFile(repo.root, "README.md", "# project\n\nNotes.\n");
  const readme = commitAll(repo.root, "notes", 50);
  repo.run(["capture"]);

  const refund = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.equal(refund.commits[0]?.sha, claudeCommit);
  assert.deepEqual(refund.commits[0]?.chats.map((chat) => chat.link), ["commit-output"]);

  const notes = repo.json<WhyResult>(["why", "README.md:3"]);
  assert.equal(notes.commits[0]?.sha, readme);
  assert.deepEqual(notes.commits[0]?.chats.map((chat) => [chat.id, chat.link]), [["claude-000000abcd", "time"]]);
  assert.match(repo.run(["why", "README.md:3"]).stdout, /weak: the commit was made while the chat was running/);
});

test("chats of other folders are not captured, and an edit that failed changes nothing", (t) => {
  const repo = createTestRepo(t);
  const elsewhere = join(repo.home, "other-project");
  mkdirSync(elsewhere);
  new ClaudeChat("aaaaaaaa-0000-0000-0000-00000000e15e", elsewhere).user(1, "unrelated work").write(repo.claudeHome);
  new CodexChat("01a15385-0000-7000-8000-0000000e15e0", elsewhere).user(1, "unrelated work").write(repo.codexHome);
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "rename refund to refundPaise")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "nope", new_string: "x" }, "String to replace not found in file.", true)
    .tool(20, "Edit", { file_path: join(elsewhere, "notes.txt"), old_string: "a", new_string: "b" }, "The file has been updated.")
    .write(repo.claudeHome);

  const report = repo.json<CaptureReport>(["capture"]);
  assert.deepEqual(report.stored.map((entry) => entry.id), [CLAUDE]);
  assert.equal(report.elsewhere, 2);
  const session = repo.json<StoredSession>(["show", CLAUDE]);
  assert.deepEqual(session.requests[0]?.edited, []);
  assert.deepEqual(session.events[1]?.files, [{ path: "src/money.js", how: "read" }]);
  assert.deepEqual(session.events[3]?.files, [{ path: "~/other-project/notes.txt", how: "read" }]);
  assert.equal(repo.json<WhyResult>(["why", "src/money.js"]).explained, false);
});

test("secrets are blanked before anything is written, and env files never reach the store", (t) => {
  const repo = createTestRepo(t);
  const secrets = {
    aws: "AKIA" + "IOSFODNN7EXAMPLE",
    github: "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
    envValue: "made-up-database-value-42",
    envPlain: "plain-looking-value-with-no-pattern",
    privateKey: "MIIEowIBAAKCAQEAfakefakefake",
  };
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, `deploy with the key ${secrets.aws} please`)
    .think(11, `They pasted ${secrets.aws} in the chat.`)
    .tool(12, "Bash", { command: `curl -H "Authorization: Bearer ${secrets.github}" https://api.example.test` }, `{"token": "${secrets.github}"}`)
    .tool(14, "Read", { file_path: join(repo.root, ".env") }, `DB_PASSWORD=${secrets.envValue}\nGREETING=${secrets.envPlain}\n`)
    .tool(16, "Bash", { command: "cat ./.env.local" }, `GREETING=${secrets.envPlain}\n`)
    .tool(18, "Write", { file_path: join(repo.root, ".env"), content: `GREETING=${secrets.envPlain}\n` }, "File created.")
    .tool(20, "Bash", { command: "cat ~/.ssh/id_rsa" }, `-----BEGIN RSA PRIVATE${" "}KEY-----\n${secrets.privateKey}\n-----END RSA PRIVATE${" "}KEY-----`)
    .say(22, `Used ${repo.home}/deploy.sh with DB_PASSWORD=${secrets.envValue}`)
    .write(repo.claudeHome);

  const report = repo.json<CaptureReport>(["capture"]);
  assert.ok(report.redactions >= 5, `expected several redactions, got ${report.redactions}`);
  const stored = readdirSync(join(repo.root, ".capture"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json") && name !== "cache.json")
    .map((name) => readFileSync(join(repo.root, ".capture", name), "utf8"))
    .join("\n");
  for (const [name, secret] of Object.entries(secrets)) assert.ok(!stored.includes(secret), `${name} reached the store`);
  assert.ok(!stored.includes(repo.home), "the home folder is written as ~");
  assert.match(stored, /~\/deploy\.sh/);
  assert.match(stored, /\[redacted: content of an env file\]/);
  assert.match(stored, /\[redacted: output of a tool that read an env file\]/);
  assert.match(stored, /\[redacted: AWS access key\]/);

  // What the commands print comes from the store, so it is clean too.
  const shown = repo.run(["show", CLAUDE, "1-99", "--full"]).stdout + repo.run(["search", "deploy", "key"]).stdout;
  for (const secret of Object.values(secrets)) assert.ok(!shown.includes(secret));
});

test("--no-thinking and --no-tool-output drop both before writing, are remembered, and keep the commit link", (t) => {
  const repo = createTestRepo(t);
  const { claudeCommit } = story(repo);
  repo.run(["capture"]);
  const kinds = (): string[] => repo.json<StoredSession>(["show", CLAUDE]).events.map((event) => event.kind);
  assert.ok(kinds().includes("thinking") && kinds().includes("result"));

  repo.run(["capture", "--no-thinking", "--no-tool-output"]);
  assert.deepEqual(kinds(), ["system", "user", "tool", "tool", "assistant", "user", "assistant"]);
  assert.doesNotMatch(readFileSync(join(repo.root, ".capture", "sessions", `${CLAUDE}.json`), "utf8"), /Math\.floor truncates|file has been updated/);

  repo.run(["capture"]);
  assert.ok(!kinds().includes("thinking"), "the choice is remembered by later captures, as the hook's would be");
  const refund = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.equal(refund.commits[0]?.sha, claudeCommit);
  assert.equal(refund.commits[0]?.chats[0]?.link, "commit-output", "the commit id was read from the output before it was dropped");

  repo.run(["capture", "--thinking", "--tool-output"]);
  assert.ok(kinds().includes("thinking") && kinds().includes("result"));
});

test("search ranks requests by their words over the whole chat text; show prints a range", (t) => {
  const repo = createTestRepo(t);
  story(repo);
  repo.run(["capture"]);

  const hits = repo.json<{ hits: SearchHit[] }>(["search", "round", "paise"]).hits;
  assert.equal(hits[0]?.id, CLAUDE);
  assert.equal(hits[0]?.request.n, 1);
  assert.equal(hits[0]?.commits.length, 1);

  // "retry" is in the Codex request; "truncates" only in the first chat's thinking, not in any request.
  assert.equal(repo.json<{ hits: SearchHit[] }>(["search", "retry"]).hits[0]?.id, CODEX);
  const deep = repo.json<{ hits: SearchHit[] }>(["search", "truncates"]).hits;
  assert.deepEqual(deep.map((hit) => [hit.id, hit.request.n]), [[CLAUDE, 1]]);
  assert.match(deep[0]?.snippet ?? "", /truncates/);

  const none = repo.run(["search", "kubernetes"]);
  assert.equal(none.status, 1);
  assert.match(none.stdout, /No stored request mentions/);

  const summary = repo.run(["show", "6f7a8b"]);
  assert.equal(summary.status, 0);
  assert.match(summary.stdout, /1\. events 2-\d+  refunds should round/);
  const range = repo.json<{ events: { n: number; kind: string; text: string }[] }>(["show", CLAUDE, "2-3"]);
  assert.deepEqual(range.events.map((event) => [event.n, event.kind]), [[2, "user"], [3, "thinking"]]);
  assert.match(repo.run(["show", CLAUDE, "4"]).stdout, /^\[4\] tool Edit/);
  assert.match(repo.run(["list"]).stdout, new RegExp(`${CODEX}.*\\n${CLAUDE}|${CLAUDE}.*\\n${CODEX}`));
});

test("hook install keeps an existing hook, captures after a commit, and remove restores the file", (t) => {
  const repo = createTestRepo(t);
  const hook = join(repo.root, ".git", "hooks", "post-commit");
  const original = "#!/bin/sh\necho mine > .git/mine-ran\n";
  mkdirSync(join(repo.root, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, original);
  chmodSync(hook, 0o755);

  assert.equal(repo.run(["hook", "install"]).status, 0);
  assert.equal(repo.run(["hook", "install"]).status, 0, "installing twice is harmless");
  assert.equal(readFileSync(hook, "utf8").split("# >>> capture").length, 2);
  assert.match(repo.run(["hook", "status"]).stdout, /^Installed/);

  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "refunds should round to the nearest paise, not truncate")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .write(repo.claudeHome);
  writeRepoFile(repo.root, "src/money.js", ROUNDED);
  git(repo.root, "add", "-A");
  // The hook runs the same CLI the test does, with the fixture home.
  execFileSync("git", ["commit", "-q", "-m", "round refunds"], {
    cwd: repo.root,
    env: { ...process.env, HOME: repo.home, USERPROFILE: repo.home, CAPTURE_CLAUDE_HOME: repo.claudeHome, CAPTURE_CODEX_HOME: repo.codexHome, GIT_COMMITTER_DATE: at(60), GIT_AUTHOR_DATE: at(60) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  assert.ok(existsSync(join(repo.root, ".git", "mine-ran")), "the hook that was there still runs");
  assert.equal(repo.json<WhyResult>(["why", "src/money.js:2"]).commits[0]?.chats[0]?.id, CLAUDE, "the commit itself triggered the capture");

  assert.match(repo.run(["hook", "remove"]).stdout, /^Removed/);
  assert.equal(readFileSync(hook, "utf8"), original);
  assert.match(repo.run(["hook", "remove"]).stdout, /not installed/);

  // A hook file Capture made itself is deleted again.
  writeFileSync(hook, "");
  execFileSync("rm", [hook]);
  repo.run(["hook", "install"]);
  repo.run(["hook", "remove"]);
  assert.equal(existsSync(hook), false);
});

test("a commit made after the last capture is reported as not linked yet, not as unexplained", (t) => {
  const repo = createTestRepo(t);
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "refunds should round to the nearest paise, not truncate")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .write(repo.claudeHome);
  writeRepoFile(repo.root, "src/money.js", ROUNDED);
  repo.run(["capture"]);
  // The person commits by hand after capturing, with no hook installed.
  const sha = commitAll(repo.root, "round refunds", 200);

  const stale = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.equal(stale.commits[0]?.sha, sha);
  assert.deepEqual(stale.commits[0]?.chats, []);
  assert.equal(stale.commits[0]?.afterCapture, true);
  assert.equal(stale.afterCapture, true);
  const text = repo.run(["why", "src/money.js:2"]).stdout;
  assert.match(text, /not seen by the last `capture` \(committed or fetched since\), so no chat is linked to it yet/);
  assert.match(text, /If an agent chat made it, run `capture` to link it/);
  assert.match(text, /`capture hook install` does that after every commit/);
  assert.doesNotMatch(text, /No stored chat explains this/);

  // A commit the last capture had already seen, that no chat explains, is still "unexplained".
  const base = repo.json<WhyResult>(["why", "README.md:1"]);
  assert.equal(base.afterCapture, false);
  assert.match(repo.run(["why", "README.md:1"]).stdout, /no stored chat explains this commit[\s\S]*No stored chat explains this\. If an agent wrote it/);

  repo.run(["capture"]);
  const linked = repo.json<WhyResult>(["why", "src/money.js:2"]);
  assert.deepEqual(linked.commits[0]?.chats.map((chat) => [chat.id, chat.link]), [[CLAUDE, "files"]]);
  assert.equal(linked.afterCapture, false);

  repo.run(["hook", "install"]);
  writeRepoFile(repo.root, "README.md", "# project\n\nMore.\n");
  // Committed without running the hook (plain git with the fixture env would run it; this one skips hooks).
  git(repo.root, "add", "-A");
  git(repo.root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "more");
  assert.doesNotMatch(repo.run(["why", "README.md:3"]).stdout, /capture hook install/, "no advice to install a hook that is installed");
});

test("files written by shell commands tie a hand-made commit to the chat that wrote them, by the lines written", (t) => {
  const repo = createTestRepo(t);
  const config = ["name: calc", "dependencies:", "  integration_test:", "    sdk: flutter", ""].join("\n");
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "add integration tests")
    .tool(15, "Bash", { command: "cat > config.yaml <<'EOF'\nname: calc\ndependencies:\nEOF" }, "")
    .user(20, "and the flutter sdk")
    .tool(25, "Bash", { command: "printf '  integration_test:\\n    sdk: flutter\\n' >> config.yaml && flutter pub get" }, "Got dependencies!")
    .write(repo.claudeHome);
  // Another chat wrote the same file at the same time, with lines that were not committed.
  new CodexChat(CODEX_ID, repo.root)
    .user(12, "sketch a config")
    .shell(18, "echo 'name: something-else' > config.yaml", "")
    .write(repo.codexHome);
  writeRepoFile(repo.root, "config.yaml", config);
  const sha = commitAll(repo.root, "add integration tests", 200);
  repo.run(["capture"]);

  const result = repo.json<WhyResult>(["why", "config.yaml:4"]);
  assert.equal(result.commits[0]?.sha, sha);
  assert.deepEqual(
    result.commits[0]?.chats.map((chat) => [chat.id, chat.link, chat.request?.text]),
    [[CLAUDE, "files", "and the flutter sdk"]],
    "the chat whose written lines the commit carries, not the other one that wrote the file",
  );
  assert.deepEqual(result.commits[0]?.chats[0]?.earlier.map((request) => request.n), [1], "the earlier request that wrote the file is shown too");

  const first = repo.json<WhyResult>(["why", "config.yaml:1"]);
  assert.deepEqual(
    first.commits[0]?.chats.map((chat) => [chat.request?.n, chat.wroteLine, chat.earlier.map((request) => request.n)]),
    [[1, true, [2]]],
    "a line names the request that wrote it, not the commit's last request",
  );
  assert.match(repo.run(["why", "config.yaml:1"]).stdout, /request 1 \(wrote this line\)[\s\S]*later, request 2: "and the flutter sdk"/);

  const session = repo.json<{ requests: { n: number; edited: string[] }[] }>(["show", CLAUDE]);
  assert.deepEqual(
    session.requests.map((request) => [request.n, request.edited]),
    [
      [1, ["config.yaml"]],
      [2, ["config.yaml"]],
    ],
  );
});

test("a shell write by full path still ties the commit to its own chat when the home folder is stored as ~", (t) => {
  const repo = createTestRepo(t, { underHome: true });
  const file = join(repo.root, "config.yaml");
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "add integration tests")
    .tool(15, "Bash", { command: `cat > ${file} <<'EOF'\nname: calc\ndependencies:\nEOF` }, "")
    .write(repo.claudeHome);
  // Another chat wrote the same file by full path too, with lines that were not committed.
  new CodexChat(CODEX_ID, repo.root)
    .user(12, "sketch a config")
    .shell(18, `echo 'name: something-else' > ${file}`, "")
    .write(repo.codexHome);
  writeRepoFile(repo.root, "config.yaml", ["name: calc", "dependencies:", ""].join("\n"));
  const sha = commitAll(repo.root, "add integration tests", 200);
  repo.run(["capture"]);

  const stored = repo.json<{ events: { text: string }[] }>(["show", CLAUDE]);
  assert.ok(stored.events.some((event) => event.text.includes("~/project/config.yaml")), "the stored command has the home folder written as ~");
  const result = repo.json<WhyResult>(["why", "config.yaml:1"]);
  assert.equal(result.commits[0]?.sha, sha);
  assert.deepEqual(
    result.commits[0]?.chats.map((chat) => [chat.id, chat.link]),
    [[CLAUDE, "files"]],
    "the chat whose written lines the commit carries, not the other chat that wrote the file",
  );
});

test("one commit carrying two requests' edits: each line names the request that wrote it", (t) => {
  const repo = createTestRepo(t);
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "refunds should round to the nearest paise, not truncate")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .user(20, "and retry the charge")
    .tool(25, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "  return amount;", new_string: "  return retry(amount);" }, "The file has been updated.")
    .write(repo.claudeHome);
  writeRepoFile(repo.root, "src/money.js", ROUNDED.replace("  return amount;", "  return retry(amount);"));
  commitAll(repo.root, "round refunds and retry charges", 200);
  repo.run(["capture"]);

  const refund = repo.json<WhyResult>(["why", "src/money.js:2"]).commits[0]?.chats[0];
  assert.deepEqual([refund?.request?.n, refund?.wroteLine, refund?.earlier.map((request) => request.n)], [1, true, [2]]);
  const charge = repo.json<WhyResult>(["why", "src/money.js:6"]).commits[0]?.chats[0];
  assert.deepEqual([charge?.request?.n, charge?.wroteLine, charge?.earlier.map((request) => request.n)], [2, true, [1]]);
  // A line no edit wrote (it was in the file before) keeps the commit's request.
  const unchanged = repo.json<WhyResult>(["why", "src/money.js"]).commits[0]?.chats[0];
  assert.deepEqual([unchanged?.request?.n, unchanged?.wroteLine], [2, false], "a whole-file question has no line to match");
});

test("a short piece another request added does not take the line from the request that wrote it", (t) => {
  const repo = createTestRepo(t);
  new ClaudeChat(CLAUDE_ID, repo.root)
    .user(10, "retry the charge")
    .tool(15, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "  return amount;", new_string: "  return retry(amount);" }, "The file has been updated.")
    .user(20, "rename floor in refund")
    .tool(25, "Edit", { file_path: join(repo.root, "src/money.js"), old_string: "floor", new_string: "retry" }, "The file has been updated.")
    .write(repo.claudeHome);
  writeRepoFile(repo.root, "src/money.js", MONEY_JS.replace("  return amount;", "  return retry(amount);").replace("floor", "retry"));
  commitAll(repo.root, "retry", 200);
  repo.run(["capture"]);
  const charge = repo.json<WhyResult>(["why", "src/money.js:6"]).commits[0]?.chats[0];
  assert.deepEqual([charge?.request?.n, charge?.wroteLine], [1, true], "\"retry\" alone is too short to claim the line");
});

test("errors say what to do, with the documented exit codes", (t) => {
  const repo = createTestRepo(t);
  const expectError = (args: string[], status: number, message: RegExp, cwd?: string): void => {
    const result = repo.run(args, cwd);
    assert.equal(result.status, status, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message);
    assert.ok(result.stderr.trim().split("\n").length >= 2, "an error comes with a next step");
  };
  expectError(["why", "src/money.js:2"], 4, /No stored chats yet[\s\S]*capture/);
  expectError(["capture"], 3, /not inside a git repository[\s\S]*git init/, repo.home);
  expectError(["frobnicate"], 2, /Unknown command 'frobnicate'/);
  expectError(["capture", "--since", "soon"], 2, /--since must be a whole number/);
  expectError(["capture", "--agent", "hal"], 2, /Unknown agent 'hal'[\s\S]*claude-code, codex/);

  const empty = repo.run(["capture"]);
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No chat of this repository was found[\s\S]*Start a chat with a coding agent/);

  expectError(["why"], 2, /why needs one file/);
  expectError(["why", "src/money.js:999"], 2, /has no line 999/);
  expectError(["why", "src/nope.js:1"], 2, /does not exist/);
  expectError(["why", join(repo.home, "x.js")], 2, /not a file inside/);
  expectError(["show", "claude-nope"], 1, /No stored chat matches[\s\S]*capture list/);
  expectError(["search"], 2, /search needs at least one word/);
  assert.equal(repo.run(["why", "src/money.js:2"]).status, 1, "a line no chat explains exits 1");
  assert.match(repo.run(["--help"]).stdout, /Usage: capture/);
  assert.match(repo.run(["status"]).stdout, /Store: .*\.capture/);
});

test("a store outside the repository leaves the repository untouched", (t) => {
  const repo = createTestRepo(t);
  story(repo);
  const store = join(repo.home, "capture-store");
  assert.equal(repo.run(["capture", "--store", store]).status, 0);
  assert.equal(existsSync(join(repo.root, ".capture")), false);
  assert.doesNotMatch(readFileSync(join(repo.root, ".git", "info", "exclude"), "utf8"), /capture/i);
  assert.equal(repo.json<WhyResult>(["why", "src/money.js:2", "--store", store]).commits[0]?.chats[0]?.id, CLAUDE);
});

test("chats in a second worktree of the repository are captured from the first", (t) => {
  const repo = createTestRepo(t);
  const lane = join(repo.home, "lane");
  git(repo.root, "worktree", "add", "-q", "-b", "lane", lane);
  writeRepoFile(lane, "src/money.js", ROUNDED);
  const sha = commitAll(lane, "round refunds in the lane", 30);
  new ClaudeChat(CLAUDE_ID, lane)
    .user(10, "round the refunds here")
    .tool(15, "Edit", { file_path: join(lane, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .write(repo.claudeHome);
  const report = repo.json<CaptureReport>(["capture"]);
  assert.deepEqual(report.stored.map((entry) => [entry.id, entry.commits]), [[CLAUDE, 1]]);
  assert.equal(repo.json<StoredSession>(["show", CLAUDE]).commits[0]?.sha, sha);
});
