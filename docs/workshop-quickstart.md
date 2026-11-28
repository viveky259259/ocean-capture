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

Your host gives you the file `ocean-wake-0.1.0.tgz` (USB stick, shared folder or download link). In the folder where you saved it:

```bash
npm install -g ./ocean-wake-0.1.0.tgz
```

```bash
wake --version
```

It should print `0.1.0`.

## 2. Make something for an agent to change (1 minute)

Use any git repository of yours, or make a toy one:

```bash
mkdir wake-demo && cd wake-demo && git init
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
You can leave the agent open; Wake reads chats that are still running.

## 4. Capture and ask (30 seconds)

In a second terminal, in the same folder:

```bash
wake capture
```

```bash
wake why price.js:2
```

You should see the commit, the chat, and the sentence you typed in step 3. Then try:

```bash
wake search tax
```

```bash
wake list
```

Copy the `read:` line that `why` printed (it starts with `wake show`) to read that part of the chat.

## 5. Optional: capture on every commit

```bash
wake hook install
```

Undo it any time with `wake hook remove`.

## If something goes wrong

| You see | Do this |
| --- | --- |
| `wake: command not found` | Open a new terminal. If it still fails, run `npm prefix -g` and add that folder's `bin` (on Windows, the folder itself) to your PATH |
| `No chat of this repository was found` | The agent was started in another folder. Start it inside the repository, ask for a change, and run `wake capture` again. The message lists the folders Wake looked in |
| `No stored chat explains this` | The line was not written by a captured chat, or the commit was made more than an hour after the chat went quiet. Try `wake why price.js` for the whole file |
| `is not inside a git repository` | `cd` into your project, or run `git init` there |
| `has no line N` | Pick a line that exists in the committed file |

## Windows

- Use **PowerShell** or **Git Bash**. Install Git for Windows (https://git-scm.com/download/win) and Node LTS first.
- In step 2, PowerShell has no `printf` and `&&` needs PowerShell 7. Run these instead, one per line:

```powershell
mkdir wake-demo; cd wake-demo; git init
```

```powershell
Set-Content price.js "export function price(amount) {`n  return amount;`n}"
```

```powershell
git add -A; git commit -m "start"
```

- If PowerShell refuses to run `wake` ("running scripts is disabled"), call `wake.cmd` instead of `wake`.
- Paths can be written with either slash: `wake why src\price.js:2` works.
- Wake has not been tested on Windows yet. If a step fails, tell the host exactly what was printed.

## Linux

- The steps are the same as on macOS.
- If `npm install -g` fails with `EACCES`, do not use `sudo`. Install into your home folder instead:

```bash
npm install -g --prefix ~/.local ./ocean-wake-0.1.0.tgz
```

  and make sure `~/.local/bin` is on your PATH.
- Wake has not been tested on Linux yet.

## What Wake stored, and where

A folder named `.wake` inside your repository. Git ignores it (Wake added one line to `.git/info/exclude`), so it is
not committed and not pushed. It holds your chats with known secret shapes blanked; that blanking is a net, not a
guarantee, so treat the folder as private. To remove everything Wake did: `wake hook remove`, then delete `.wake`.
