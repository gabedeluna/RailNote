# AGENTS.md — railnote install guide for AI agents

This file is written for Claude Code (or any agent) that has been asked to install railnote into the user's project. Follow it top to bottom. After each step, verify the check before moving on.

## What you're installing

Two pieces:

1. **The skill** — `skill/SKILL.md` in this repo. It teaches you (the agent) how to embed the three-line railnote integration into any HTML artifact you produce. It needs to live in a directory Claude Code reads as a skill source.
2. **The runtime** — `scripts/notes-server.mjs` plus `scripts/notes-runtime/` in this repo. These must live in the user's target project so the server can start there and serve runtime assets to the browser.

You should already be inside a clone of the railnote repo. The user's *target project* is the project they want to use railnote in — usually their current working directory before they invoked you, or a path they'll specify in step 1.

---

## Step 1 — Identify the target project

The target project is wherever the user will produce HTML artifacts that need notes overlays. It is NOT the railnote repo itself.

Ask the user: *Which project should I install railnote into?* If their answer is a path, treat that as the **target project root**. If they say "this one" or you have strong context that you were invoked from that project, use the current working directory.

**Check:** Confirm the target root with the user before proceeding. `cd <target>` does not actually have to happen in your shell — just remember the absolute path.

---

## Step 2 — Ask: skill scope

The skill can be installed at two scopes. Ask the user which they prefer.

- **User-level:** `~/.claude/skills/railnote/SKILL.md` — available in every project Claude Code touches on this machine. Best if the user expects to use railnote across multiple projects.
- **Project-level:** `<target-project>/.claude/skills/railnote/SKILL.md` — scoped to this project only. Best if the user wants it visible to teammates via the project's git history.

Use `AskUserQuestion` or a plain prompt:

> Where would you like the railnote skill installed?
> 1. User-level (`~/.claude/skills/railnote/`) — available across all your projects
> 2. Project-level (`<target>/.claude/skills/railnote/`) — scoped to this project

Record their answer as `<skill-install-dir>`.

---

## Step 3 — Install the skill

Create the directory and copy `skill/SKILL.md` from this repo into it as `SKILL.md`.

```bash
mkdir -p <skill-install-dir>
cp skill/SKILL.md <skill-install-dir>/SKILL.md
```

On Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force <skill-install-dir>
Copy-Item skill/SKILL.md <skill-install-dir>/SKILL.md
```

**Check:** `<skill-install-dir>/SKILL.md` exists and its first line is `---` (the start of the frontmatter).

---

## Step 4 — Install the runtime into the target project

Copy `scripts/notes-server.mjs` and the entire `scripts/notes-runtime/` folder into `<target-project>/scripts/`. If `<target-project>/scripts/` does not exist, create it.

```bash
mkdir -p <target-project>/scripts
cp scripts/notes-server.mjs <target-project>/scripts/
cp -r scripts/notes-runtime <target-project>/scripts/
```

PowerShell:

```powershell
New-Item -ItemType Directory -Force <target-project>/scripts
Copy-Item scripts/notes-server.mjs <target-project>/scripts/
Copy-Item -Recurse scripts/notes-runtime <target-project>/scripts/
```

**Check:** Confirm these three paths exist:
- `<target-project>/scripts/notes-server.mjs`
- `<target-project>/scripts/notes-runtime/runtime.js`
- `<target-project>/scripts/notes-runtime/runtime.css`

---

## Step 5 — Wire a package.json script (optional)

If `<target-project>/package.json` exists, add `"notes": "node scripts/notes-server.mjs"` to its `scripts` section. This gives the user `npm run notes` (or `pnpm notes`, `yarn notes`) as a shorthand.

Read the existing `package.json`, add the entry, write it back. Preserve all other fields exactly.

If `<target-project>/package.json` does not exist, **skip this step.** Don't create one — the user may be working in a non-Node project where `node scripts/notes-server.mjs` is the natural invocation.

**Check:** If you edited `package.json`, re-read it and confirm `"notes"` is present in `scripts` and the file is still valid JSON.

---

## Step 6 — Smoke test (this is the critical step)

Files copied successfully does NOT mean the install works. The user's first real experience is opening an HTML artifact. If the server isn't running or the runtime assets don't load, they see plain HTML and conclude the install failed.

Test it now:

1. **Start the server** in the target project:
   ```bash
   cd <target-project>
   node scripts/notes-server.mjs
   ```
   You should see `[railnote] listening at http://127.0.0.1:5599`. If you see `EADDRINUSE`, port 5599 is already in use — ask the user whether another railnote instance is running, or set `NOTES_PORT` and retry.

2. **Hit `/health`** from another terminal (or in the background):
   ```bash
   curl http://127.0.0.1:5599/health
   ```
   Expected response: `{"ok":true,"root":"<target-project absolute path>"}`. Verify the `root` field matches the user's target project — not the railnote repo. If it points at the wrong place, the script is being run from outside `<target-project>/scripts/`; fix the cwd and retry.

3. **Fetch a runtime asset:**
   ```bash
   curl -I http://127.0.0.1:5599/runtime.css
   ```
   Expected: HTTP 200 with `Content-Type: text/css; charset=utf-8`.

4. **Kill the server** (Ctrl-C).

If any of these fail, do NOT report the install as complete. Diagnose and fix before continuing.

---

## Step 7 — Report completion to the user

Tell the user:

> railnote is installed.
>
> - Skill: `<skill-install-dir>/SKILL.md`
> - Runtime: `<target-project>/scripts/notes-server.mjs` + `<target-project>/scripts/notes-runtime/`
>
> To use it:
> 1. Run `node scripts/notes-server.mjs` (or `npm run notes` if I wired the package.json) from `<target-project>` whenever you want to leave notes on an HTML artifact.
> 2. Ask me to *make this HTML commentable* or *use railnote* when you want me to produce a commentable artifact — I'll embed the three required lines.
>
> The server must be running before you open any commentable artifact. If you open one and see no right-margin rail, start the server and reload.

If you skipped the `package.json` wiring in step 5, mention it: "I didn't find a package.json so you'll run the server with `node scripts/notes-server.mjs` directly."

---

## Troubleshooting (for the agent's reference)

- **`/health` returns the wrong `root`:** The server resolves its project root from its own file location (`scripts/notes-server.mjs` → parent = project root). If the script wasn't copied into `<target-project>/scripts/`, the root will be wrong. Re-verify step 4. As a workaround, the user can set `RAILNOTE_ROOT=<absolute-path>` to force the root.
- **Port 5599 in use:** Tell the user, ask if they want a different port (set `NOTES_PORT=5600` or similar), and retry. If they have another railnote instance running, they may not need a new one.
- **Skill doesn't seem to activate when the user asks for a commentable HTML:** Verify the SKILL.md frontmatter is intact (no truncation, no encoding artifacts). The first line must be `---` and `name: railnote` must appear.
