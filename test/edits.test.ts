import assert from "node:assert/strict";
import test from "node:test";

import { chatEdits } from "../src/capture.ts";
import type { StoredEvent, StoredSession } from "../src/store.ts";

function session(events: StoredEvent[]): StoredSession {
  return {
    format: 1,
    id: "test-0000000000",
    agent: "codex",
    sessionId: "s",
    title: null,
    branch: null,
    startedAt: "2026-12-09T10:00:00.000Z",
    endedAt: "2026-12-09T10:10:00.000Z",
    capturedAt: "2026-12-09T10:10:00.000Z",
    source: { path: "x", size: 0, mtimeMs: 0 },
    options: { thinking: true, toolOutput: true },
    redactions: 0,
    evidence: [],
    events,
    requests: [{ n: 1, event: 1, lastEvent: 1, at: "2026-12-09T10:00:00.000Z", text: "go", edited: [] }],
    commits: [],
  };
}

const at = "2026-12-09T10:01:00.000Z";

test("each file a shell command wrote gets only the lines written to it", () => {
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "Bash", text: "cat > a.md <<EOF\nhello there\nEOF\nrm b.md", files: [{ path: "a.md", how: "edit" }, { path: "b.md", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["a.md", ["hello there"]], ["b.md", []]]);
});

test("a patch run through the shell keeps its added lines", () => {
  const text = "apply_patch *** Begin Patch\n*** Update File: src/a.ts\n@@\n+const fresh = compute();\n*** End Patch";
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "shell", text, files: [{ path: "src/a.ts", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["src/a.ts", ["const fresh = compute();"]]]);
});

test("a stored command keeps its lines when the home folder was written as ~", () => {
  // Stored text is redacted: /Users/me/repo/src/a.ts is stored as ~/repo/src/a.ts.
  const text = "cat > ~/repo/src/a.ts <<EOF\nconst fresh = compute();\nEOF";
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "Bash", text, files: [{ path: "src/a.ts", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["src/a.ts", ["const fresh = compute();"]]]);
});

test("a cd into the home folder written as ~ still places the files after it", () => {
  const text = "cd ~/repo && echo 'const fresh = compute();' > src/a.ts";
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "Bash", text, files: [{ path: "src/a.ts", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["src/a.ts", ["const fresh = compute();"]]]);
});

test("a file gets the lines of its own write, not of another file whose path it ends with", () => {
  const text = "echo 'root index line' > index.ts\necho 'nested index line' > src/index.ts";
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "Bash", text, files: [{ path: "index.ts", how: "edit" }, { path: "src/index.ts", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["index.ts", ["root index line"]], ["src/index.ts", ["nested index line"]]]);
});

test("under ~, a file takes the closest write, not a deeper file with the same name", () => {
  const text = "echo 'root index line' > ~/repo/index.ts\necho 'nested index line' > ~/repo/src/index.ts";
  const edits = chatEdits(session([{ n: 1, at, kind: "tool", tool: "Bash", text, files: [{ path: "index.ts", how: "edit" }, { path: "src/index.ts", how: "edit" }] }]));
  assert.deepEqual(edits.map((edit) => [edit.path, edit.added]), [["index.ts", ["root index line"]], ["src/index.ts", ["nested index line"]]]);
});
