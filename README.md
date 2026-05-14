# RailNote

Inline notes for any HTML artifact. Built for AI agents and humans.

> **Start the server before opening any artifact:** `node scripts/notes-server.mjs`. Without it, artifacts render as plain HTML with no notes UI.

## What it is

railnote is a tiny local HTTP server plus a small browser runtime. Drop **three lines** into any HTML file and it becomes commentable: click any paragraph or heading, leave a note in the right-margin rail, the note persists into the file.

```html
<link rel="stylesheet" href="http://127.0.0.1:5599/runtime.css">
<script src="http://127.0.0.1:5599/runtime.js" defer></script>
<script id="html-notes" type="application/json">{"version":1,"notes":[]}</script>
```

That's the entire integration per file. The server (running once, locally) carries every byte of overlay CSS and JavaScript.

## Why this exists — and why it matters for AI agents

If you've ever asked Claude Code (or another AI agent) to produce an HTML artifact for you to review, you know the workflow: the agent ships a one-shot HTML document. Leaving feedback means scrolling back to chat and pasting locations. Crude.

The natural fix is for the agent to embed a note-taking overlay in every artifact it produces. But a full overlay — CSS, JavaScript, drag handlers, persistence, conflict resolution — is thousands of tokens. If an agent ships ten artifacts over a session, that's tens of thousands of duplicated tokens.

railnote separates the overlay from the artifact. The server runs once on your machine; it serves the overlay code. Each artifact embeds **three lines** that point at the server. The agent's per-artifact cost collapses from "ship the entire overlay" to "ship three lines." That difference compounds across a long session.

The skill in this repo (`skill/SKILL.md`) teaches Claude Code that pattern. Install it once, and any time you ask Claude to make an HTML artifact commentable, it knows to use the three lines.

## Quick start (human)

1. Clone this repo:
   ```bash
   git clone https://github.com/gabedeluna/RailNote.git
   cd RailNote
   ```

2. Start the server:
   ```bash
   node scripts/notes-server.mjs
   ```
   You should see `[railnote] listening at http://127.0.0.1:5599`.

3. Open `examples/hello.html` in a browser. The easiest path: VS Code's Live Preview extension. Right-click `examples/hello.html` → "Show Preview". A right-margin rail appears with a starter note.

4. Click any paragraph in the example. A draft card appears in the rail. Type a note, hit Save (or Cmd/Ctrl+Enter). Refresh — your note persists.

If you don't see the rail: the server isn't running. Start it and reload.

## For AI agents (Claude Code, etc.)

Paste this repo's URL into Claude Code and say *install railnote in this project*. Claude will read [`AGENTS.md`](AGENTS.md) and walk through:

1. Asking where you want the skill installed (user-level or project-level).
2. Copying `skill/SKILL.md` to that location.
3. Copying `scripts/notes-server.mjs` and `scripts/notes-runtime/` into your project's `scripts/` folder.
4. Smoke-testing that the server starts and the runtime loads.

After install, any time you ask Claude to create an HTML doc you want to review, it'll embed the three lines automatically and you can leave notes inline.

## How notes are stored

Notes live inside the HTML file itself, inside a `<script id="html-notes" type="application/json">` block. Every write to the file rotates a snapshot of the previous state into `scripts/notes-runtime/.backups/`, keeping the last 20 per file. Nothing else in your file is touched.

## Hot reload pauses while you're writing a note

The server watches each commentable file's mtime and pushes a `reload` event to the open browser whenever the file changes — so an AI agent editing the artifact (or your editor format-on-save) refreshes the page automatically. **One exception:** if you have an unsaved draft card open or any text input focused, the reload is deferred and retried after you save, cancel, or stop typing for ~1.5 seconds. This keeps editor activity from wiping a draft mid-sentence. You'll see `[notes] reload deferred: …` in the browser console while a reload is parked. Saves you make from the rail's own UI never trigger a self-reload (the runtime sends a per-browser `clientId` and the server suppresses the echo back to that client).

## Endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `GET`  | `/health` | Server status + project root |
| `GET`  | `/runtime.js`, `/runtime.css` | Runtime assets served to the browser |
| `GET`  | `/notes?path=<rel>` | Read notes for a file |
| `PUT`  | `/notes` | Replace entire notes array (browser runtime only) |
| `POST` | `/notes/upsert` | **Merge** notes by id — use this from agents/scripts |
| `GET`  | `/notes/backups?path=<rel>` | List snapshots, newest first |
| `GET`  | `/reload-events?path=<rel>` | SSE stream — fires `reload` on file mtime change |

See [`skill/SKILL.md`](skill/SKILL.md) for the full programmatic-write contract (including why upsert vs PUT matters).

## Theming

Override `--notes-*` CSS variables in your artifact's `:root` to harmonize the overlay with your design:

```css
:root {
  --notes-accent: #ff6b6b;
  --notes-font-mono: "JetBrains Mono", monospace;
  --notes-rail-width: 360px;
}
```

Full token list in [`skill/SKILL.md`](skill/SKILL.md#optional-overrides).

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `NOTES_PORT` | `5599` | Server port |
| `RAILNOTE_ROOT` | parent of `scripts/` | Absolute path to use as project root (for non-standard layouts) |

## License

MIT — see [LICENSE](LICENSE).
