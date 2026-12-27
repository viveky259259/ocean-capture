import assert from "node:assert/strict";
import test from "node:test";

import { CaptureError, EXIT_HUB, EXIT_NOT_SENT, EXIT_NOTHING_FOUND, EXIT_OK, EXIT_USAGE } from "../src/errors.ts";
import { AGENT_CHAT_WRITE_SCOPE, formatPreview, PREVIEW_LINES, PREVIEW_TURNS, share, unshare, type ShareDeps, type ShareInput, type ShareTurn, type UnshareInput } from "../src/share.ts";
import type { StoredEvent, StoredSession } from "../src/store.ts";
import { createTestRepo } from "./helpers/repo.ts";
import { startFakeHub, type FakeHub } from "./helpers/share.ts";

const HEAD = "a".repeat(40);

const EVENTS: Omit<StoredEvent, "n">[] = [
  { at: "2026-12-07T10:00:00.000Z", kind: "user", text: "Cap every refund at the captured amount." },
  { at: "2026-12-07T10:01:00.000Z", kind: "thinking", text: "private thinking, never sent" },
  { at: "2026-12-07T10:02:00.000Z", kind: "assistant", text: "I will cap refunds at the captured amount." },
  { at: null, kind: "user", text: "Also refuse a refund on a cancelled payment." },
];

function storedSession(events = EVENTS): StoredSession {
  return {
    format: 1,
    id: "claude-5e6f7a8b9c",
    agent: "claude-code",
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

interface Harness {
  deps: ShareDeps;
  out: string[];
  err: string[];
  asked: string[];
  /** What stderr held at the moment the question was asked. */
  errWhenAsked: string[];
}

function harness(hub: FakeHub | null, answer: boolean | null = null): Harness {
  const h: Harness = { out: [], err: [], asked: [], errWhenAsked: [], deps: undefined as unknown as ShareDeps };
  let clock = 0;
  h.deps = {
    gh: (args) => (args[0] === "api" ? "44\n" : `${HEAD}\n`),
    fetch: globalThis.fetch,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    confirm: async (question) => {
      h.asked.push(question);
      h.errWhenAsked.push(h.err.join(""));
      if (answer === null) throw new Error("asked for confirmation unexpectedly");
      return answer;
    },
    stdout: (text) => h.out.push(text),
    stderr: (text) => h.err.push(text),
    env: hub === null ? {} : { ...hub.env },
    home: null,
  };
  return h;
}

function input(overrides: Partial<ShareInput> = {}): ShareInput {
  return { session: storedSession(), repository: "ocean/test", pr: 7, dryRun: false, json: false, yes: false, hub: undefined, ...overrides };
}

// ---- What will be sent is shown before the question --------------------------------------------------------------

test("before asking, share shows every turn it will send, with speaker and time, then the counts, then the question", async (t) => {
  const hub = await startFakeHub(t);
  const h = harness(hub, false);
  await assert.rejects(share(input(), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT);
  const shown = h.errWhenAsked[0] ?? "";
  assert.match(shown, /\[1\] request \(you\) · 2026-12-07T10:00:00\.000Z\n {4}Cap every refund at the captured amount\./);
  assert.match(shown, /\[2\] reply \(claude-code\) · 2026-12-07T10:02:00\.000Z\n {4}I will cap refunds at the captured amount\./);
  assert.match(shown, /\[3\] request \(you\) · no time\n {4}Also refuse a refund on a cancelled payment\./);
  assert.ok(!shown.includes("private thinking"), "only what is sent is shown");
  const question = h.asked[0] ?? "";
  assert.match(question, /3 turns/);
  assert.match(question, /Send it\? \[y\/N\] $/, "the counts come after the turns, the question last");
});

test("the preview shows the redacted text, not the stored text", async (t) => {
  const hub = await startFakeHub(t);
  const h = harness(hub, false);
  const session = storedSession([{ at: null, kind: "user", text: "the staging db password=hunter2 for now" }]);
  await assert.rejects(share(input({ session }), h.deps));
  const shown = h.errWhenAsked[0] ?? "";
  assert.ok(!shown.includes("hunter2"), shown);
  assert.match(shown, /password=\[redacted: [a-z ]+\] for now/);
});

test("--yes skips the question but still prints the preview, so the person sees what went", async (t) => {
  const hub = await startFakeHub(t, { pending: 0 });
  const h = harness(hub);
  assert.equal(await share(input({ yes: true, json: true }), h.deps), EXIT_OK);
  assert.deepEqual(h.asked, []);
  assert.match(h.err.join(""), /\[1\] request \(you\) · 2026-12-07T10:00:00\.000Z/);
  assert.deepEqual(JSON.parse(h.out.join("")), { chat_id: "chat_fake_0001", uploaded_at: "2026-12-09T10:00:00.000Z" }, "stdout stays the hub's answer only");
});

test("the preview stays readable: lines, line length and turns are capped, and it says how much it left out", () => {
  const long: ShareTurn = { role: "assistant", at: null, text: Array.from({ length: PREVIEW_LINES + 22 }, (_, i) => `line ${i + 1}`).join("\n") };
  const wide: ShareTurn = { role: "user", at: null, text: "x".repeat(1000) };
  const text = formatPreview([wide, long], "codex");
  assert.ok(text.includes(`line ${PREVIEW_LINES}\n`), text);
  assert.ok(!text.includes(`line ${PREVIEW_LINES + 1}\n`), text);
  assert.match(text, /\[\.\.\. 22 more lines not shown\]/);
  assert.ok(!text.includes("x".repeat(500)), "a very long line is shortened");
  assert.match(text, /x\.\.\. \[\+\d+ characters\]/);

  const many = Array.from({ length: PREVIEW_TURNS + 5 }, (_, i): ShareTurn => ({ role: "user", at: null, text: `turn ${i + 1}` }));
  const capped = formatPreview(many, "codex");
  assert.ok(capped.includes(`turn ${PREVIEW_TURNS}\n`));
  assert.ok(!capped.includes(`turn ${PREVIEW_TURNS + 1}\n`));
  assert.match(capped, /\[\.\.\. 5 more turns not shown; `capture share <id> --pr <n> --dry-run` prints them all\]/);
});

// ---- Deleting an uploaded chat ------------------------------------------------------------------------------------

function deleteInput(overrides: Partial<UnshareInput> = {}): UnshareInput {
  return { chatId: "chat_fake_0001", yes: false, json: false, hub: undefined, ...overrides };
}

test("share --delete asks, signs in with the write scope, and sends DELETE for the chat", async (t) => {
  const hub = await startFakeHub(t, { pending: 0 });
  const h = harness(hub, true);
  assert.equal(await unshare(deleteInput(), h.deps), EXIT_OK);
  assert.equal(h.asked.length, 1);
  assert.match(h.asked[0] ?? "", /Delete chat chat_fake_0001 from http:\/\/127\.0\.0\.1:\d+\? \[y\/N\] $/);
  assert.deepEqual(
    hub.requests.map((request) => `${request.method} ${request.path}`),
    ["POST /oauth/device", "POST /oauth/token", "DELETE /v1/agent-chats/chat_fake_0001"],
  );
  assert.equal(new URLSearchParams(hub.requests[0]?.body ?? "").get("scope"), AGENT_CHAT_WRITE_SCOPE);
  assert.equal(hub.requests[2]?.headers.authorization, `Bearer ${hub.token}`);
  assert.match(h.out.join(""), /Deleted chat chat_fake_0001/);
  assert.ok(!h.out.join("").includes(hub.token) && !h.err.join("").includes(hub.token));
});

test("share --delete asks for the hub's audience too, when CAPTURE_AUTH_RESOURCE is set", async (t) => {
  const audience = "https://hub-api.example.test";
  const hub = await startFakeHub(t, { audience });
  const h = harness(hub, true);
  h.deps.env["CAPTURE_AUTH_RESOURCE"] = audience;
  assert.equal(await unshare(deleteInput(), h.deps), EXIT_OK);
});

test("share --delete: a 'no' deletes nothing and does not sign in; --yes does not ask; --json prints the result", async (t) => {
  const declinedHub = await startFakeHub(t);
  const declined = harness(declinedHub, false);
  await assert.rejects(unshare(deleteInput(), declined.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT && /Not deleted/.test(error.message));
  assert.equal(declinedHub.requests.length, 0);

  const hub = await startFakeHub(t, { pending: 0 });
  const h = harness(hub);
  assert.equal(await unshare(deleteInput({ yes: true, json: true }), h.deps), EXIT_OK);
  assert.deepEqual(h.asked, []);
  assert.deepEqual(JSON.parse(h.out.join("")), { chat_id: "chat_fake_0001", deleted: true });
});

test("share --delete maps 404, 403 and 5xx, and refuses a malformed id before any request", async (t) => {
  const missing = await startFakeHub(t, { pending: 0 });
  await assert.rejects(
    unshare(deleteInput({ chatId: "chat_someone_else", yes: true }), harness(missing).deps),
    (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOTHING_FOUND && /no chat chat_someone_else that you uploaded/.test(error.message),
  );
  const forbidden = await startFakeHub(t, { pending: 0, deleteStatus: 403 });
  await assert.rejects(
    unshare(deleteInput({ yes: true }), harness(forbidden).deps),
    (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /lacks the agent-chat write permission/.test(error.message),
  );
  const failing = await startFakeHub(t, { pending: 0, deleteStatus: 502 });
  await assert.rejects(unshare(deleteInput({ yes: true }), harness(failing).deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /502/.test(error.message));

  const untouched = await startFakeHub(t);
  for (const chatId of ["../v1/other", "has space", "", "a".repeat(129)]) {
    await assert.rejects(unshare(deleteInput({ chatId, yes: true }), harness(untouched).deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE, chatId);
  }
  assert.equal(untouched.requests.length, 0);
});

test("capture share --delete end to end, and its usage errors", async (t) => {
  const repo = createTestRepo(t);
  const hub = await startFakeHub(t, { pending: 0 });
  const deleted = await repo.runAsync(["share", "--delete", "chat_fake_0001", "--yes"], { env: hub.env });
  assert.equal(deleted.status, EXIT_OK, deleted.stderr);
  assert.match(deleted.stdout, /Deleted chat chat_fake_0001/);
  assert.equal(hub.requests.at(-1)?.method, "DELETE");

  const declined = await repo.runAsync(["share", "--delete", "chat_fake_0001"], { env: hub.env, input: "n\n" });
  assert.equal(declined.status, EXIT_NOT_SENT, declined.stderr);
  assert.match(declined.stderr, /Delete chat chat_fake_0001 from .*\? \[y\/N\]/);

  const both = repo.run(["share", "claude-5e6f7a8b9c", "--delete", "chat_fake_0001"], repo.root, { env: hub.env });
  assert.equal(both.status, EXIT_USAGE);
  assert.match(both.stderr, /--delete takes a hub chat id instead of a stored chat/);
});

test("messages added since the last capture are counted in the question, and with --yes on stderr", async (t) => {
  const hub = await startFakeHub(t, { pending: 0 });
  const asked = harness(hub, false);
  await assert.rejects(share(input({ added: 2 }), asked.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT);
  assert.match(asked.asked[0] ?? "", /\n {2}new {10}2 messages added since the last capture\n/);
  const unasked = harness(hub, null);
  assert.equal(await share(input({ added: 1, yes: true }), unasked.deps), EXIT_OK);
  assert.match(unasked.err.join(""), /1 message added since the last capture/);
  const same = harness(hub, null);
  assert.equal(await share(input({ added: 0, yes: true }), same.deps), EXIT_OK);
  assert.doesNotMatch(same.err.join(""), /since the last capture/);
});
