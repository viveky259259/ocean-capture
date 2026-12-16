import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createTestRepo, MONEY_JS, writeRepoFile, commitAll } from "./helpers/repo.ts";
import { fakeGh, writeStoredSession } from "./helpers/share.ts";

const PRELOAD = pathToFileURL(join(import.meta.dirname, "helpers", "no-network.ts")).href;
const HEAD = "a".repeat(40);

/**
 * README promise: no network unless you run `capture share`. Every other command runs with a preload that logs
 * any outgoing connection or fetch, and with a `gh` on PATH that logs being run.
 */
test("show, list, search, why, status and capture make no network or gh call; share does, as the control", (t) => {
  const repo = createTestRepo(t);
  writeRepoFile(repo.root, "src/money.js", MONEY_JS.replace("floor", "round"));
  commitAll(repo.root, "round", 10);
  writeStoredSession(repo.root, "claude-5e6f7a8b9c", "claude-code", [
    { at: "2026-12-07T10:00:00.000Z", kind: "user", text: "round the refunds" },
    { at: "2026-12-07T10:01:00.000Z", kind: "assistant", text: "Done." },
  ]);
  const gh = fakeGh(dirname(repo.root), "ocean/test", "44", 7, HEAD);
  const networkLog = join(dirname(repo.root), "network.log");
  writeFileSync(networkLog, "");
  const env = {
    PATH: `${gh.dir}${delimiter}${process.env["PATH"] ?? ""}`,
    NODE_OPTIONS: `--import=${PRELOAD}`,
    CAPTURE_TEST_NETWORK_LOG: networkLog,
    // A hub configured in the environment must not tempt any other command to use it.
    CAPTURE_HUB: "https://hub.example.test",
  };

  const commands = [["show", "claude-5e6f7a8b9c"], ["show", "claude-5e6f7a8b9c", "1-2"], ["list"], ["search", "refunds"], ["why", "src/money.js:2"], ["why", "src/money.js"], ["status"], ["capture"], ["hook", "status"]];
  for (const args of commands) {
    for (const json of [[], ["--json"]]) {
      const result = repo.run([...args, ...json], repo.root, { env });
      assert.ok(result.status === 0 || result.status === 1, `${args.join(" ")}: exit ${result.status} ${result.stderr}`);
    }
  }
  assert.equal(readFileSync(networkLog, "utf8"), "", "no connection or fetch was attempted");
  assert.deepEqual(gh.calls(), [], "gh was never run");

  // The control: the same preload and the same gh do see share's calls, so the empty logs above mean something.
  const shared = repo.run(["share", "claude-5e6f7a8b9c", "--pr", "7", "--github-repo", "ocean/test", "--yes"], repo.root, {
    env: { ...env, CAPTURE_AUTH_CLIENT_ID: "c", CAPTURE_AUTH_DEVICE_URL: "https://auth.example.test/device", CAPTURE_AUTH_TOKEN_URL: "https://auth.example.test/token" },
  });
  assert.notEqual(shared.status, 0);
  assert.equal(gh.calls().length, 2);
  assert.match(readFileSync(networkLog, "utf8"), /^fetch https:\/\/auth\.example\.test\/device$/m);
});
