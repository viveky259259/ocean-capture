/**
 * `capture share`: one stored chat, as the upload body of ADR-0021 (ocean-platform), `ocean.agent-chat.v2`, sent to
 * an Ocean hub as the signed-in person. The only Capture code that uses the network; every other command is offline.
 *
 * The body is built here and nowhere else: Ocean Terminal gets it from `capture share --dry-run --json` and posts it
 * with its own token. What is uploaded is private to Ocean review and never posted on the pull request.
 */
import { execFileSync } from "node:child_process";

import { CaptureError, EXIT_GIT, EXIT_HUB, EXIT_NOT_SENT, EXIT_OK, EXIT_USAGE } from "./errors.ts";
import { createShareRedactor, SHARE_REDACTION, type Redactor } from "./redact.ts";
import type { StoredSession } from "./store.ts";

export const SHARE_SCHEMA = "ocean.agent-chat.v2";
/**
 * The scope a hub requires on the user token for `POST` and `DELETE /v1/agent-chats` (ocean-platform #473); without
 * it the hub answers 403. Asked for in the device authorization request. Ocean Terminal uses the same name.
 */
export const AGENT_CHAT_WRITE_SCOPE = "ocean:agent-chat:write";
/** The hub refuses total turn text over 256 KiB (413); a client keeps the earliest turns that fit. */
export const MAX_TURN_BYTES = 256 * 1024;
const GH_TIMEOUT_MS = 60_000;
const HTTP_TIMEOUT_MS = 60_000;
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface PullRequestRef {
  repository: string;
  repository_id: string;
  number: number;
  head_sha: string;
}

export interface ShareTurn {
  role: "user" | "assistant";
  at: string | null;
  text: string;
}

/** Exactly the client body of the contract: no other field anywhere. */
export interface ShareBody {
  schema_version: typeof SHARE_SCHEMA;
  pull_request: PullRequestRef;
  origin: "capture_session";
  agent: string;
  session_id: string;
  redaction: string;
  redactions: number;
  turns: ShareTurn[];
}

export interface BuiltBody {
  body: ShareBody;
  /** Set when turns were left out to stay under 256 KiB. */
  trimmed: { kept: number; total: number; bytes: number } | null;
}

/** `Claude Code` to `claude-code`: one short token, as the hub requires of `agent`. */
export function agentToken(agent: string): string {
  const token = agent
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);
  return token.length === 0 ? "unknown" : token;
}

/** `owner/name` from a GitHub remote URL (https, ssh or scp-style), or null for any other host. */
export function githubRepository(url: string): string | null {
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|[^@/\s]+@github\.com:)([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/.exec(url.trim());
  return match?.[1] === undefined || match[2] === undefined ? null : `${match[1]}/${match[2]}`;
}

/** A lone UTF-16 surrogate is valid JSON but not text, and the hub refuses it; it becomes U+FFFD. */
function wellFormed(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** Every marker a redactor leaves, Capture's `[redacted: what]` and the bare `[redacted]` of other redactors. */
const MARKER = /\[redacted(?::[^\]\n]*)?\]/g;

/**
 * The upload body for one stored chat: its `user` and `assistant` events in order, redacted again with the share
 * redactor, trimmed to 256 KiB, and checked. Throws (exit 6) for a chat with no request, and for one where a
 * secret pattern still matches after redaction: the check runs a fresh redactor, never the one that cleaned.
 */
export function buildShareBody(session: StoredSession, pullRequest: PullRequestRef, options: { home: string | null; redactor?: Redactor }): BuiltBody {
  const redactor = options.redactor ?? createShareRedactor(options.home);
  const all: ShareTurn[] = session.events
    .filter((event) => event.kind === "user" || event.kind === "assistant")
    .map((event) => ({ role: event.kind as ShareTurn["role"], at: event.at, text: wellFormed(redactor.clean(event.text)) }));

  const turns: ShareTurn[] = [];
  let bytes = 0;
  for (const turn of all) {
    const size = Buffer.byteLength(turn.text);
    if (bytes + size > MAX_TURN_BYTES) break;
    bytes += size;
    turns.push(turn);
  }
  if (!turns.some((turn) => turn.role === "user" && turn.text.trim().length > 0)) {
    throw new CaptureError(
      EXIT_NOT_SENT,
      `${session.id} has no request from you${turns.length < all.length ? " within the first 256 KiB" : ""}, so there is nothing to share.`,
      "Only chats with at least one non-blank request can be shared. `capture show <id>` prints a chat's requests.",
    );
  }
  turns.forEach((turn, i) => {
    const check = createShareRedactor(options.home);
    check.clean(turn.text);
    if (check.count > 0) {
      throw new CaptureError(
        EXIT_NOT_SENT,
        `turn ${i + 1} of ${session.id} still holds something shaped like a secret after redaction, so it was not shared.`,
        "Nothing was sent. This is a bug in Capture's redaction; please report it, without the chat.",
      );
    }
  });
  const redactions = turns.reduce((count, turn) => count + (turn.text.match(MARKER)?.length ?? 0), 0);
  return {
    body: {
      schema_version: SHARE_SCHEMA,
      pull_request: pullRequest,
      origin: "capture_session",
      agent: agentToken(session.agent),
      session_id: session.id,
      redaction: SHARE_REDACTION,
      redactions,
      turns,
    },
    trimmed: turns.length < all.length ? { kept: turns.length, total: all.length, bytes } : null,
  };
}

/** Runs gh with an argument vector and returns its stdout. Injected so tests never reach GitHub. */
export type GhRunner = (args: readonly string[]) => string;

export const runGh: GhRunner = (args) => {
  try {
    return execFileSync("gh", args, { encoding: "utf8", timeout: GH_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error: unknown) {
    const failure = error as { code?: unknown; stderr?: unknown };
    if (failure.code === "ENOENT") {
      throw new CaptureError(EXIT_GIT, "gh, the GitHub CLI, was not found on your PATH.", "share asks gh for the pull request. Install it (https://cli.github.com), run `gh auth login`, and try again.");
    }
    const said = typeof failure.stderr === "string" ? (failure.stderr.split("\n").find((line) => line.trim().length > 0) ?? "") : "";
    throw new CaptureError(EXIT_GIT, `gh ${args.slice(0, 2).join(" ")} failed${said.length > 0 ? `: ${said.trim().slice(0, 200)}` : "."}`, "Check the repository and pull request number, and that `gh auth status` shows you signed in.");
  }
};

/** The pull request's numeric repository id and head commit, from gh. */
export function resolvePullRequest(repository: string, number: number, gh: GhRunner): PullRequestRef {
  const id = gh(["api", `repos/${repository}`, "--jq", ".id"]).trim();
  if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new CaptureError(EXIT_GIT, `gh gave no repository id for ${repository}.`, "Check the name with `gh repo view`.");
  const head = gh(["pr", "view", String(number), "--repo", repository, "--json", "headRefOid", "--jq", ".headRefOid"]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw new CaptureError(EXIT_GIT, `gh gave no head commit for ${repository}#${number}.`, "Check the pull request number with `gh pr view`.");
  return { repository, repository_id: id, number, head_sha: head };
}

export interface AuthConfig {
  clientId: string;
  /** RFC 8628 device authorization endpoint. */
  deviceUrl: string;
  tokenUrl: string;
}

export interface SignInDeps {
  fetch: typeof globalThis.fetch;
  sleep(ms: number): Promise<void>;
  now(): number;
  stderr(text: string): void;
}

function hubError(message: string, hint: string): CaptureError {
  return new CaptureError(EXIT_HUB, message, hint);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** One printable line, for anything a server said that is shown to the person. */
function oneLine(value: unknown, max = 200): string {
  return String(value)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, max);
}

async function post(deps: Pick<SignInDeps, "fetch">, url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    return await deps.fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch {
    throw hubError(`could not reach ${new URL(url).origin} (${what}).`, "Check your connection and the address, then try again.");
  }
}

/**
 * Signs in with the OAuth 2.0 device authorization grant (RFC 8628), as WorkOS offers it, and returns the access
 * token. The token stays in memory for this one share: it is never printed or written anywhere.
 */
export async function signIn(config: AuthConfig, deps: SignInDeps): Promise<string> {
  const form = (fields: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  });
  const started = await post(deps, config.deviceUrl, form({ client_id: config.clientId, scope: AGENT_CHAT_WRITE_SCOPE }), "sign-in");
  const device = await readJson(started);
  const { device_code: deviceCode, user_code: userCode, verification_uri: uri, verification_uri_complete: complete } = device;
  if (!started.ok || typeof deviceCode !== "string" || typeof userCode !== "string" || typeof uri !== "string") {
    throw hubError(`sign-in could not start (${started.status}${typeof device["error"] === "string" ? `: ${oneLine(device["error"])}` : ""}).`, "Check CAPTURE_AUTH_CLIENT_ID and CAPTURE_AUTH_DEVICE_URL.");
  }
  deps.stderr(`To sign in, open ${oneLine(uri, 500)} and enter the code ${oneLine(userCode, 32)}${typeof complete === "string" ? `\n(or open ${oneLine(complete, 500)})` : ""}\nWaiting for you to sign in...\n`);
  const lifetime = typeof device["expires_in"] === "number" && device["expires_in"] > 0 ? device["expires_in"] : 900;
  let interval = typeof device["interval"] === "number" && device["interval"] >= 0 ? device["interval"] : 5;
  const deadline = deps.now() + lifetime * 1000;
  for (;;) {
    if (deps.now() + interval * 1000 > deadline) throw hubError("the sign-in code expired before you signed in.", "Run `capture share` again and sign in within the time shown.");
    await deps.sleep(interval * 1000);
    const answer = await post(deps, config.tokenUrl, form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: config.clientId }), "sign-in");
    const value = await readJson(answer);
    if (answer.ok && typeof value["access_token"] === "string" && value["access_token"].length > 0) return value["access_token"];
    const error = typeof value["error"] === "string" ? value["error"] : `status ${answer.status}`;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw hubError("sign-in was declined.", "Nothing was sent. Run `capture share` again to retry.");
    if (error === "expired_token") throw hubError("the sign-in code expired before you signed in.", "Run `capture share` again and sign in within the time shown.");
    throw hubError(`sign-in failed (${oneLine(error)}).`, "Check CAPTURE_AUTH_CLIENT_ID and CAPTURE_AUTH_TOKEN_URL.");
  }
}

/** `POST {hub}/v1/agent-chats` with the person's token. Returns the hub's `{chat_id, uploaded_at}`. */
export async function postChat(hub: string, token: string, body: ShareBody, fetch: typeof globalThis.fetch): Promise<{ chat_id: string; uploaded_at: string }> {
  const response = await post(
    { fetch },
    `${hub}/v1/agent-chats`,
    { method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) },
    "upload",
  );
  const value = await readJson(response);
  const said = typeof value["error"] === "string" ? value["error"] : typeof value["message"] === "string" ? value["message"] : "";
  if (response.status === 201) {
    const chatId = value["chat_id"];
    if (typeof chatId !== "string" || !CHAT_ID.test(chatId)) throw hubError("the hub answered 201 without a chat id.", "The chat may have been stored; check with the hub's operator before sharing it again.");
    return { chat_id: chatId, uploaded_at: typeof value["uploaded_at"] === "string" ? oneLine(value["uploaded_at"], 40) : "" };
  }
  if (response.status === 401) throw hubError("the hub did not accept your sign-in (401).", "Check that --hub and the sign-in settings belong to the same Ocean hub, then try again.");
  if (response.status === 403) {
    throw hubError(
      "the hub refused the upload (403): your sign-in lacks the agent-chat write permission.",
      `Ask your Ocean admin to grant your account the \`${AGENT_CHAT_WRITE_SCOPE}\` scope for Capture's sign-in client (and to check the repository is enrolled), then run \`capture share\` again. Nothing was stored.`,
    );
  }
  if (response.status === 413) throw new CaptureError(EXIT_NOT_SENT, "the hub refused the chat as too large (413).", "Capture keeps chats under 256 KiB; the hub's limit may be lower. Nothing was stored.");
  if (response.status === 400) throw new CaptureError(EXIT_NOT_SENT, `the hub refused the chat: ${said.length > 0 ? oneLine(said) : "bad request (400)"}.`, "Nothing was stored. This Capture may be older than the hub; update it and try again.");
  if (response.status >= 500) throw hubError(`the hub failed (${response.status}).`, "Try again later. Nothing was confirmed as stored.");
  throw hubError(`the hub answered ${response.status}.`, "Nothing was confirmed as stored. Check --hub.");
}

export interface ShareInput {
  session: StoredSession;
  /** `owner/name`, from --github-repo or the origin remote; null when neither names a GitHub repository. */
  repository: string | null;
  pr: number;
  dryRun: boolean;
  json: boolean;
  yes: boolean;
  /** --hub; falls back to CAPTURE_HUB. */
  hub: string | undefined;
}

export interface ShareDeps extends SignInDeps {
  gh: GhRunner;
  confirm(question: string): Promise<boolean>;
  stdout(text: string): void;
  env: NodeJS.ProcessEnv;
  /** The home folder written as `~`. */
  home: string | null;
  /** Tests only: a redactor in place of the share redactor, to show the check after it fails closed. */
  redactor?: Redactor;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An https URL (or http on this machine, for a local hub), with no user name or password in it. */
function endpoint(name: string, raw: string | undefined, originOnly: boolean): string {
  const where = name === "--hub" ? "Give --hub or set CAPTURE_HUB" : `Set ${name}`;
  if (raw === undefined || raw.trim().length === 0) throw new CaptureError(EXIT_USAGE, `${name} is not set: share needs it to send.`, `${where}. \`capture share --dry-run\` needs none of them.`);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new CaptureError(EXIT_USAGE, `${name} is not a URL: '${oneLine(raw, 100)}'.`, `${where} to an https address.`);
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  if (!secure || url.username.length > 0 || url.password.length > 0) {
    throw new CaptureError(EXIT_USAGE, `${name} must be an https address without a user name or password (plain http only on this machine).`, `${where} to an https address.`);
  }
  if (originOnly && (url.pathname !== "/" || url.search.length > 0 || url.hash.length > 0)) {
    throw new CaptureError(EXIT_USAGE, `${name} must be the hub's origin only, such as https://hub.example.com, without a path.`, `${where} to the origin.`);
  }
  return originOnly ? url.origin : url.href;
}

function summary(input: ShareInput, built: BuiltBody, hub: string | null): string {
  const { body, trimmed } = built;
  const requests = body.turns.filter((turn) => turn.role === "user").length;
  const replies = body.turns.length - requests;
  const pr = body.pull_request;
  return [
    `Chat ${input.session.id} (${body.agent}) for ${pr.repository}#${pr.number} at ${pr.head_sha.slice(0, 7)}${hub === null ? "" : `, to ${hub}`}:`,
    `  turns        ${body.turns.length} turns (${requests} ${requests === 1 ? "request" : "requests"}, ${replies} ${replies === 1 ? "reply" : "replies"})${trimmed === null ? "" : `, the first ${trimmed.kept} of ${trimmed.total}`}`,
    `  redactions   ${body.redactions}`,
    "It is private to Ocean review and never posted on the pull request.",
  ].join("\n");
}

/** `capture share`. Returns the exit code; throws a CaptureError for anything the person can act on. */
export async function share(input: ShareInput, deps: ShareDeps): Promise<number> {
  // Settings first, so a send that cannot happen asks gh nothing.
  let hub: string | null = null;
  let auth: AuthConfig | null = null;
  if (!input.dryRun) {
    hub = endpoint("--hub", input.hub ?? deps.env["CAPTURE_HUB"], true);
    auth = {
      clientId: (() => {
        const id = deps.env["CAPTURE_AUTH_CLIENT_ID"]?.trim() ?? "";
        if (id.length === 0) throw new CaptureError(EXIT_USAGE, "CAPTURE_AUTH_CLIENT_ID is not set: share needs it to sign you in.", "Set it to the client id your Ocean hub gives for Capture.");
        return id;
      })(),
      deviceUrl: endpoint("CAPTURE_AUTH_DEVICE_URL", deps.env["CAPTURE_AUTH_DEVICE_URL"], false),
      tokenUrl: endpoint("CAPTURE_AUTH_TOKEN_URL", deps.env["CAPTURE_AUTH_TOKEN_URL"], false),
    };
  }
  if (input.repository === null) {
    throw new CaptureError(EXIT_USAGE, "share needs the pull request's GitHub repository.", "Give --github-repo owner/name, or add a GitHub `origin` remote.");
  }
  const pullRequest = resolvePullRequest(input.repository, input.pr, deps.gh);
  const built = buildShareBody(input.session, pullRequest, deps.redactor === undefined ? { home: deps.home } : { home: deps.home, redactor: deps.redactor });
  if (built.trimmed !== null) {
    const { kept, total, bytes } = built.trimmed;
    deps.stderr(`capture: the chat is over 256 KiB, the most the hub takes, so it kept the first ${kept} of ${total} turns (${Math.ceil(bytes / 1024)} KiB).\n`);
  }

  if (input.dryRun || hub === null || auth === null) {
    if (input.json) deps.stdout(`${JSON.stringify(built.body, null, 2)}\n`);
    else deps.stdout(`${summary(input, built, null)}\n\n${JSON.stringify(built.body, null, 2)}\n\nNothing was sent (--dry-run).\n`);
    return EXIT_OK;
  }

  const text = summary(input, built, hub);
  if (input.yes) deps.stderr(`${text}\n`);
  else if (!(await deps.confirm(`${text}\nSend it? [y/N] `))) throw new CaptureError(EXIT_NOT_SENT, "Not sent.", "Nothing left this machine except gh's lookup of the pull request.");

  const token = await signIn(auth, deps);
  const stored = await postChat(hub, token, built.body, deps.fetch);
  if (input.json) deps.stdout(`${JSON.stringify(stored)}\n`);
  else deps.stdout(`Shared as chat ${stored.chat_id} on ${hub}. Only Ocean review reads it; it is not posted on the pull request.\n`);
  return EXIT_OK;
}
