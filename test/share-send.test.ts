import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import test from "node:test";

import { CaptureError, EXIT_HUB, EXIT_NOT_SENT, EXIT_OK, EXIT_USAGE } from "../src/errors.ts";
import type { Redactor } from "../src/redact.ts";
import { AGENT_CHAT_WRITE_SCOPE, share, signIn, type ShareBody, type ShareDeps, type ShareInput } from "../src/share.ts";
import type { StoredEvent, StoredSession } from "../src/store.ts";
import { createTestRepo } from "./helpers/repo.ts";
import { fakeGh, startFakeHub, writeStoredSession, type FakeHub } from "./helpers/share.ts";

/** Copied from ocean-assurance commit e4f30448, `fintech-review/test/fixtures/agent-chat-v2.golden.json`. */
const GOLDEN = JSON.parse(readFileSync(new URL("./fixtures/agent-chat-v2.golden.json", import.meta.url), "utf8")) as { request: ShareBody };
const PR = GOLDEN.request.pull_request;

const EVENTS: Omit<StoredEvent, "n">[] = [
  { at: "2026-12-07T10:00:00.000Z", kind: "user", text: "Cap every refund at the captured amount. The staging key is API_KEY=[redacted]." },
  { at: "2026-12-07T10:02:00.000Z", kind: "assistant", text: "I will cap refunds at the captured amount and add a test for a refund above it." },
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
  ghCalls: string[];
  sleeps: number[];
}

/** Deps that reach only the fake hub: real fetch to 127.0.0.1, no real waiting, gh answered in memory. */
function harness(hub: FakeHub | null, answer: boolean | null = null, overrides: Partial<ShareDeps> = {}): Harness {
  const h: Harness = { out: [], err: [], asked: [], ghCalls: [], sleeps: [], deps: undefined as unknown as ShareDeps };
  let clock = 0;
  h.deps = {
    gh: (args) => {
      h.ghCalls.push(args.join(" "));
      return args[0] === "api" ? `${PR.repository_id}\n` : `${PR.head_sha}\n`;
    },
    fetch: globalThis.fetch,
    sleep: async (ms) => {
      h.sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    confirm: async (question) => {
      h.asked.push(question);
      if (answer === null) throw new Error("asked for confirmation unexpectedly");
      return answer;
    },
    stdout: (text) => h.out.push(text),
    stderr: (text) => h.err.push(text),
    env: hub === null ? {} : { ...hub.env },
    home: null,
    ...overrides,
  };
  return h;
}

function input(overrides: Partial<ShareInput> = {}): ShareInput {
  return { session: storedSession(), repository: "ocean/test", pr: 7, dryRun: false, json: false, yes: false, hub: undefined, ...overrides };
}

test("--yes signs in with the device flow, posts the body with the token, and prints the chat id", async (t) => {
  const hub = await startFakeHub(t, { pending: 2 });
  const h = harness(hub);
  const status = await share(input({ yes: true }), h.deps);
  assert.equal(status, EXIT_OK, h.err.join(""));
  assert.deepEqual(h.asked, [], "--yes does not ask");
  assert.deepEqual(
    hub.requests.map((request) => `${request.method} ${request.path}`),
    ["POST /oauth/device", "POST /oauth/token", "POST /oauth/token", "POST /oauth/token", "POST /v1/agent-chats"],
    "two authorization_pending answers, then a token, then one upload",
  );
  const upload = hub.requests.at(-1);
  assert.equal(upload?.headers.authorization, `Bearer ${hub.token}`);
  assert.equal(upload?.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(upload?.body ?? ""), GOLDEN.request, "what is posted is the dry-run body");
  assert.match(h.out.join(""), /chat_fake_0001/);
  assert.match(h.err.join(""), /WDJB-MJHT/, "the person is shown the code to enter");
  assert.match(h.err.join(""), /https:\/\/auth\.example\.test\/activate/);
  assert.ok(!h.out.join("").includes(hub.token) && !h.err.join("").includes(hub.token), "the token is never printed");
  assert.deepEqual(h.sleeps, [0, 0, 0], "waits the interval the server gave before each poll");
});

test("without --yes it shows the summary and asks; yes sends, no sends nothing at all", async (t) => {
  const declinedHub = await startFakeHub(t);
  const declined = harness(declinedHub, false);
  await assert.rejects(share(input(), declined.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT && /Not sent/.test(error.message));
  assert.equal(declined.asked.length, 1);
  assert.match(declined.asked[0] ?? "", /ocean\/test#7/);
  assert.match(declined.asked[0] ?? "", /3 turns/);
  assert.match(declined.asked[0] ?? "", /redactions\s+1/);
  assert.ok((declined.asked[0] ?? "").includes(declinedHub.origin));
  assert.match(declined.asked[0] ?? "", /never posted on the pull request/);
  assert.deepEqual(declinedHub.requests, [], "a declined share does not even sign in");

  const acceptedHub = await startFakeHub(t);
  const accepted = harness(acceptedHub, true);
  assert.equal(await share(input(), accepted.deps), EXIT_OK);
  assert.equal(accepted.asked.length, 1);
  assert.equal(acceptedHub.requests.at(-1)?.path, "/v1/agent-chats");
});

test("--json after a send prints only the hub's answer", async (t) => {
  const hub = await startFakeHub(t, { pending: 0 });
  const h = harness(hub);
  assert.equal(await share(input({ yes: true, json: true }), h.deps), EXIT_OK);
  assert.deepEqual(JSON.parse(h.out.join("")), { chat_id: "chat_fake_0001", uploaded_at: "2026-12-09T10:00:00.000Z" });
});

test("the hub's refusals map to clear messages and exit codes", async (t) => {
  const cases: [number, unknown, number, RegExp][] = [
    [401, { error: "unauthorized" }, EXIT_HUB, /did not accept your sign-in/],
    [403, { error: "insufficient_scope" }, EXIT_HUB, /lacks the agent-chat write permission/],
    [413, { error: "too large" }, EXIT_NOT_SENT, /too large/],
    [400, { error: "turn 2 has a speaker" }, EXIT_NOT_SENT, /refused the chat: turn 2 has a speaker/],
    [500, { error: "boom" }, EXIT_HUB, /hub failed \(500\)/],
    [503, "not json", EXIT_HUB, /hub failed \(503\)/],
  ];
  for (const [status, body, exitCode, message] of cases) {
    const hub = await startFakeHub(t, { pending: 0, uploadStatus: status, uploadBody: body });
    const h = harness(hub);
    await assert.rejects(
      share(input({ yes: true }), h.deps),
      (error: unknown) => error instanceof CaptureError && error.exitCode === exitCode && message.test(error.message) && !`${error.message}${error.hint}`.includes(hub.token),
      String(status),
    );
  }
});

test("the sign-in asks for the agent-chat write scope, named once for every client", async (t) => {
  assert.equal(AGENT_CHAT_WRITE_SCOPE, "ocean:agent-chat:write");
  const hub = await startFakeHub(t, { pending: 0 });
  assert.equal(await share(input({ yes: true }), harness(hub).deps), EXIT_OK);
  const device = hub.requests.find((request) => request.path === "/oauth/device");
  assert.equal(new URLSearchParams(device?.body ?? "").get("scope"), AGENT_CHAT_WRITE_SCOPE);
});

test("CAPTURE_AUTH_RESOURCE is asked for, exactly as given, when the sign-in starts and at every poll", async (t) => {
  // The hub compares `aud` as text, so an origin must not gain the trailing slash URL parsing would add.
  for (const audience of ["https://hub-api.example.test", "https://hub-api.example.test/v1?tenant=a"]) {
    const hub = await startFakeHub(t, { pending: 1, audience });
    const h = harness(hub, null, { env: { ...hub.env, CAPTURE_AUTH_RESOURCE: ` ${audience} ` } });
    assert.equal(await share(input({ yes: true }), h.deps), EXIT_OK);
    assert.deepEqual(
      hub.requests.filter((request) => request.path.startsWith("/oauth/")).map((request) => [request.path, new URLSearchParams(request.body).getAll("resource")]),
      [
        ["/oauth/device", [audience]],
        ["/oauth/token", [audience]],
        ["/oauth/token", [audience]],
      ],
    );
  }
});

test("without CAPTURE_AUTH_RESOURCE, or with a blank one, the sign-in sends exactly what it did before the setting existed", async (t) => {
  for (const resource of [undefined, "", "  "]) {
    const hub = await startFakeHub(t, { pending: 0 });
    const h = harness(hub, null, { env: { ...hub.env, CAPTURE_AUTH_RESOURCE: resource } });
    assert.equal(await share(input({ yes: true }), h.deps), EXIT_OK);
    assert.deepEqual(
      hub.requests.slice(0, 2).map((request) => request.body),
      ["client_id=client_fake&scope=ocean%3Aagent-chat%3Awrite", "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=device-code-1&client_id=client_fake"],
    );
  }
});

test("CAPTURE_AUTH_RESOURCE must be an https URL without a user name, password or fragment, checked before anything is sent", async (t) => {
  const hub = await startFakeHub(t);
  for (const resource of ["hub-api", "http://hub-api.example.test", "http://localhost:8787", "https://user:pw@hub-api.example.test", "https://hub-api.example.test/#v1", "https://hub-api.example.test/#"]) {
    const h = harness(hub, null, { env: { ...hub.env, CAPTURE_AUTH_RESOURCE: resource } });
    await assert.rejects(
      share(input({ yes: true }), h.deps),
      (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE && /CAPTURE_AUTH_RESOURCE/.test(error.message) && /or unset it/.test(error.hint) && !`${error.message}${error.hint}`.includes("user:pw"),
      resource,
    );
    assert.deepEqual(h.ghCalls, []);
  }
  assert.deepEqual(hub.requests, []);
});

test("a sign-in service that refuses the audience points at CAPTURE_AUTH_RESOURCE, and only when it is set", async (t) => {
  for (const refusedAt of ["/oauth/device", "/oauth/token"]) {
    for (const resource of ["https://hub-api.example.test", undefined]) {
      const hub = await startFakeHub(t, { pending: 0 });
      const h = harness(hub, null, {
        env: { ...hub.env, CAPTURE_AUTH_RESOURCE: resource },
        fetch: async (url, init) => (String(url).endsWith(refusedAt) ? Response.json({ error: "invalid_target" }, { status: 400 }) : globalThis.fetch(url, init)),
      });
      await assert.rejects(
        share(input({ yes: true }), h.deps),
        (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /invalid_target/.test(error.message) && error.hint.includes("CAPTURE_AUTH_RESOURCE") === (resource !== undefined),
        refusedAt,
      );
    }
  }
});

test("a 403 says the sign-in lacks the write permission, and what to ask an admin for", async (t) => {
  const hub = await startFakeHub(t, { pending: 0, uploadStatus: 403, uploadBody: { error: "insufficient_scope" } });
  await assert.rejects(
    share(input({ yes: true }), harness(hub).deps),
    (error: unknown) =>
      error instanceof CaptureError && error.exitCode === EXIT_HUB && /lacks the agent-chat write permission/.test(error.message) && /ask your Ocean admin/i.test(error.hint) && error.hint.includes("ocean:agent-chat:write"),
  );
});

test("a 201 without a valid chat id is a hub failure, not a success", async (t) => {
  const hub = await startFakeHub(t, { pending: 0, uploadStatus: 201, uploadBody: { chat_id: "bad id\nsecond line" } });
  await assert.rejects(share(input({ yes: true }), harness(hub).deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB);
});

test("a declined or expired sign-in stops before the upload", async (t) => {
  for (const tokenError of ["access_denied", "expired_token"]) {
    const hub = await startFakeHub(t, { tokenError });
    await assert.rejects(share(input({ yes: true }), harness(hub).deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /sign-in/i.test(error.message));
    assert.ok(!hub.requests.some((request) => request.path === "/v1/agent-chats"), tokenError);
  }
});

test("slow_down widens the polling interval by five seconds, and the code's lifetime bounds the wait", async () => {
  const answers = [{ error: "slow_down" }, { error: "authorization_pending" }, { access_token: "tok" }];
  const seen: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith("/device")) return Response.json({ device_code: "d", user_code: "U", verification_uri: "https://a.test/v", expires_in: 60, interval: 1 });
    const next = answers.shift() ?? { error: "authorization_pending" };
    return Response.json(next, { status: "access_token" in next ? 200 : 400 });
  };
  const sleeps: number[] = [];
  let clock = 0;
  const deps = {
    fetch,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    stderr: () => undefined,
  };
  const config = { clientId: "c", deviceUrl: "https://a.test/device", tokenUrl: "https://a.test/token" };
  assert.equal(await signIn(config, deps), "tok");
  assert.deepEqual(sleeps, [1000, 6000, 6000]);

  answers.length = 0;
  clock = 0;
  await assert.rejects(signIn(config, deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /expired/.test(error.message));
  assert.ok(clock <= 61_000, `waited ${clock} ms for a 60 s code`);
});

test("a surviving secret stops a send before any sign-in or upload", async (t) => {
  const hub = await startFakeHub(t);
  const broken: Redactor = { clean: (text) => text, count: 0 };
  const h = harness(hub, null, { redactor: broken });
  await assert.rejects(
    share(input({ yes: true, session: storedSession([{ at: null, kind: "user", text: "the staging db password=hunter2 for now" }]) }), h.deps),
    (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_NOT_SENT,
  );
  assert.deepEqual(hub.requests, []);
  assert.ok(!h.out.join("").includes("hunter2") && !h.err.join("").includes("hunter2"));
});

test("sending needs a hub and sign-in settings, given before gh is asked anything", async () => {
  const h = harness(null);
  await assert.rejects(share(input({ yes: true }), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE && /--hub/.test(error.message));
  await assert.rejects(share(input({ yes: true, hub: "https://hub.example.test" }), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE && /CAPTURE_AUTH_CLIENT_ID/.test(error.message));
  assert.deepEqual(h.ghCalls, []);
});

test("the hub and sign-in endpoints must be https, or plain http on this machine only", async () => {
  for (const hub of ["http://hub.example.test", "https://hub.example.test/v1", "https://user:pw@hub.example.test", "ftp://hub.example.test", "not a url"]) {
    const h = harness(null, null, { env: { CAPTURE_AUTH_CLIENT_ID: "c", CAPTURE_AUTH_DEVICE_URL: "https://a.test/d", CAPTURE_AUTH_TOKEN_URL: "https://a.test/t" } });
    await assert.rejects(share(input({ yes: true, hub }), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE, hub);
  }
  const h = harness(null, null, { env: { CAPTURE_AUTH_CLIENT_ID: "c", CAPTURE_AUTH_DEVICE_URL: "http://auth.example.test/d", CAPTURE_AUTH_TOKEN_URL: "https://a.test/t" } });
  await assert.rejects(share(input({ yes: true, hub: "https://hub.example.test" }), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_USAGE && /CAPTURE_AUTH_DEVICE_URL/.test(error.message));
});

test("an unreachable hub is a hub failure with what to check", async (t) => {
  const hub = await startFakeHub(t, { pending: 0 });
  const h = harness(hub, null, {
    fetch: async (url, init) => {
      if (String(url).endsWith("/v1/agent-chats")) throw new TypeError("fetch failed");
      return globalThis.fetch(url, init);
    },
  });
  await assert.rejects(share(input({ yes: true }), h.deps), (error: unknown) => error instanceof CaptureError && error.exitCode === EXIT_HUB && /could not reach/.test(error.message));
});

test("the command end to end: capture share signs in, sends, and prints the chat id; a 'no' on stdin sends nothing", async (t) => {
  const repo = createTestRepo(t);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", EVENTS);
  const gh = fakeGh(dirname(repo.root), "ocean/test", PR.repository_id, 7, PR.head_sha);
  const hub = await startFakeHub(t, { pending: 1 });
  const env = { ...hub.env, PATH: `${gh.dir}${delimiter}${process.env["PATH"] ?? ""}` };
  const args = ["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test"];

  const declined = await repo.runAsync(args, { env, input: "n\n" });
  assert.equal(declined.status, EXIT_NOT_SENT, declined.stderr);
  assert.match(declined.stderr, /Send it\? \[y\/N\]/);
  assert.equal(hub.requests.length, 0);

  const sent = await repo.runAsync([...args, "--json"], { env, input: "y\n" });
  assert.equal(sent.status, EXIT_OK, sent.stderr);
  assert.deepEqual(JSON.parse(sent.stdout), { chat_id: "chat_fake_0001", uploaded_at: "2026-12-09T10:00:00.000Z" });
  assert.deepEqual(JSON.parse(hub.requests.at(-1)?.body ?? ""), GOLDEN.request);
  assert.ok(!sent.stdout.includes(hub.token) && !sent.stderr.includes(hub.token));

  const yes = await repo.runAsync([...args, "--yes", "--hub", hub.origin], { env: { ...env, CAPTURE_HUB: undefined } });
  assert.equal(yes.status, EXIT_OK, yes.stderr);
  assert.match(yes.stdout, /Shared as chat chat_fake_0001/);
});
