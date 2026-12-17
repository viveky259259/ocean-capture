import assert from "node:assert/strict";
import test from "node:test";

import { commandReadsEnvFile, createRedactor, createShareRedactor, isEnvFile } from "../src/redact.ts";
import { SECRET_LEAK_CASES } from "./fixtures/secret-leak-cases.ts";

// Every "secret" here is made up and assembled from pieces, so the file itself holds nothing a scanner would flag.
const FAKE = {
  aws: "AKIA" + "IOSFODNN7EXAMPLE",
  github: "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
  apiKey: "sk-" + "proj-abcdefghijklmnopqrstuvwxyz012345",
  slack: "xoxb-" + "123456789012-abcdefghijklmnop",
  jwt: "eyJhbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dBjftJeZ4CVPmB92K27uhbUJU1p1r",
  privateKey: "-----BEGIN RSA PRIVATE" + " KEY-----\nMIIEowIBAAKCAQEAfakefakefake\n-----END RSA PRIVATE" + " KEY-----",
};

test("blanks known secret shapes wherever they appear", () => {
  const redactor = createRedactor(null);
  for (const [name, secret] of Object.entries(FAKE)) {
    const cleaned = redactor.clean(`before ${secret} after`);
    assert.ok(!cleaned.includes(secret), `${name} survived: ${cleaned}`);
    assert.match(cleaned, /^before .*\[redacted: [^\]]+\].* after$/s, name);
  }
  assert.equal(redactor.count, Object.keys(FAKE).length);
});

test("blanks named credentials but keeps the name", () => {
  const redactor = createRedactor(null);
  const cases: [string, string][] = [
    ["DATABASE_PASSWORD=hunter2hunter2", "DATABASE_PASSWORD=[redacted: credential]"],
    ['export STRIPE_SECRET_KEY="whsec_made_up_value"', "export STRIPE_SECRET_KEY=[redacted: credential]"],
    ["password = correct-horse-battery", "password = [redacted: credential]"],
    ['{"apiKey": "made-up-value-1234"}', '{"apiKey": [redacted: credential]}'],
    ["Authorization: Bearer abcdefgh12345678", "Authorization: Bearer [redacted: authorization header]"],
    ["postgres://admin:s3cretpass@db.example.test/app", "postgres://admin:[redacted: password in a URL]@db.example.test/app"],
    ["curl -u pat:made-up-pass https://example.test", "curl -u [redacted: user name and password] https://example.test"],
  ];
  for (const [input, expected] of cases) assert.equal(redactor.clean(input), expected);
});

test("leaves ordinary code and settings alone", () => {
  const redactor = createRedactor(null);
  for (const text of ["const token = makeToken();", "PORT=3000", "DEBUG_TOKEN=false", "let password = field.text", "commit 3f9c2ab1d4e5f60718293a4b5c6d7e8f90a1b2c3", "MAX_KEY=12"]) {
    assert.equal(redactor.clean(text), text);
  }
  assert.equal(redactor.count, 0);
});

test("a private key without an END line is blanked to the end of the text", () => {
  const cleaned = createRedactor(null).clean("key:\n-----BEGIN OPENSSH PRIVATE" + " KEY-----\nb3BlbnNzaC1rZXk\nmore");
  assert.equal(cleaned, "key:\n[redacted: private key]");
});

test("writes the home folder as ~, only as a whole folder name", () => {
  const redactor = createRedactor("/Users/pat");
  assert.equal(redactor.clean("cat /Users/pat/project/a.js /Users/patricia/b.js"), "cat ~/project/a.js /Users/patricia/b.js");
  assert.equal(createRedactor("C:\\Users\\pat").clean('open C:\\Users\\pat\\a.js and "C:\\\\Users\\\\pat\\\\b.js" and C:/Users/pat/c.js'), 'open ~\\a.js and "~\\\\b.js" and ~/c.js');
});

test("knows env files, and commands that read them", () => {
  for (const path of [".env", "app/.env.local", ".env.production", "C:\\proj\\.env", "prod.env"]) assert.equal(isEnvFile(path), true, path);
  for (const path of [".env.example", ".env.sample", "environment.ts", "src/env.js", ".envrc.template"]) assert.equal(isEnvFile(path), false, path);
  for (const command of ["cat .env", "grep KEY ./config/.env.local | head", "source .env && npm start", "sed -n 1,5p '.env'"]) assert.equal(commandReadsEnvFile(command), true, command);
  for (const command of ["cat .env.example", "npm test", "echo process.env.HOME", "ls src/env"]) assert.equal(commandReadsEnvFile(command), false, command);
});

test("only a complete redaction marker is left alone; a value that merely starts like one is blanked", () => {
  for (const text of ["API_TOKEN=[redacted-but-real-8f93]", `"api_key": "[redacted-but-real-8f93]"`, "https://pat:[redacted-but-real-8f93]@example.com/repo.git"]) {
    const redactor = createRedactor(null);
    const cleaned = redactor.clean(text);
    assert.ok(!cleaned.includes("but-real-8f93"), `survived: ${cleaned}`);
  }
  for (const marker of ["API_TOKEN=[redacted]", "API_TOKEN=[redacted: credential]", `"api_key": "[redacted: credential]"`, "https://pat:[redacted: password in a URL]@example.com"]) {
    const redactor = createRedactor(null);
    assert.equal(redactor.clean(marker), marker);
    assert.equal(redactor.count, 0, marker);
  }
});

// Eleven shapes that passed every agent-chat redactor (independent review, 17 Dec 2026). Built from pieces so no
// scanner mistakes them for keys.
const AWS_ID = "AKIA" + "ABCDEFGHIJKLMNOP";
const AWS_SECRET = "dq5RdHmY0I/m6rvvyHe2" + "pDHB19TYs+ZESUn3H33y";
const WEBHOOK = "T04QX7RZ2M/B06LW9KD3P/" + "rwdhpSEymUI6tlXpysvBomqo";
const AZURE_KEY = "zX4bGyYDkIll+uGKezGgyoQj9AkRS46p329G6eui" + "8qTnp==";
// A git commit id is 40 hex characters, as long as an AWS secret key: it is never blanked alone.
const SHA = "b27d4e5f" + "6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d";

test("every leak case is blanked before a chat is stored, once, and blanking again finds nothing more", () => {
  for (const { text, secret } of SECRET_LEAK_CASES.slice(10)) {
    const redactor = createRedactor(null);
    const once = redactor.clean(text);
    assert.ok(!once.includes(secret), `${secret} survived: ${once}`);
    assert.equal(redactor.count, 1, text);
    const again = createRedactor(null);
    assert.equal(again.clean(once), once, `not stable: ${once}`);
    assert.equal(again.count, 0);
  }
});

test("the eleven shapes from the 17 Dec review are blanked in their other forms, stored and shared", () => {
  const cases: [string, string][] = [
    [`https://hooks.slack.com/workflows/${WEBHOOK}`, "https://hooks.slack.com/workflows/[redacted: slack webhook]"],
    [`"SG.${"a".repeat(22)}.${"B".repeat(43)}"`, `"[redacted: sendgrid key]"`],
    [`use ya29.${"a0Af".repeat(8)} as the token`, "use [redacted: google oauth token] as the token"],
    [`aws_secret_access_key: ${AWS_SECRET}`, "aws_secret_access_key: [redacted: aws secret key]"],
    [`AWS_SECRET ${AWS_SECRET}`, "AWS_SECRET [redacted: aws secret key]"],
    [`secret key ${AWS_SECRET}`, "secret key [redacted: aws secret key]"],
    [`${AWS_ID} ${AWS_SECRET}`, "[redacted: AWS access key] [redacted: aws secret key]"],
    ["mysql -h db -u app -p'Sq1-pw' orders", "mysql -h db -u app -p'[redacted: password]' orders"],
    ["mysqldump -pSq1pw orders", "mysqldump -p[redacted: password] orders"],
    ["mysql --password=Sq1pw orders", "mysql --password=[redacted: password] orders"],
    ["docker login --password Dk-pw registry.example.com", "docker login --password [redacted: password] registry.example.com"],
    ["docker login -u ci -p=Dk-pw", "docker login -u ci -p=[redacted: password]"],
    ["redis-cli auth=R3d1s-pw", "redis-cli auth=[redacted: credential]"],
    ["the password is hunter2", "the password is [redacted: password]"],
    ["Password is: hunter2", "Password is: [redacted: password]"],
    ["our wifi password is c0ffee-shop", "our wifi password is [redacted: password]"],
    [`stripe listen gave whsec_${"9f8e7d6c".repeat(4)}`, "stripe listen gave [redacted: stripe webhook secret]"],
    [`AccountName=logs;AccountKey=${AZURE_KEY}`, "AccountName=logs;AccountKey=[redacted: azure account key]"],
  ];
  for (const make of [createRedactor, createShareRedactor]) {
    for (const [input, expected] of cases) {
      assert.equal(make(null).clean(input), expected, input);
      const again = make(null);
      assert.equal(again.clean(expected), expected, expected);
      assert.equal(again.count, 0, expected);
    }
  }
});

test("near misses of the eleven shapes stay as written: commit ids, code, flags and prose", () => {
  const both = [
    `commit ${SHA}`,
    `git show ${SHA}`,
    `the secret key fix landed in ${SHA}`,
    `secret key ${SHA}`,
    "pass=true",
    "pass=1",
    "pass=false",
    "auth=true",
    "auth=None",
    "the auth service is down; fix auth in the login flow",
    "bypass=yes and oauth=enabled",
    "docker login --password-stdin registry.example.com",
    "mysql -u root -p orders",
    "mysql -P 3307 -h db",
    "the password is required",
    "your password is too short",
    "the password is stored in 1Password",
    "sendgrid keys start with SG. and Google tokens with ya29.",
  ];
  // The stored net keeps code; `capture share` blanks a credential-named assignment's value, code included.
  const storedOnly = [
    "const password = getPassword();",
    "auth = requests.auth.HTTPBasicAuth(user, pw)",
    "pass=$SMTP_PASS",
    "docker login -p $DOCKER_PASSWORD registry.example.com",
  ];
  for (const text of [...both, ...storedOnly]) {
    const redactor = createRedactor(null);
    assert.equal(redactor.clean(text), text);
    assert.equal(redactor.count, 0, text);
  }
  for (const text of both) {
    const redactor = createShareRedactor(null);
    assert.equal(redactor.clean(text), text);
    assert.equal(redactor.count, 0, text);
  }
  // Next to an access key id, a commit id stays; only the id is blanked.
  assert.equal(createRedactor(null).clean(`${AWS_ID} rotated in ${SHA}`), `[redacted: AWS access key] rotated in ${SHA}`);
  assert.equal(createRedactor(null).clean(`${AWS_ID} ${SHA}`), `[redacted: AWS access key] ${SHA}`);
});

// CodeRabbit's review of PR 4 (16 Dec 2026).
test("a commit id in the near-miss cases is exactly 40 hex characters, as long as an AWS secret key", () => {
  assert.match(SHA, /^[0-9a-f]{40}$/);
});

test("a quoted password is blanked whole, spaces included, before it is stored and before it is shared", () => {
  const cases: [string, string, string[]][] = [
    [`mysql -u root -p"two words here" db`, `mysql -u root -p"[redacted: password]" db`, ["two", "words", "here"]],
    [`mysql -u root -p'two words' db`, `mysql -u root -p'[redacted: password]' db`, ["two", "words"]],
    [`mysql --password="two words" db`, `mysql --password="[redacted: password]" db`, ["two", "words"]],
    [`docker login -p "two words" registry`, `docker login -p "[redacted: password]" registry`, ["two", "words"]],
    [`docker login --password='two words' r`, `docker login --password='[redacted: password]' r`, ["two", "words"]],
    [`pass="two words here"`, `pass="[redacted: credential]"`, ["two", "words", "here"]],
    [`auth='a1 b2 c3'`, `auth='[redacted: credential]'`, ["a1", "b2", "c3"]],
    [`my password is "correct horse battery"`, `my password is "[redacted: password]"`, ["correct", "horse", "battery"]],
    // Quoted, it is a string, not code: the code guards apply to unquoted values only.
    [`pass="getAuth()"`, `pass="[redacted: credential]"`, ["getAuth"]],
    [`auth='self.secret'`, `auth='[redacted: credential]'`, ["self.secret"]],
  ];
  for (const make of [createRedactor, createShareRedactor]) {
    for (const [input, expected, words] of cases) {
      const redactor = make(null);
      const once = redactor.clean(input);
      assert.equal(once, expected, input);
      assert.equal(redactor.count, 1, input);
      for (const word of words) assert.ok(!once.includes(word), `${word} survived: ${once}`);
      const again = make(null);
      assert.equal(again.clean(once), once, `not stable: ${once}`);
      assert.equal(again.count, 0, once);
    }
  }
});

test("blanking a chat that was already blanked changes nothing, a colon after the phrase included", () => {
  const phrases = [
    "my password is: hunter2",
    "the db password was: hunter2",
    "my password is hunter2",
    "Password is: hunter2",
    'my password is: "hunter2"',
  ];
  for (const make of [createRedactor, createShareRedactor]) {
    for (const text of phrases) {
      const first = make(null);
      const once = first.clean(text);
      assert.ok(!once.includes("hunter2"), once);
      assert.equal(first.count, 1, text);
      const again = make(null);
      assert.equal(again.clean(once), once, `not stable: ${once}`);
      assert.equal(again.count, 0, once);
    }
  }
});

test("code after auth= or pass= stays: await, new and arrow functions; a literal still goes", () => {
  const code = [
    "auth = await getAuth()",
    "auth = new Auth()",
    "pass = await vault.read(name)",
    "items.map(auth => auth.token)",
    "users.filter(pass=>pass.valid)",
  ];
  for (const make of [createRedactor, createShareRedactor]) {
    for (const text of code) {
      const redactor = make(null);
      assert.equal(redactor.clean(text), text);
      assert.equal(redactor.count, 0, text);
    }
    assert.equal(make(null).clean("auth = AbcSecret42"), "auth = [redacted: credential]");
    assert.equal(make(null).clean("pass=newpass123"), "pass=[redacted: credential]");
  }
});

test("a long line of mysql or docker login commands is redacted in linear time", () => {
  // Quadratic matching took about half a second at 48,000 characters (CodeRabbit's probe); this is 480,000.
  for (const text of ["mysql ".repeat(80_000), "docker login ".repeat(37_000)]) {
    const started = performance.now();
    createShareRedactor(null).clean(text);
    const ms = performance.now() - started;
    assert.ok(ms < 3_000, `${text.slice(0, 13)} x ${text.length}: ${Math.round(ms)} ms`);
  }
});
