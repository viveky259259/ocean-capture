/**
 * Blanks credentials, and writes the user's home folder as `~`, before a chat is stored.
 *
 * This is a net, not a guarantee: a secret in a shape that is not listed here is stored as it was.
 * The named patterns are adapted from Ambient's Redactor.swift (MIT, (c) 2026 Vivek Yadav).
 */

interface Pattern {
  readonly regex: RegExp;
  readonly what: string;
  /** Keep the first group (a header's or a field's name) and blank only what follows it. */
  readonly keepName?: boolean;
}

/**
 * A complete redaction marker, `[redacted]` or `[redacted: what]`, followed by the end of the value. Only a whole
 * marker is left alone: a value that merely starts like one (`[redacted-but-real-8f93]`) is still a value.
 */
const MARKER = String.raw`\[redacted(?:: [a-z ]{1,40})?\]`;
const MARKER_ENDS = String.raw`(?=[\s"',;.)\]}@]|$)`;
const NOT_MARKER = String.raw`(?!${MARKER}${MARKER_ENDS})`;

/** A value that is plainly not a secret, or one an earlier pattern already blanked. */
const NOT_A_VALUE = String.raw`(?!(?:[0-9.]+|true|false|nil|null|None|undefined)(?:[\s"',;)]|$))${NOT_MARKER}`;

/**
 * An AWS secret access key: 40 characters of `[A-Za-z0-9/+]`. Matched only after a name or an access key id says what
 * it is, never alone, and never when it is all hex: a git commit id is 40 hex characters too.
 */
const AWS_SECRET_KEY = String.raw`(?![0-9a-fA-F]{40}(?![A-Za-z0-9/+]))[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])`;

/** A variable, quoted or not: `$X`, `${X}`, `%X%`, `<X>`. */
const NOT_VARIABLE = String.raw`(?![$%{<])`;

/**
 * Code, not a literal, checked on an unquoted value only (a quoted one is a string): a call or index (`getAuth()`), a
 * member (`self.pw`), or `await`/`new` before a name (`await getAuth()`, `new Auth()`).
 */
const NOT_CODE = String.raw`(?![A-Za-z_][\w.]*\s*[(\[])(?!(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*(?:[\s"',;&)\]}]|$))(?!(?:await|new)[ \t]+[A-Za-z_$])`;

/**
 * The value after a name that may end in an opening quote. Quoted, it runs to the closing quote, spaces included, so a
 * password of several words goes whole and a value already blanked is left alone; unquoted, `unquoted` says how far.
 */
function quotedOr(unquoted: string): string {
  return String.raw`(?:(?<=")${NOT_MARKER}[^"\n]+(?=")|(?<=')${NOT_MARKER}[^'\n]+(?=')|${unquoted})`;
}

/** A word that says how something is set, not what it is: `auth=basic`, `pass=none`. */
const NOT_A_MODE = String.raw`(?!(?:yes|no|on|off|none|basic|bearer|digest|token|oauth2?|required|optional|enabled|disabled)(?:[\s"',;&)\]}]|$))`;

/** Words that follow "the password is" in prose about a password rather than in one. */
const NOT_PROSE = String.raw`(?!(?:a|an|the|not|now|still|being|required|incorrect|wrong|invalid|correct|empty|missing|blank|set|unset|too|stored|saved|kept|hashed|encrypted|expired|changed|reset|in|on|at|from|under|managed|hidden|masked|same|different|also|just|only|never|always|what|where|that|this|it|fine|ok|okay|weak|strong|long|short|case|very|here|there|below|above)(?:[\s.,;:!?)"']|$))`;

const PATTERNS: readonly Pattern[] = [
  // A private key runs to its END line; without one, to the end of the text it was pasted in.
  { regex: /-----BEGIN [A-Z ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY[A-Z ]*-----|$)/g, what: "private key" },

  // Named: the name stays, the value goes.
  { regex: /((?:Authorization|authorization|AUTHORIZATION)\s*[:=]\s*["']?(?:Bearer|Basic|Token|bearer|basic|token)\s+)[A-Za-z0-9._~+/=-]{8,}/g, what: "authorization header", keepName: true },
  { regex: /(Bearer )[A-Za-z0-9._~+/=-]{20,}/g, what: "bearer token", keepName: true },
  // NAME_TOKEN=value, quoted or not: environment-style names only, so code like `token = make()` is left alone.
  {
    regex: new RegExp(
      String.raw`\b([A-Z0-9_]{0,40}(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|_KEY|APIKEY)[A-Z0-9_]{0,40}\s?=\s?)${NOT_A_VALUE}(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s"']{4,})`,
      "g",
    ),
    what: "credential",
    keepName: true,
  },
  // The same names as a JSON or YAML field with a quoted value, in any case.
  {
    regex: new RegExp(
      String.raw`(["']?\b[A-Za-z0-9_-]{0,40}(?:secret|token|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_-]{0,40}["']?\s*:\s*)(?!["']${MARKER}["'])(?:"[^"\n]{4,}"|'[^'\n]{4,}')`,
      "gi",
    ),
    what: "credential",
    keepName: true,
  },
  // Lowercase keys at the start of a line, as ~/.aws/credentials and .env files have them.
  {
    regex: new RegExp(
      String.raw`^(\s*(?:export\s+)?(?:aws_secret_access_key|aws_session_token|aws_access_key_id|secret_key|api_key|password)\s*=\s*)${NOT_A_VALUE}[^\s"']{4,}`,
      "gim",
    ),
    what: "credential",
    keepName: true,
  },
  { regex: new RegExp(String.raw`(:\/\/[A-Za-z0-9._%+-]{1,64}:)(?!${MARKER}@)[^@\s/]{3,}(?=@)`, "g"), what: "password in a URL", keepName: true },
  { regex: /((?:^|\s)(?:-u|--user)[ =])[^\s:]+:[^\s]{3,}/g, what: "user name and password", keepName: true },
  // The eleven shapes of the 17 Dec 2026 review (ocean-assurance PR 733), each safe for ordinary chat text.
  // A Slack incoming webhook: the path after the host is the credential.
  { regex: new RegExp(String.raw`(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)${NOT_MARKER}[A-Za-z0-9_/+-]{8,}`, "g"), what: "slack webhook", keepName: true },
  // `aws_secret_access_key: …`, `AWS_SECRET …`, `secret key …`, "the aws secret access key is …".
  {
    regex: new RegExp(
      String.raw`\b((?:aws[_ -]?secret(?:[_ -]?access)?(?:[_ -]?key)?|secret[_ -](?:access[_ -])?key)["']?[ \t]*(?:[:=]|is\b)?[ \t]*["']?)${AWS_SECRET_KEY}`,
      "gi",
    ),
    what: "aws secret key",
    keepName: true,
  },
  // `mysql -pX` (the password glued to `-p`; `-P` is the port) and `mysql --password=X`. The search for the flag stops
  // at the next command name, so a line of many is read once rather than again from each one.
  {
    regex: new RegExp(String.raw`(\bmysql(?:dump|admin|import|show|check|sh)?\b(?:(?!\bmysql)[^\n|;&])*?[ \t](?:-p|--password[= ])["']?)(?=[^\s"'])${NOT_A_VALUE}${NOT_VARIABLE}${quotedOr(String.raw`[^\s"']+`)}`, "g"),
    what: "password",
    keepName: true,
  },
  // `docker login -p X`, `--password X`; `--password-stdin` takes no value.
  {
    regex: new RegExp(String.raw`(\bdocker[ \t]+login\b(?:(?!\bdocker\b)[^\n|;&])*?[ \t](?:-p|--password)(?:[ \t]+|=)["']?)${NOT_A_VALUE}${NOT_VARIABLE}${quotedOr(String.raw`[^\s"']+`)}`, "g"),
    what: "password",
    keepName: true,
  },
  // `pass=X`, `auth=X`: an assignment only (not `==`, not an arrow `=>`), so prose about auth stays; code on the right
  // stays when it is unquoted.
  {
    regex: new RegExp(String.raw`(\b(?:pass|auth)[ \t]*=(?![=>])[ \t]*["']?)${NOT_A_VALUE}${NOT_A_MODE}${NOT_VARIABLE}${quotedOr(String.raw`${NOT_CODE}[^\s"',;&)\]}]+`)}`, "gi"),
    what: "credential",
    keepName: true,
  },
  // "my password is X", "the db password is X", "password is: X". The value never starts at the colon: over text
  // already blanked, the optional `:?` would give the colon back and it would be blanked as a second password.
  {
    regex: new RegExp(
      String.raw`(\b(?:(?:my|the|our|your|his|her|their)[ \t]+(?:[A-Za-z0-9_-]+[ \t]+)?(?:password|passphrase|passcode)[ \t]+(?:is|was)[ \t]*:?|(?:password|passphrase|passcode)[ \t]+(?:is|was)[ \t]*:)[ \t]*["']?)(?!:)${NOT_A_VALUE}${NOT_VARIABLE}${quotedOr(String.raw`${NOT_PROSE}[^\s"',;)\]}]+`)}`,
      "gi",
    ),
    what: "password",
    keepName: true,
  },
  // An Azure storage or service bus connection string's key.
  { regex: new RegExp(String.raw`(\b(?:AccountKey|SharedAccessKey)=)${NOT_MARKER}[A-Za-z0-9+/]{20,}={0,2}`, "g"), what: "azure account key", keepName: true },

  // Known shapes, wherever they appear.
  { regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, what: "JSON web token" },
  // An AWS secret key right after its access key id (`AKIA… <secret>`), before the id goes.
  { regex: new RegExp(String.raw`(?<=\b(?:AKIA|ASIA)[0-9A-Z]{16}[\s:,;|="']{1,3})${AWS_SECRET_KEY}`, "g"), what: "aws secret key" },
  { regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, what: "AWS access key" },
  { regex: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, what: "GitHub token" },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, what: "GitHub token" },
  { regex: /\bglpat-[A-Za-z0-9_-]{20,}/g, what: "GitLab token" },
  { regex: /\bsk-[A-Za-z0-9_-]{20,}/g, what: "API key" },
  { regex: /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, what: "Slack token" },
  { regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, what: "Google API key" },
  { regex: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, what: "Stripe key" },
  { regex: /\bnpm_[A-Za-z0-9]{36}\b/g, what: "npm token" },
  { regex: /\bhf_[A-Za-z0-9]{30,}\b/g, what: "Hugging Face token" },
  { regex: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, what: "sendgrid key" },
  { regex: /\bya29\.[A-Za-z0-9_-]{20,}/g, what: "google oauth token" },
  { regex: /\bwhsec_[A-Za-z0-9+/=]{16,}/g, what: "stripe webhook secret" },
];

/** `.env`, `.env.local`, `prod.env`: files whose whole content is treated as secret. Examples and templates are not. */
export function isEnvFile(path: string): boolean {
  const name = path.replaceAll("\\", "/").split("/").at(-1) ?? "";
  if (/\.(?:example|sample|template|dist)$/i.test(name)) return false;
  return /^\.env(?:\.[\w.-]+)?$/i.test(name) || /^[\w-]+\.env$/i.test(name);
}

/** True when a shell command names a `.env` file, so its output may be that file's content. */
export function commandReadsEnvFile(command: string): boolean {
  for (const match of command.matchAll(/(?:^|[\s"'=/<>|;&(])((?:[\w.-]*\/)*\.env(?:\.[\w-]+)*)(?=$|[\s"';|&)<>])/g)) {
    if (match[1] !== undefined && isEnvFile(match[1])) return true;
  }
  return false;
}

/**
 * Extra patterns for a chat that is about to leave the machine (`capture share`). Stricter than what is stored:
 * a credential-named word followed by `=` or `:` loses its value in any case and anywhere in a sentence, code
 * included, because a blanked line of code costs a reader less than an uploaded password. Covers the ten leak
 * cases of ocean-assurance `fintech-review/test/fixtures/secret-leak-cases.mjs`. An unquoted value runs to the next
 * space or quote, punctuation included (`pwd=,letmein99`), and loses only a trailing `,` or `;`.
 */
const SHARE_PATTERNS: readonly Pattern[] = [
  {
    regex: new RegExp(
      String.raw`(["']?\b[A-Za-z0-9_-]{0,40}(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_-]{0,40}["']?\s*[:=]\s*)(?!["']?${MARKER}["']?${MARKER_ENDS})(?:"[^"\n]{3,}"|'[^'\n]{3,}'|(?=[^\s"']{3,})[^\s"']*[^\s"',;])`,
      "gi",
    ),
    what: "credential",
    keepName: true,
  },
];

export interface Redactor {
  clean(text: string): string;
  /** How many pieces were blanked so far (home-folder rewrites are not counted). */
  readonly count: number;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @param home the user's home folder, written as `~` wherever it appears. Null leaves paths alone. */
export function createRedactor(home: string | null): Redactor {
  return redactorWith(home, PATTERNS);
}

/** The redactor `capture share` runs over a chat before it is printed or sent: the stored patterns, then stricter ones. */
export function createShareRedactor(home: string | null): Redactor {
  return redactorWith(home, [...PATTERNS, ...SHARE_PATTERNS]);
}

/** The redactor's name in an upload body (`redaction`), so a reader knows which net a chat went through. */
export const SHARE_REDACTION = "capture.redact";

function redactorWith(home: string | null, patterns: readonly Pattern[]): Redactor {
  let homeRegex: RegExp | null = null;
  const trimmed = home?.replace(/[\\/]+$/, "") ?? "";
  if (trimmed.length > 1) {
    // Windows paths show up with either slash, and doubled inside JSON. Only as a whole folder name:
    // /Users/pat, not the start of /Users/patricia.
    const body = trimmed.split(/[\\/]/).map(escapeRegex).join(String.raw`(?:\\\\|[\\/])`);
    homeRegex = new RegExp(`${body}(?![A-Za-z0-9._-])`, process.platform === "win32" ? "gi" : "g");
  }
  let count = 0;
  return {
    get count() {
      return count;
    },
    clean(text: string): string {
      let result = homeRegex === null ? text : text.replace(homeRegex, "~");
      for (const pattern of patterns) {
        result = result.replace(pattern.regex, (_match, name: unknown) => {
          count += 1;
          return `${pattern.keepName === true && typeof name === "string" ? name : ""}[redacted: ${pattern.what}]`;
        });
      }
      return result;
    },
  };
}
