import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { StoredEvent, StoredSession } from "../../src/store.ts";

/** Writes one chat straight into a repository's store, as `capture` would have stored it. */
export function writeStoredSession(root: string, id: string, agent: string, events: Omit<StoredEvent, "n">[]): StoredSession {
  const session: StoredSession = {
    format: 1,
    id,
    agent,
    sessionId: `${id}-agent-session`,
    title: null,
    branch: "main",
    startedAt: events.find((event) => event.at !== null)?.at ?? null,
    endedAt: events.findLast((event) => event.at !== null)?.at ?? null,
    capturedAt: "2026-12-07T11:00:00.000Z",
    source: { path: "~/fixture.jsonl", size: 0, mtimeMs: 0 },
    options: { thinking: true, toolOutput: true },
    redactions: 0,
    evidence: [],
    events: events.map((event, i) => ({ ...event, n: i + 1 })),
    requests: [],
    commits: [],
  };
  mkdirSync(join(root, ".capture", "sessions"), { recursive: true });
  writeFileSync(join(root, ".capture", "sessions", `${id}.json`), `${JSON.stringify(session)}\n`);
  return session;
}

export interface FakeGh {
  /** A folder holding only a `gh` script; put it first on PATH. */
  readonly dir: string;
  /** Every argument list gh was run with, one string per call. */
  calls(): string[];
}

/**
 * A `gh` that knows one repository and one pull request and logs every call. Anything else fails, as
 * gh does for a pull request that does not exist.
 */
export function fakeGh(base: string, repository: string, repositoryId: string, number: number, headSha: string): FakeGh {
  const dir = join(base, "fake-gh-bin");
  const log = join(base, "fake-gh.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(log, "");
  const script = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    'case "$*" in',
    `  "api repos/${repository} --jq .id") echo ${repositoryId} ;;`,
    `  "pr view ${number} --repo ${repository} --json headRefOid --jq .headRefOid") echo ${headSha} ;;`,
    '  *) echo "GraphQL: Could not resolve to a PullRequest" >&2; exit 1 ;;',
    "esac",
    "",
  ].join("\n");
  writeFileSync(join(dir, "gh"), script);
  chmodSync(join(dir, "gh"), 0o755);
  return {
    dir,
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0),
  };
}

export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export interface FakeHubOptions {
  /** How many times the token endpoint answers `authorization_pending` before it issues a token. */
  pending?: number;
  /** Token endpoint error instead of a token (e.g. `access_denied`). */
  tokenError?: string;
  /** Status the upload endpoint answers with, and its JSON body. */
  uploadStatus?: number;
  uploadBody?: unknown;
  /** Status `DELETE /v1/agent-chats/{id}` answers with; by default 204 for chat_fake_0001 (the uploader's) and 404 otherwise. */
  deleteStatus?: number;
  /**
   * The hub's API audience. When set, the hub answers 401 unless the device request and every token request asked
   * for exactly this `resource` (RFC 8707). A stand-in for the `aud` check: no real token was measured here.
   */
  audience?: string;
}

export interface FakeHub {
  readonly origin: string;
  readonly token: string;
  readonly requests: SeenRequest[];
  /** The environment `capture share` reads its sign-in settings from, pointed at this server. */
  readonly env: Record<string, string>;
}

/**
 * One local server standing in for the WorkOS device-authorization endpoints and for the hub. Listens on
 * 127.0.0.1 only, on a free port, and is closed when the test ends. Nothing here reaches a real service.
 */
export async function startFakeHub(t: TestContext, options: FakeHubOptions = {}): Promise<FakeHub> {
  const token = "fake-access-token-0f9e8d7c6b5a4f3e2d1c";
  const requests: SeenRequest[] = [];
  let pending = options.pending ?? 1;
  const authorized = (request: IncomingMessage): boolean =>
    request.headers.authorization === `Bearer ${token}` &&
    (options.audience === undefined || requests.filter(({ path }) => path.startsWith("/oauth/")).every(({ body }) => new URLSearchParams(body).get("resource") === options.audience));
  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      requests.push({ method: request.method ?? "", path, headers: request.headers, body });
      const reply = (status: number, value: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const form = new URLSearchParams(body);
      if (path === "/oauth/device" && request.method === "POST") {
        if (form.get("client_id") !== "client_fake") return reply(400, { error: "invalid_client" });
        // PR C (ocean-platform #473): the hub accepts only tokens carrying this scope, so the client must ask for it.
        if (form.get("scope") !== "ocean:agent-chat:write") return reply(400, { error: "invalid_scope" });
        return reply(200, {
          device_code: "device-code-1",
          user_code: "WDJB-MJHT",
          verification_uri: "https://auth.example.test/activate",
          verification_uri_complete: "https://auth.example.test/activate?user_code=WDJB-MJHT",
          expires_in: 300,
          interval: 0,
        });
      }
      if (path === "/oauth/token" && request.method === "POST") {
        if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:device_code" || form.get("device_code") !== "device-code-1" || form.get("client_id") !== "client_fake") {
          return reply(400, { error: "invalid_grant" });
        }
        if (options.tokenError !== undefined) return reply(400, { error: options.tokenError });
        if (pending > 0) {
          pending -= 1;
          return reply(400, { error: "authorization_pending" });
        }
        return reply(200, { access_token: token, token_type: "Bearer", expires_in: 300 });
      }
      if (path === "/v1/agent-chats" && request.method === "POST") {
        if (!authorized(request)) return reply(401, { error: "unauthorized" });
        return reply(options.uploadStatus ?? 201, options.uploadBody ?? { chat_id: "chat_fake_0001", uploaded_at: "2026-12-09T10:00:00.000Z" });
      }
      const deleted = /^\/v1\/agent-chats\/([^/?#]+)$/.exec(path);
      if (deleted !== null && request.method === "DELETE") {
        if (!authorized(request)) return reply(401, { error: "unauthorized" });
        const status = options.deleteStatus ?? (deleted[1] === "chat_fake_0001" ? 204 : 404);
        if (status === 204) {
          response.writeHead(204);
          return response.end();
        }
        return reply(status, { error: status === 404 ? "not found" : "refused" });
      }
      return reply(404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    token,
    requests,
    env: {
      CAPTURE_HUB: origin,
      CAPTURE_AUTH_CLIENT_ID: "client_fake",
      CAPTURE_AUTH_DEVICE_URL: `${origin}/oauth/device`,
      CAPTURE_AUTH_TOKEN_URL: `${origin}/oauth/token`,
    },
  };
}
