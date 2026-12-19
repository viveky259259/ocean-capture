import assert from "node:assert/strict";
import test from "node:test";

import { shellWrites } from "../src/shell.ts";

const paths = (script: string): string[] => shellWrites(script).map((write) => write.path);

test("a heredoc or an echo into a file is an edit, with the lines it wrote", () => {
  assert.deepEqual(shellWrites("cat >> pubspec.yaml <<'EOF'\n  integration_test:\n    sdk: flutter\nEOF\nflutter pub get >/dev/null 2>&1"), [
    { path: "pubspec.yaml", added: ["integration_test:", "sdk: flutter"] },
  ]);
  assert.deepEqual(shellWrites("cat <<-EOF > lib/a.dart\n\tfinal total = 1234;\n\tEOF"), [{ path: "lib/a.dart", added: ["final total = 1234;"] }]);
  assert.deepEqual(shellWrites("printf 'flutter:\\n  uses-material-design: true\\n' >> pubspec.yaml && tail -6 pubspec.yaml"), [
    { path: "pubspec.yaml", added: ["flutter:", "uses-material-design: true"] },
  ]);
  assert.deepEqual(shellWrites("cd app && echo hello world > notes.txt"), [{ path: "app/notes.txt", added: ["hello world"] }]);
});

test("tee, sed -i, perl -i, cp, mv, rm, touch and git mv name the files they change", () => {
  assert.deepEqual(paths("sed -i '' 's/a/b/' src/x.ts src/y.ts"), ["src/x.ts", "src/y.ts"]);
  assert.deepEqual(paths("sed -i.bak -e 's/a/b/' z.ts"), ["z.ts"]);
  assert.deepEqual(paths("sed -E 's/a/b/' z.ts > out.ts"), ["out.ts"], "sed without -i only writes where it is redirected");
  assert.deepEqual(paths("perl -pi -e 's/x/y/' p.txt"), ["p.txt"]);
  assert.deepEqual(paths("echo a | tee -a log.txt out.txt >/dev/null"), ["log.txt", "out.txt"]);
  assert.deepEqual(paths("mv old.ts new.ts && cp a.txt b/c.txt && rm -rf build; touch .keep"), ["old.ts", "new.ts", "b/c.txt", "build", ".keep"]);
  assert.deepEqual(paths("git mv a.ts b.ts; git commit -m 'x > y'"), ["a.ts", "b.ts"]);
  assert.deepEqual(paths("npm test &> test.log; cmd 2>&1 > out.log"), ["test.log", "out.log"]);
});

test("nothing is guessed: variables, globs, descriptors, comments and quoted text name no file", () => {
  assert.deepEqual(paths('cd "$DIR" && echo hi > lost.txt'), [], "after a cd to an unknown folder, relative paths are unknown");
  assert.deepEqual(paths("echo $X > $Y; ls > *.txt"), []);
  assert.deepEqual(paths("ls 2> err.log; cmd >&2; cmd 2>&1 >/dev/null"), []);
  assert.deepEqual(paths("grep -c 'a>b' f.txt # > not.txt"), []);
  assert.deepEqual(paths("python3 - <<'EOF'\nopen('a.txt', 'w').write('x > y')\nEOF"), [], "a program that writes files itself is not seen");
  assert.deepEqual(paths("flutter pub add http"), []);
});

test("subshells, arithmetic, [[ ]] tests, patches and cp -t name no wrong file", () => {
  assert.deepEqual(shellWrites("(cd packages/web && npm run build) && echo 'built ok now' > status.txt"), [{ path: "status.txt", added: ["built ok now"] }], "a cd inside ( ) stays there");
  assert.deepEqual(paths("(cd web && echo hi > a.txt); echo hello > b.txt"), ["web/a.txt", "b.txt"]);
  assert.deepEqual(paths("(( n > 3 )) && echo ok; [[ $x > y ]] && echo ok"), []);
  assert.deepEqual(paths("apply_patch *** Begin Patch\n*** Update File: src/a.ts\n@@\n+const f = (x) => x + 1;\n+if (a > limit) go();\n*** End Patch"), [], "a patch's => and > are code");
  assert.deepEqual(paths("cp -t dest a.txt b.txt"), [], "with -t the sources come last; nothing is claimed");
});

test("~ is a guess in a live command, and the home folder in stored text", () => {
  assert.deepEqual(paths("echo hello there > ~/notes.txt"), [], "a live ~ is left to the shell");
  const stored = (script: string): string[] => shellWrites(script, { tildeIsHome: true }).map((write) => write.path);
  assert.deepEqual(stored("echo hello there > ~/repo/notes.txt"), ["~/repo/notes.txt"]);
  assert.deepEqual(stored("cd ~/repo && touch a.txt; cd ~ && touch b.txt"), ["~/repo/a.txt", "~/b.txt"]);
  assert.deepEqual(stored("cd sub && touch ~/repo/c.txt"), ["~/repo/c.txt"], "a path under ~ is not joined to the folder");
  assert.deepEqual(stored("touch ~other/x.txt ~/*.txt"), [], "~user and globs stay unknown");
});
