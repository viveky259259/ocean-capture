# What does not work yet (v0.1)

Each line is a known gap, not a plan. "Measured" means it was seen in a run; "inferred" means it follows from the code.

## Capture

- **Only two agents.** Claude Code and Codex CLI. Cursor, OpenCode, Gemini CLI, Copilot CLI and others need an adapter each. (inferred)
- **Subagent chats are not read.** Claude Code keeps each subagent's transcript in `<session>/subagents/`; v0.1 reads only the main one, so an edit made by a subagent is not tied to a request. (inferred)
- **A chat started outside the repository is missed.** A chat belongs to a repository when it started in that repository's folder or one of its worktrees. Starting the agent in a parent folder and then working inside the repository is not picked up. (measured: the Crossing repository had no chats of its own for this reason)
- **Very large transcripts are skipped.** A Codex session over 256 MB on disk, or any transcript too large for one string in memory, is skipped with a warning. (measured: one 2.7 GB compressed session and one that passed Node's string limit)
- **Compressed Codex sessions need Node 22.15 or later.** Covered by the 22.18 minimum, but checked at run time anyway. (inferred)
- **Edits made by programs run through the shell are not seen as edits.** Capture reads the files a shell command names when it writes them (`>`, `>>`, `tee`, `sed -i`, `perl -i`, `cp`, `mv`, `rm`, `touch`, `git mv`, `git rm`), but a program that changes files itself (a code generator, a formatter, `flutter pub add`, `npm install`, a Python script) and a path built from a variable or a glob are not seen, so only the `commit-output` and `time` levels can tie such a commit to a chat. (measured on 9 Dec 2026: a Flutter chat that edited `pubspec.yaml` with `cat >>` and `printf >>` was tied only through another file before the shell parser)
- **The transcript formats are not a contract.** Both agents can change their on-disk shape in any release; an adapter then reads fewer events without an error. (inferred)

## Linking

- **Rewritten history loses links.** Links are by commit id. After `git commit --amend`, a rebase or a squash merge the new commit has a new id, and no trailer or note carries the link across. (measured: 8 of 19 commit ids printed in real chats no longer existed)
- **`files` links need a matching added line.** If a formatter rewrites every line the agent added before the commit, the commit falls back to a `time` link, or to none after the chat ended. (inferred)
- **`time` links are weak.** With several agents running in one repository at once, many chats are "running" at any commit. `why` lists at most three and counts the rest. (measured: 4,068 of 4,139 links in a busy repository were time-only)
- **A commit more than 60 minutes after the chat's last event is not linked**, unless the chat printed its id. `--grace` changes the window. (inferred)
- **Line ranges are stored but not yet used by `why`.** `why file:line` asks `git blame` for the commit and then looks the commit up; the stored ranges are there for a later version (for example "every chat that ever touched lines 10-20"). (inferred)

## Asking

- **`search` reads every stored chat on every query.** No inverted index. 2.3 s on a 130 MB store. (measured)
- **`search` is words only.** No stemming, no synonyms, no meaning: "rounding" does not find "round". (inferred)
- **No answer in sentences.** `why` and `search` point at the request and the events; reading them is up to the person. (by design for v0.1)

## Store and privacy

- **The store is large.** About 1.4 MB per chat on a repository with long chats, most of it tool calls and tool output. `--no-tool-output` cuts it. No pruning command yet. (measured)
- **Redaction is patterns only.** A secret in an unlisted shape is stored. There is no entropy check and no allow-list. (inferred)
- **`cache.json` holds the transcript files' full paths**, which include the home folder name. It holds no chat text. (measured)
- **No team store, no sync.** Sharing means removing the ignore line and committing `.capture/`, which nobody should do without reading it. (by design for v0.1)

## Install and platforms

- **Windows and Linux are untested.** (not measured)
- **The git hook stores the full path of the Node binary and of Capture.** Upgrading Node through a version manager that changes that path (Homebrew's versioned folder, nvm) breaks the hook silently: the commit still succeeds, capture stops. `capture hook install` again repairs it. (measured path, inferred failure)
- **A repository that keeps hooks in a committed folder (husky, lefthook with `core.hooksPath`) is refused** by `capture hook install`, with the line to add by hand. (inferred)
