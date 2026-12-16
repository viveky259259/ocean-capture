// Copied unchanged, except for this header and two type annotations, from ocean-assurance commit e4f30448,
// fintech-review/test/fixtures/secret-leak-cases.mjs (ADR-0021). Every redaction point asserts all of them.
// The secrets that leaked past a redaction point (seam review of 7 Dec 2026), each with the raw
// value that must never be published, uploaded or sent to a model. Owner rule, 7 Dec 2026:
// secrets are redacted before anything leaves Ocean. Every redaction point asserts all of them.
//   chat:  #701 moved agent chat onto the /ocean ask redactor, whose code exemptions kept these.
//   ask:   a value that only started like a placeholder was kept.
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
  ] as [string, string][]
  ).map(([text, secret]) => Object.freeze({ text, secret })),
);

/** Fails with the leaked value's case when any raw value appears in `text`. */
export function leakedSecrets(text: unknown): readonly { text: string; secret: string }[] {
  return SECRET_LEAK_CASES.filter(({ secret }) =>
    String(text).includes(secret),
  );
}
