# Capture

Keeps your coding-agent chats next to the commits and lines they produced, so you can later ask
**which chat changed this line, and why**.

```
$ capture why src/money.ts:2
src/money.ts:2
  commit 3f9c2ab  2026-11-28  Pat  "round refunds to the nearest paise"
    chat claude-5e6f7a8b9c (Claude Code), request 2, link: the chat ran this commit
    asked: "refunds should round to the nearest paise, not truncate"
    read:  capture show claude-5e6f7a8b9c 6-11
```

It needs git and Node, nothing else: no account, no server, no API key, no model, and no network
call anywhere. The owner named it Capture on 28 Nov 2026 (an earlier draft called it Wake). The package is
`ocean-capture`, and the command and the repository folder are both `capture`.

## Design (v0.1)

Capture is a new Ocean tool. It is not part of Ambient and does not depend on it or on Entire. It
borrows ideas from both.

### Taken from Ambient's agent history (MIT, same owner)

- `why FILE[:LINE]`: git decides which commit last changed the line (`git blame`, `git log --follow`),
  and the stored chat explains that commit. Git is the record of what happened; the chat is the explanation.
- A plain folder as the store, one file per chat, in one shape for every agent.
- Redaction before anything is written, with the user's home folder written as `~`. The pattern list
  in `src/redact.ts` is adapted from Ambient's `Redactor.swift`.
- Trimming: long tool output keeps its start and its end; the middle is counted and dropped.
- Evidence levels for tying a commit to a chat (below), instead of trusting timestamps alone.

### Taken from Entire (third party, MIT; ideas only, no code or text)

- Capture is tied to git: a git hook stores the chat when a commit is made, so a chat that is still
  running is captured, not only a finished one.
- One adapter per agent behind a small interface, so more agents can be added.
- Existing hooks are kept, and the tool can remove what it installed.
- Search runs over the raw chat text. A measurement on this team's own chats (26 Nov 2026) found the
  right chat at rank 1 for 11 of 25 questions from raw transcripts against 3 of 25 from distilled
  notes, so v0.1 stores and searches the chat itself and writes no summaries.

### Left out, and why

| Left out | Why |
| --- | --- |
| Accounts, login, a hosted search service, a team store (Ambient's S3 store, Entire's checkpoint remote) | A workshop attendee must get an answer in minutes with nothing to sign up for, and nothing should leave the laptop by default |
| A model: answer writing, summary cards, semantic search | No API key and no cost; raw-text search measured better than local distillation |
| Agent-side hooks (both references install hooks into the agent) | Reading the transcripts the agents already write needs no change to the agent and works for chats that happened before install |
| Checkpoints as git refs or a branch, rewind and resume | Capture explains code; it does not restore it. Git already does that |
| Needing an `origin` remote (Ambient names a repository by it) | A student's fresh `git init` has none. Capture keys everything to the local repository |
| macOS-only pieces (launch agents, Keychain, notifications) | Attendees bring Windows and Linux laptops |
| An HTML page per chat, pull-request comments | Not needed for the first answer |

### Storage format

Everything is under `.capture/` at the top of the repository (or the folder given with `--store`).
The first capture adds `/.capture/` to `.git/info/exclude`, so git ignores it without touching
`.gitignore`.

| File | What it holds |
| --- | --- |
| `sessions/<id>.json` | One chat: `events` (numbered; kind `user`, `assistant`, `thinking`, `tool`, `result` or `system`; text; the files a tool edited or read, relative to the repository), `requests` (each thing the person asked, and the events that followed it), `commits` (each linked commit with how it was linked, the request it belongs to, and the files and line ranges it changed), `evidence` (commit ids the chat's own `git commit` output printed) |
| `index.json` | Commit id to chats, file to chats that edited it, and a one-line summary of every chat. Rebuilt from the session files; safe to delete |
| `cache.json` | Which transcript files were already read. Safe to delete |
| `config.json` | Whether thinking and tool output are kept |

A chat's id is the agent's short name plus the last ten characters of the agent's own session id,
for example `claude-5e6f7a8b9c`. Every file is JSON with a `format` number.

**How a commit is tied to a chat.** Three levels, strongest first; `why` shows the level and hides a
weaker link when a stronger one exists for the same commit:

1. `commit-output`: the chat ran `git commit` and its output printed this commit's id.
2. `files`: the commit was made between the chat's start and 60 minutes after its last event
   (`--grace`), and it changes a file the chat edited before that commit: with its edit tool, or with a
   shell command whose text names the file (`>`, `>>`, `tee`, `sed -i`, `perl -i`, `cp`, `mv`, `rm`,
   `touch`, `git mv`, `git rm`). When the edit says what it added (an edit's new text, a heredoc, an
   `echo`), the commit must carry one of those lines, so a second chat that wrote the same file is not named.
3. `time`: the commit was made while the chat was running, and nothing else ties them. Weak: with
   two agents in one repository this can name the wrong chat.

A file a chat edited that no commit carries yet is still reported by `why`, as an uncommitted edit.

For one line, `why` names the request whose edit wrote that line (matched by the line's text, marked
"wrote this line"), not only the commit's request: one commit often carries several requests' edits.
The chat's other requests that edited the file are listed under it as earlier or later.

Each `capture` records the commits every branch points at. When `why` reaches a commit made after that,
it says so ("not seen by the last `capture`") instead of calling the line unexplained: run `capture`
again, or `capture hook install` so it runs after every commit. A commit fetched from elsewhere is reported
the same way until the next capture.

### Privacy model

- **Local by default.** The store is inside the repository, ignored by git, and Capture never opens a
  network connection. Nothing leaves the laptop unless you copy the folder or remove the ignore line yourself.
- **Read-only on the agents.** Capture only reads the transcripts the agents already keep in your home
  folder. It never edits them and changes no agent setting.
- **Redaction before writing.** Every string passes through the redactor at the one place that
  writes a chat to disk. It blanks API keys and tokens in their known shapes, private keys,
  authorization headers, JSON web tokens, passwords in URLs and after `curl -u`, `NAME_TOKEN=value`
  style assignments, credential-named JSON and config fields, and the whole content of any `.env`
  file a tool read or wrote. Your home folder is written as `~`.
- **Pattern redaction is a net, not a guarantee.** A secret in a shape Capture does not know is stored
  as it was. Treat `.capture/` like the transcripts it came from: private. Do not commit or share it
  without reading it.
- **Store less if you want.** `capture --no-thinking --no-tool-output` drops the agent's
  thinking and every tool's output before writing. The choice is remembered for later captures.

## Install

Requires Node 22.18 or later and git.

```bash
npm install -g ocean-capture
```

The package contains only compiled JavaScript and has no dependencies. Without access to the npm
registry, the same tarball is attached to each GitHub release:

```bash
npm install -g https://github.com/viveky259259/ocean-capture/releases/download/v0.1.0/ocean-capture-0.1.0.tgz
```

Building from source also works:

```bash
npm install && npm run build && npm link
```

## Use

```bash
cd your-repo
capture                      # read this repository's chats into .capture/ (any time, also mid-chat)
capture why src/money.ts:2      # the chat and commit behind one line
capture why src/money.ts        # ...or behind a whole file
capture search rounding refund  # find past requests by their words
capture show claude-5e6f7a8b9c 6-11   # read events 6 to 11 of a stored chat
capture list                    # every stored chat
capture hook install            # capture after every commit; `capture hook remove` undoes it
capture status                  # where the store is, what is in it, where it looks for chats
```

| Option | Meaning |
| --- | --- |
| `--json` | Machine-readable output (`why`, `search`, `show`, `list`, `capture`, `status`) |
| `--repo <path>` | Repository to work in (default: current folder) |
| `--store <path>` | Store folder (default: `.capture` in the repository; also `CAPTURE_STORE`) |
| `--since <days\|all>` | `capture`: only transcripts changed in the last N days (default 30) |
| `--agent <name>` | `capture`: only this agent (`claude-code`, `codex`); repeatable |
| `--no-thinking`, `--no-tool-output` | `capture`: drop agent thinking / tool output before writing (remembered) |
| `--grace <minutes>` | `capture`: how long after a chat's last event a commit can still be its (default 60) |
| `--limit <n>` | `search`, `why`, `list`: how many results (default 10) |
| `--full` | `show`: do not shorten long events |

Exit codes: `0` done, `1` nothing found (no chat explains the line, no search hit), `2` wrong usage,
`3` not a git repository or git failed, `4` the store is missing or unreadable. Every error says what to do next.

Where Capture looks for chats: Claude Code in `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`), Codex CLI in
`~/.codex/sessions` and `~/.codex/archived_sessions` (or `CODEX_HOME`). `CAPTURE_CLAUDE_HOME` and
`CAPTURE_CODEX_HOME` override both.

## Adding an agent

An adapter is one file in `src/adapters/` that implements `AgentAdapter` from `src/adapters/types.ts`:

- `discover(options)` lists that agent's transcript files (path, size, modified time, and the folder
  the chat ran in when that is cheap to know).
- `read(ref)` turns one file into a `RawChat`: the session id, the folder, and a flat list of events
  with kind, time, text, and for tool calls the files they edited or read.

Add it to the list in `src/adapters/index.ts` and write a fixture test like
`test/adapters.test.ts`. Everything after that (redaction, trimming, commit linking, the store) is shared.

## Measured, and not

Measured on one Mac on 28 Nov 2026 (Node 26.13, macOS, arm64):

- `npm run check`: typecheck, 22 tests, build, all passing.
- A real repository with heavy agent use: 399 transcripts looked at (211 Claude Code, 188 Codex CLI), 91 chats
  stored in 21 s on the first capture and 4 s on the next; 919 strings blanked by the redactor; the store was
  130 MB. `why` answered in 0.3 s and `search` in 2.3 s.
- A repository with no chats of its own, same Mac, 1,002 transcripts: 1 s.
- Installing the packed tarball into an empty prefix: under 1 s, no dependencies fetched.

Not measured, only reasoned: Windows and Linux behaviour (paths are compared without case on Windows and macOS,
and the hook is a `sh` script, which Git for Windows runs); Node 22.18 itself (the code uses nothing newer, but
it was run on Node 26 only); how often the redactor misses a secret.

## What does not work yet

See [docs/gaps.md](docs/gaps.md). The attendee steps are in [docs/workshop-quickstart.md](docs/workshop-quickstart.md).

## Develop

```bash
npm install
npm run check   # typecheck, tests against real temporary git repositories, build
```

Tests never read a real transcript: fixtures are written by hand in `test/helpers/`.
