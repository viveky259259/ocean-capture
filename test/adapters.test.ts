import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { claudeCode } from "../src/adapters/claude-code.ts";
import { codex } from "../src/adapters/codex.ts";
import type { DiscoverOptions } from "../src/adapters/types.ts";
import { ClaudeChat, CodexChat } from "./helpers/transcripts.ts";

function fixtureHome(t: TestContext): { home: string; options: DiscoverOptions; warnings: string[] } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "capture-adapter-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const warnings: string[] = [];
  const env = { CAPTURE_CLAUDE_HOME: join(home, ".claude"), CAPTURE_CODEX_HOME: join(home, ".codex") };
  return { home, warnings, options: { home, env, sinceMs: null, warn: (message) => void warnings.push(message) } };
}

test("claude-code: reads requests, thinking, tool calls and results, and skips what the harness injected", (t) => {
  const { home, options } = fixtureHome(t);
  const cwd = join(home, "project");
  const chat = new ClaudeChat("11111111-2222-3333-4444-5e6f7a8b9c0d", cwd)
    .user(0, "<system-reminder>injected by the harness</system-reminder>")
    .user(1, "refunds should round to the nearest paise")
    .think(2, "The floor call truncates.")
    .tool(3, "Read", { file_path: join(cwd, "src/money.js") }, "export function refund...")
    .tool(5, "Edit", { file_path: join(cwd, "src/money.js"), old_string: "Math.floor(amount)", new_string: "Math.round(amount)" }, "The file has been updated.")
    .tool(7, "Bash", { command: "npm test" }, "1 failing", true)
    .say(9, "Done: refunds now round.")
    .user(10, "meta text", { isMeta: true })
    .user(11, "sidechain text", { isSidechain: true })
    .title("Refund rounding");
  chat.write(join(home, ".claude"), true);

  const refs = claudeCode.discover(options);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]?.cwd, cwd, "the folder is known from the start of the file, without reading all of it");
  const raw = claudeCode.read(refs[0]!, options);
  assert.ok(raw);
  assert.equal(raw.sessionId, "11111111-2222-3333-4444-5e6f7a8b9c0d");
  assert.equal(raw.title, "Refund rounding");
  assert.equal(raw.cwd, cwd);
  assert.equal(raw.branch, "main");
  assert.deepEqual(
    raw.events.map((event) => event.kind),
    ["system", "user", "thinking", "tool", "result", "tool", "result", "tool", "result", "assistant", "system"],
  );
  const edit = raw.events[5]!;
  assert.equal(edit.tool, "Edit");
  assert.deepEqual(edit.files, [{ path: join(cwd, "src/money.js"), how: "edit" }]);
  assert.match(edit.text, /- .*Math\.floor\(amount\)\n\+ .*Math\.round\(amount\)/);
  assert.deepEqual(raw.events[3]!.files, [{ path: join(cwd, "src/money.js"), how: "read" }]);
  assert.equal(raw.events[7]!.text, "npm test");
  assert.equal(raw.events[8]!.failed, true);
  assert.equal(raw.events[8]!.callId, raw.events[7]!.callId);
});

test("claude-code: honours the since cut-off and finds nothing in an empty home", (t) => {
  const { home, options } = fixtureHome(t);
  assert.deepEqual(claudeCode.discover(options), []);
  new ClaudeChat("aaaaaaaa-0000-0000-0000-000000000001", join(home, "p")).user(0, "hello").write(join(home, ".claude"));
  assert.equal(claudeCode.discover({ ...options, sinceMs: Date.now() + 60_000 }).length, 0);
  assert.equal(claudeCode.discover({ ...options, sinceMs: Date.now() - 60_000 }).length, 1);
});

test("codex: reads plain, compressed and archived sessions with shell calls and patches", (t) => {
  const { home, options } = fixtureHome(t);
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const build = (id: string): CodexChat =>
    new CodexChat(id, cwd)
      .user(1, "add a retry to the charge call")
      .patch(3, "src/charge.js", "  return amount;", "  return retry(amount);")
      .shell(5, "git commit -am 'retry charge'", "[main 0a1b2c3] retry charge\n 1 file changed")
      .shell(7, "npm test", "boom", 1)
      .say(9, "Added the retry.");
  build("01a15385-ffff-7021-858f-76328e724e4b").write(join(home, ".codex"));
  build("01a15385-ffff-7021-858f-aaaaaaaaaaaa").write(join(home, ".codex"), { compressed: true });
  build("01a15385-ffff-7021-858f-bbbbbbbbbbbb").write(join(home, ".codex"), { archived: true });

  const refs = codex.discover(options);
  assert.equal(refs.length, 3);
  for (const ref of refs) {
    const raw = codex.read(ref, options);
    assert.ok(raw, ref.path);
    assert.equal(raw.cwd, cwd);
    assert.equal(raw.branch, "main");
    assert.deepEqual(
      raw.events.map((event) => event.kind),
      ["system", "user", "tool", "result", "tool", "result", "tool", "result", "assistant"],
      "the developer message is dropped and the environment block is not a request",
    );
    assert.equal(raw.events[1]!.text, "add a retry to the charge call");
    assert.equal(raw.events[2]!.tool, "apply_patch");
    assert.deepEqual(raw.events[2]!.files, [{ path: "src/charge.js", how: "edit" }]);
    assert.equal(raw.events[4]!.text, "git commit -am 'retry charge'");
    assert.match(raw.events[5]!.text, /^\[main 0a1b2c3\]/);
    assert.equal(raw.events[7]!.failed, true);
  }
  assert.ok(refs.some((ref) => ref.path.endsWith(".zst")));
});
