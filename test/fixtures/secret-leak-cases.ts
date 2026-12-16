// Copied unchanged, except for this header and two type annotations, from ocean-assurance commit e4f30448,
// fintech-review/test/fixtures/secret-leak-cases.mjs (ADR-0021). Every redaction point asserts all of them.
// The secrets that leaked past a redaction point (seam review of 7 Dec 2026), each with the raw
// value that must never be published, uploaded or sent to a model. Owner rule, 7 Dec 2026:
// secrets are redacted before anything leaves Ocean. Every redaction point asserts all of them.
//   chat:  #701 moved agent chat onto the /ocean ask redactor, whose code exemptions kept these.
//   ask:   a value that only started like a placeholder was kept.
// Cases 11-21 copied from ocean-assurance PR 733 (`fix/chat-redaction-shapes`): eleven of 24 realistic secret shapes
// passed all three agent-chat redactors (independent review, 17 Dec 2026). Each of those fake values is built from
// pieces so no secret scanner reads this file as holding a key.
const SLACK_WEBHOOK_TOKEN = "rwdhpSEymUI6" + "tlXpysvBomqo";
const SENDGRID_KEY = "SG." + "ijOJii0yAPIqKabHqjwSyr" + "." + "O9P528LK1kKZtWzoupwJQBUT0rwAsH015ZB4G53AP22";
const GOOGLE_OAUTH_TOKEN = "ya29." + "CQ5tIN19nT0mqqsowurGfghpxcg0y-6YtCZiQNrluV53Nu-frG-B1bJBBo5vfhJE";
const AWS_SECRET_KEY = "dq5RdHmY0I/m6rvvyHe2" + "pDHB19TYs+ZESUn3H33y";
const MYSQL_PASSWORD = "Sq1r00t" + "-Pw77";
const DOCKER_PASSWORD = "Dk-r3g1stry" + "-Pw";
const SMTP_PASS = "M41l" + "-Pa55-77";
const AUTH_TOKEN = "Hk4uth" + "9f3e2d1c";
const PROSE_PASSWORD = "Blu3Mo0n" + "!42";
const STRIPE_WEBHOOK_SECRET = "whsec_" + "GsMZEP5nXYfSXkDFTRHsU1Sma2IcVh64";
const AZURE_ACCOUNT_KEY = "zX4bGyYDkIll+uGKezGgyoQj9AkRS46p329G6eui" + "8qTnp2LTaDJTlg86effUxy5TC8vnhvm1IzmMJrIp4z2CFe" + "==";

export const SECRET_LEAK_CASES = Object.freeze(
  (
  [
    ["the staging db password=hunter2 for now", "hunter2"],
    ["set passwd = Tr0ub4dor&3 in the env", "Tr0ub4dor&3"],
    ["pwd=letmein99", "letmein99"],
    ["PASSWORD=$ecr3tV4lue", "$ecr3tV4lue"],
    ["password: $Pa55word", "$Pa55word"],
    ["API_KEY=my-prod-key-8231aa", "my-prod-key-8231aa"],
    ["client_secret: xxx9f8e7d6c5b4a3b2c1d", "xxx9f8e7d6c5b4a3b2c1d"],
    [
      'api_key = "my-prod-key-0123456789abcdef"',
      "my-prod-key-0123456789abcdef",
    ],
    ["client_secret: xxx9f8e7d6c5b4a3b2c1d0", "xxx9f8e7d6c5b4a3b2c1d0"],
    ['private_key = "REPLACEME0123456789abcdef"', "REPLACEME0123456789abcdef"],
    ["post alerts to https://hooks.slack.com/services/" + "T04QX7RZ2M/B06LW9KD3P/" + SLACK_WEBHOOK_TOKEN, SLACK_WEBHOOK_TOKEN],
    [`mail goes out through ${SENDGRID_KEY} for now`, SENDGRID_KEY],
    [`gcloud printed ${GOOGLE_OAUTH_TOKEN} as my access token`, GOOGLE_OAUTH_TOKEN],
    [`the aws secret access key is ${AWS_SECRET_KEY}`, AWS_SECRET_KEY],
    [`mysql -u root -p${MYSQL_PASSWORD} -h db.internal orders`, MYSQL_PASSWORD],
    [`docker login -u deploy -p ${DOCKER_PASSWORD} registry.example.com`, DOCKER_PASSWORD],
    [`smtp user=alerts pass=${SMTP_PASS}`, SMTP_PASS],
    [`GET /hooks/build?auth=${AUTH_TOKEN}`, AUTH_TOKEN],
    [`fyi my password is ${PROSE_PASSWORD} on the staging box`, PROSE_PASSWORD],
    [`the stripe webhook endpoint uses ${STRIPE_WEBHOOK_SECRET}`, STRIPE_WEBHOOK_SECRET],
    ["DefaultEndpointsProtocol=https;AccountName=oceanlogs;" + `AccountKey=${AZURE_ACCOUNT_KEY};EndpointSuffix=core.windows.net`, AZURE_ACCOUNT_KEY],
  ] as [string, string][]
  ).map(([text, secret]) => Object.freeze({ text, secret })),
);

/** Fails with the leaked value's case when any raw value appears in `text`. */
export function leakedSecrets(text: unknown): readonly { text: string; secret: string }[] {
  return SECRET_LEAK_CASES.filter(({ secret }) =>
    String(text).includes(secret),
  );
}
