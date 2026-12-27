/**
 * `capture share`: one stored chat, as the upload body of ADR-0021 (ocean-platform), `ocean.agent-chat.v2`, sent to
 * an Ocean hub as the signed-in person. The only Capture code that uses the network; every other command is offline.
 *
 * The body is built and sent here and nowhere else (ADR-0021 as amended on 9 Dec 2026): Ocean Terminal holds no hub
 * token, so after it creates a pull request it opens `capture share <id> --pr <n> --github-repo <owner/name>` in a
 * shell pane, and Capture shows what will be sent, asks, signs in by device code and sends. `--dry-run --json`
 * prints the body for anyone who wants to read it first. What is uploaded is private to Ocean review and never
 * posted on the pull request; `capture share --delete <chat_id>` removes it again.
 */
import { execFileSync } from "node:child_process";

import { CaptureError, EXIT_GIT, EXIT_HUB, EXIT_NOT_SENT, EXIT_NOTHING_FOUND, EXIT_OK, EXIT_USAGE } from "./errors.ts";
import { createShareRedactor, SHARE_REDACTION, type Redactor } from "./redact.ts";
import type { StoredEvent, StoredSession } from "./store.ts";

export const SHARE_SCHEMA = "ocean.agent-chat.v2";
/**
 * The scope a hub requires on the user token for `POST` and `DELETE /v1/agent-chats` (ocean-platform #473); without
 * it the hub answers 403. Asked for in the device authorization request, for sharing and for deleting alike.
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

/** The events of a stored chat that a share sends: what the person and the agent said, nothing else. */
export function messages(session: StoredSession): StoredEvent[] {
  return session.events.filter((event) => event.kind === "user" || event.kind === "assistant");
}

/**
 * The upload body for one stored chat: its `user` and `assistant` events in order, redacted again with the share
 * redactor, trimmed to 256 KiB, and checked. Throws (exit 6) for a chat with no request, and for one where a
 * secret pattern still matches after redaction: the check runs a fresh redactor, never the one that cleaned.
 */
export function buildShareBody(session: StoredSession, pullRequest: PullRequestRef, options: { home: string | null; redactor?: Redactor }): BuiltBody {
  const redactor = options.redactor ?? createShareRedactor(options.home);
  const all: ShareTurn[] = messages(session)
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
  /** The hub's API audience, sent as the RFC 8707 `resource`; undefined sends none. */
  resource?: string | undefined;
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
  const resource: Record<string, string> = config.resource === undefined ? {} : { resource: config.resource };
  const settings = (url: string): string => (config.resource === undefined ? `CAPTURE_AUTH_CLIENT_ID and ${url}` : `CAPTURE_AUTH_CLIENT_ID, ${url} and CAPTURE_AUTH_RESOURCE`);
  const started = await post(deps, config.deviceUrl, form({ client_id: config.clientId, scope: AGENT_CHAT_WRITE_SCOPE, ...resource }), "sign-in");
  const device = await readJson(started);
  const { device_code: deviceCode, user_code: userCode, verification_uri: uri, verification_uri_complete: complete } = device;
  if (!started.ok || typeof deviceCode !== "string" || typeof userCode !== "string" || typeof uri !== "string") {
    throw hubError(`sign-in could not start (${started.status}${typeof device["error"] === "string" ? `: ${oneLine(device["error"])}` : ""}).`, `Check ${settings("CAPTURE_AUTH_DEVICE_URL")}.`);
  }
  deps.stderr(`To sign in, open ${oneLine(uri, 500)} and enter the code ${oneLine(userCode, 32)}${typeof complete === "string" ? `\n(or open ${oneLine(complete, 500)})` : ""}\nWaiting for you to sign in...\n`);
  const lifetime = typeof device["expires_in"] === "number" && device["expires_in"] > 0 ? device["expires_in"] : 900;
  let interval = typeof device["interval"] === "number" && device["interval"] >= 0 ? device["interval"] : 5;
  const deadline = deps.now() + lifetime * 1000;
  for (;;) {
    if (deps.now() + interval * 1000 > deadline) throw hubError("the sign-in code expired before you signed in.", "Run `capture share` again and sign in within the time shown.");
    await deps.sleep(interval * 1000);
    const answer = await post(deps, config.tokenUrl, form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceCode, client_id: config.clientId, ...resource }), "sign-in");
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
    throw hubError(`sign-in failed (${oneLine(error)}).`, `Check ${settings("CAPTURE_AUTH_TOKEN_URL")}.`);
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
  throw refusal(response.status, said);
}

/** What a hub's answer other than success means for the person, for an upload or a delete alike. */
function refusal(status: number, said: string): CaptureError {
  if (status === 401) return hubError("the hub did not accept your sign-in (401).", "Check that --hub and the sign-in settings belong to the same Ocean hub, then try again.");
  if (status === 403) {
    return hubError(
      "the hub refused (403): your sign-in lacks the agent-chat write permission.",
      `Ask your Ocean admin to grant your account the \`${AGENT_CHAT_WRITE_SCOPE}\` scope for Capture's sign-in client (and to check the repository is enrolled), then run \`capture share\` again. Nothing was changed.`,
    );
  }
  if (status === 413) return new CaptureError(EXIT_NOT_SENT, "the hub refused the chat as too large (413).", "Capture keeps chats under 256 KiB; the hub's limit may be lower. Nothing was stored.");
  if (status === 400) return new CaptureError(EXIT_NOT_SENT, `the hub refused the chat: ${said.length > 0 ? oneLine(said) : "bad request (400)"}.`, "Nothing was stored. This Capture may be older than the hub; update it and try again.");
  if (status >= 500) return hubError(`the hub failed (${status}).`, "Try again later. Nothing was confirmed.");
  return hubError(`the hub answered ${status}.`, "Nothing was confirmed. Check --hub.");
}

/** `DELETE {hub}/v1/agent-chats/{chat_id}` with the person's token. Only the uploader may delete; anyone else gets 404. */
export async function deleteChat(hub: string, token: string, chatId: string, fetch: typeof globalThis.fetch): Promise<void> {
  const response = await post({ fetch }, `${hub}/v1/agent-chats/${encodeURIComponent(chatId)}`, { method: "DELETE", headers: { accept: "application/json", authorization: `Bearer ${token}` } }, "delete");
  if (response.status === 204 || response.status === 200) return;
  const value = await readJson(response);
  const said = typeof value["error"] === "string" ? value["error"] : typeof value["message"] === "string" ? value["message"] : "";
  if (response.status === 404) {
    throw new CaptureError(EXIT_NOTHING_FOUND, `the hub has no chat ${chatId} that you uploaded (404).`, "It may be deleted or expired already, or someone else uploaded it: only the uploader can delete a chat.");
  }
  throw refusal(response.status, said);
}

export interface UnshareInput {
  /** The hub's id for the chat, as `capture share` printed it. */
  chatId: string;
  yes: boolean;
  json: boolean;
  hub: string | undefined;
}

/** `capture share --delete <chat_id>`: asks, signs in as for sharing, and deletes one chat you uploaded. */
export async function unshare(input: UnshareInput, deps: ShareDeps): Promise<number> {
  if (!CHAT_ID.test(input.chatId)) {
    throw new CaptureError(EXIT_USAGE, `'${oneLine(input.chatId, 140)}' is not a chat id.`, "Give the id `capture share` printed when it sent the chat, such as chat_01JX....");
  }
  const { hub, auth } = hubSettings(input.hub, deps.env);
  const question = `Only the person who uploaded a chat can delete it. The hub then clears its text and keeps a record that it existed (id, digest, who, when).\nDelete chat ${input.chatId} from ${hub}? [y/N] `;
  if (!input.yes && !(await deps.confirm(question))) throw new CaptureError(EXIT_NOT_SENT, "Not deleted.", "Nothing was sent.");
  const token = await signIn(auth, deps);
  await deleteChat(hub, token, input.chatId, deps.fetch);
  if (input.json) deps.stdout(`${JSON.stringify({ chat_id: input.chatId, deleted: true })}\n`);
  else deps.stdout(`Deleted chat ${input.chatId} from ${hub}. The hub keeps only a record that it existed, not its text.\n`);
  return EXIT_OK;
}

export interface ShareInput {
  session: StoredSession;
  /** Messages the capture just before this share added to the stored chat: an earlier --dry-run did not show them. */
  added?: number;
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

/**
 * CAPTURE_AUTH_RESOURCE, or undefined when it is unset or blank. It is an identifier the hub compares as text, not an
 * address Capture opens, so it is returned as given: `URL.href` would add a slash to an origin. RFC 8707 forbids a
 * fragment, and the hub's audience is always https, so plain http is refused even for this machine.
 */
function resourceIndicator(raw: string | undefined): string | undefined {
  const name = "CAPTURE_AUTH_RESOURCE";
  const value = raw?.trim() ?? "";
  if (value.length === 0) return undefined;
  const hint = `Set ${name} to the API audience your Ocean hub gives, exactly as given, or unset it.`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CaptureError(EXIT_USAGE, `${name} is not a URL: '${oneLine(value, 100)}'.`, hint);
  }
  if (url.protocol !== "https:" || url.username.length > 0 || url.password.length > 0 || value.includes("#")) {
    throw new CaptureError(EXIT_USAGE, `${name} must be an https URL without a user name, password or fragment.`, hint);
  }
  return value;
}

/** How much of each turn the preview before the question shows: lines per turn, characters per line, and turns. */
export const PREVIEW_LINES = 8;
export const PREVIEW_LINE_CHARS = 200;
export const PREVIEW_TURNS = 50;

/** A line of chat as it is safe to print on a terminal: no escape sequences or other control characters. */
function printable(line: string): string {
  const clean = line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "\uFFFD");
  return clean.length > PREVIEW_LINE_CHARS ? `${clean.slice(0, PREVIEW_LINE_CHARS)}... [+${clean.length - PREVIEW_LINE_CHARS} characters]` : clean;
}

/**
 * The turns that will be sent, already redacted, as the person reads them before saying yes: who spoke, when, and
 * the start of what was said. Long turns, long lines and long chats are cut, and the cut is said.
 */
export function formatPreview(turns: readonly ShareTurn[], agent: string): string {
  const lines: string[] = [];
  turns.slice(0, PREVIEW_TURNS).forEach((turn, i) => {
    lines.push(`[${i + 1}] ${turn.role === "user" ? "request (you)" : `reply (${agent})`} · ${turn.at ?? "no time"}`);
    const text = turn.text.split(/\r?\n/);
    for (const line of text.slice(0, PREVIEW_LINES)) lines.push(`    ${printable(line)}`);
    if (text.length > PREVIEW_LINES) lines.push(`    [... ${text.length - PREVIEW_LINES} more lines not shown]`);
  });
  if (turns.length > PREVIEW_TURNS) lines.push(`[... ${turns.length - PREVIEW_TURNS} more turns not shown; \`capture share <id> --pr <n> --dry-run\` prints them all]`);
  return `${lines.join("\n")}\n`;
}

/** What the last capture added, for a person who read an earlier --dry-run; null when it added nothing. */
function addedNotice(added: number | undefined): string | null {
  return added === undefined || added <= 0 ? null : `${added} ${added === 1 ? "message" : "messages"} added since the last capture`;
}

function summary(input: ShareInput, built: BuiltBody, hub: string | null): string {
  const { body, trimmed } = built;
  const requests = body.turns.filter((turn) => turn.role === "user").length;
  const replies = body.turns.length - requests;
  const pr = body.pull_request;
  const added = addedNotice(input.added);
  return [
    `Chat ${input.session.id} (${body.agent}) for ${pr.repository}#${pr.number} at ${pr.head_sha.slice(0, 7)}${hub === null ? "" : `, to ${hub}`}:`,
    `  turns        ${body.turns.length} turns (${requests} ${requests === 1 ? "request" : "requests"}, ${replies} ${replies === 1 ? "reply" : "replies"})${trimmed === null ? "" : `, the first ${trimmed.kept} of ${trimmed.total}`}`,
    ...(added === null ? [] : [`  new          ${added}`]),
    `  redactions   ${body.redactions}`,
    "It is private to Ocean review and never posted on the pull request.",
  ].join("\n");
}

/** The hub and the sign-in settings, from --hub and the environment, checked before anything is asked or sent. */
function hubSettings(hubFlag: string | undefined, env: NodeJS.ProcessEnv): { hub: string; auth: AuthConfig } {
  const hub = endpoint("--hub", hubFlag ?? env["CAPTURE_HUB"], true);
  const clientId = env["CAPTURE_AUTH_CLIENT_ID"]?.trim() ?? "";
  if (clientId.length === 0) throw new CaptureError(EXIT_USAGE, "CAPTURE_AUTH_CLIENT_ID is not set: share needs it to sign you in.", "Set it to the client id your Ocean hub gives for Capture.");
  return {
    hub,
    auth: {
      clientId,
      deviceUrl: endpoint("CAPTURE_AUTH_DEVICE_URL", env["CAPTURE_AUTH_DEVICE_URL"], false),
      tokenUrl: endpoint("CAPTURE_AUTH_TOKEN_URL", env["CAPTURE_AUTH_TOKEN_URL"], false),
      resource: resourceIndicator(env["CAPTURE_AUTH_RESOURCE"]),
    },
  };
}

/** `capture share`. Returns the exit code; throws a CaptureError for anything the person can act on. */
export async function share(input: ShareInput, deps: ShareDeps): Promise<number> {
  // Settings first, so a send that cannot happen asks gh nothing.
  let hub: string | null = null;
  let auth: AuthConfig | null = null;
  if (!input.dryRun) ({ hub, auth } = hubSettings(input.hub, deps.env));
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
    if (input.json) {
      const added = addedNotice(input.added);
      if (added !== null) deps.stderr(`capture: ${added}.\n`);
      deps.stdout(`${JSON.stringify(built.body, null, 2)}\n`);
    } else deps.stdout(`${summary(input, built, null)}\n\n${JSON.stringify(built.body, null, 2)}\n\nNothing was sent (--dry-run).\n`);
    return EXIT_OK;
  }

  // What will be sent comes first, then the counts, then the question. --yes skips only the question.
  deps.stderr(`What will be sent, after redaction:\n\n${formatPreview(built.body.turns, built.body.agent)}\n`);
  const text = summary(input, built, hub);
  if (input.yes) deps.stderr(`${text}\n`);
  else if (!(await deps.confirm(`${text}\nSend it? [y/N] `))) throw new CaptureError(EXIT_NOT_SENT, "Not sent.", "Nothing left this machine except gh's lookup of the pull request.");

  const token = await signIn(auth, deps);
  const stored = await postChat(hub, token, built.body, deps.fetch);
  if (input.json) deps.stdout(`${JSON.stringify(stored)}\n`);
  else deps.stdout(`Shared as chat ${stored.chat_id} on ${hub}. Only Ocean review reads it; it is not posted on the pull request.\n`);
  return EXIT_OK;
}
