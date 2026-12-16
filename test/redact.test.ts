import assert from "node:assert/strict";
import test from "node:test";

import { commandReadsEnvFile, createRedactor, isEnvFile } from "../src/redact.ts";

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
