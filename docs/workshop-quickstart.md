# Workshop quickstart: from nothing to your first `why`

Target: under 5 minutes. (The steps were checked piece by piece on macOS; the whole run has not yet been timed with a real attendee.) You need a laptop with a coding agent you already use (Claude Code or Codex CLI).
Nothing you do here leaves your laptop, and there is no account to create.

## 0. Check the two things you need (30 seconds)

```bash
node --version
```

```bash
git --version
```

Node must say `v22.18` or higher. If it is older or missing, install the current LTS from https://nodejs.org and open a new terminal.

## 1. Install (30 seconds)

```bash
npm install -g ocean-capture
```

No network in the room? Your host can hand you the file `ocean-capture-0.1.0.tgz` (from the GitHub release); in the folder where you saved it, run `npm install -g ./ocean-capture-0.1.0.tgz` instead.

```bash
capture --version
```

It should print `0.1.0`.

## 2. Make something for an agent to change (1 minute)

Use any git repository of yours, or make a toy one:

```bash
mkdir capture-demo && cd capture-demo && git init
```

```bash
printf 'export function price(amount) {\n  return amount;\n}\n' > price.js
```

```bash
git add -A && git commit -m "start"
```

## 3. Ask your agent for a change (2 minutes)

Start your agent **inside that folder** (`claude` or `codex`) and ask, in your own words:

> Add 18% tax to price() in price.js and commit it.

Wait for it to finish. If it did not commit, do it yourself: `git add -A && git commit -m "add tax"`.
You can leave the agent open; Capture reads chats that are still running.

## 4. Capture and ask (30 seconds)

In a second terminal, in the same folder:

```bash
capture
```

```bash
capture why price.js:2
```

You should see the commit, the chat, and the sentence you typed in step 3. Then try:

```bash
capture search tax
```

```bash
capture list
```

Copy the `read:` line that `why` printed (it starts with `capture show`) to read that part of the chat.

## 5. Optional: capture on every commit

```bash
capture hook install
```

Undo it any time with `capture hook remove`.

## If something goes wrong

| You see | Do this |
| --- | --- |
| `capture: command not found` | Open a new terminal. If it still fails, run `npm prefix -g` and add that folder's `bin` (on Windows, the folder itself) to your PATH |
| `No chat of this repository was found` | The agent was started in another folder. Start it inside the repository, ask for a change, and run `capture` again. The message lists the folders Capture looked in |
| `No stored chat explains this` | The line was not written by a captured chat, or the commit was made more than an hour after the chat went quiet. Try `capture why price.js` for the whole file |
| `is not inside a git repository` | `cd` into your project, or run `git init` there |
| `has no line N` | Pick a line that exists in the committed file |

## Windows

- Use **PowerShell** or **Git Bash**. Install Git for Windows (https://git-scm.com/download/win) and Node LTS first.
- In step 2, PowerShell has no `printf` and `&&` needs PowerShell 7. Run these instead, one per line:

```powershell
mkdir capture-demo; cd capture-demo; git init
```

```powershell
Set-Content price.js "export function price(amount) {`n  return amount;`n}"
```

```powershell
git add -A; git commit -m "start"
```

- If PowerShell refuses to run `capture` ("running scripts is disabled"), call `capture.cmd` instead.
- Paths can be written with either slash: `capture why src\price.js:2` works.
- Capture has not been tested on Windows yet. If a step fails, tell the host exactly what was printed.

## Linux

- The steps are the same as on macOS.
- If `npm install -g` fails with `EACCES`, do not use `sudo`. Install into your home folder instead:

```bash
npm install -g --prefix ~/.local ocean-capture
```

  and make sure `~/.local/bin` is on your PATH.
- Capture has not been tested on Linux yet.

## What Capture stored, and where

A folder named `.capture` inside your repository. Git ignores it (Capture added one line to `.git/info/exclude`), so it is
not committed and not pushed. It holds your chats with known secret shapes blanked; that blanking is a net, not a
guarantee, so treat the folder as private. To remove everything Capture did: `capture hook remove`, then delete `.capture`.
