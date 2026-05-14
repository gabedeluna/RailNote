---
name: railnote
description: "Use when creating any HTML artifact for the user to review with inline notes — phrases like 'make this HTML', 'render as HTML', 'create an HTML doc/artifact', 'I want to leave notes on this', or 'make this commentable'. Embeds the railnote inline-notes overlay (right-margin rail, click-anywhere-to-add, server-side persistence) via three boilerplate lines. Purely behavioral — design the artifact however you want; this skill imposes no aesthetic."
---

# railnote

railnote is a small local HTTP server (port 5599) that turns any HTML file into a commentable document. The user clicks any paragraph, list item, or heading; a card appears in a right-margin rail; the note persists into the file's `<script id="html-notes">` data block.

**Why this skill exists, and why it matters for token budget:** if every commentable HTML artifact you produced had to embed the full overlay UI — thousands of lines of CSS plus JavaScript — each artifact would cost thousands of tokens of boilerplate. railnote's server carries that overlay code once. Every artifact you produce only needs **three lines** that point at the server. The per-artifact cost drops to roughly zero. Use this skill whenever the user wants to review an HTML doc with inline notes.

## The three lines

To make any HTML artifact commentable, embed exactly **three lines**:

1. **Stylesheet** in `<head>`:
   ```html
   <link rel="stylesheet" href="http://127.0.0.1:5599/runtime.css">
   ```

2. **Runtime script** before `</body>`:
   ```html
   <script src="http://127.0.0.1:5599/runtime.js" defer></script>
   ```

3. **Notes data block** anywhere in the body (typically near the script tag):
   ```html
   <script id="html-notes" type="application/json">{"version":1,"notes":[]}</script>
   ```

That's the entire integration. The runtime auto-injects the rail, toolbar, drawer, click handlers, and persistence. It auto-detects annotatable elements (`p`, `li`, `h1`–`h6`, `blockquote`) inside `<main>` (falling back to `<body>` if no `<main>` exists).

## Prerequisite — the server must be running

The notes server must be running BEFORE the artifact is opened: `node scripts/notes-server.mjs` (binds to port 5599).

**Critical:** the runtime's CSS and JavaScript are served BY the server itself. If the server is not running when the artifact is opened on a cold load, the browser fetches nothing — the rail, toolbar, and drawer never appear. The user sees plain HTML. There is no "offline · retry" indicator in this case; that state only fires when the server dies AFTER `runtime.js` has already loaded.

**Recommended fallback for cold-load.** Include a visible banner in the artifact that the runtime CSS hides once it loads. When the server is down, the banner stays visible and tells the user exactly what to do:

```html
<div class="railnote-server-fallback" style="background:#fff3cd;border:1px solid #f0c674;color:#7a5c00;padding:12px 16px;border-radius:6px;margin-bottom:16px;font-family:system-ui;">
  ⚠️ railnote server isn't running. Run <code>node scripts/notes-server.mjs</code> and reload to enable inline notes.
</div>
```

The runtime CSS defines `.railnote-server-fallback { display: none !important; }` — so the banner is visible only when the stylesheet fails to load (i.e., when the server is down).

## Design freedom

The runtime imposes no fonts, colors, layout, or structure. Design the artifact however the task calls for.

## Optional overrides

**Theme the notes UI to harmonize with the artifact** — override `--notes-*` CSS variables in the artifact's `:root`:

```css
:root {
  --notes-accent: #ff6b6b;
  --notes-sage: #88c088;
  --notes-font-mono: "JetBrains Mono", monospace;
  --notes-rail-width: 320px;
}
```

Available tokens: `--notes-accent`, `--notes-accent-soft`, `--notes-sage`, `--notes-sage-active`, `--notes-danger`, `--notes-warn`, `--notes-bg-surface`, `--notes-bg-card-expanded`, `--notes-bg-button-ink`, `--notes-ink`, `--notes-ink-mute`, `--notes-rule`, `--notes-textarea-bg`, `--notes-font-mono`, `--notes-font-sans`, `--notes-rail-width`, `--notes-rail-offset`.

**Customize what's clickable** — body attributes:

```html
<body data-notes-content="#main-content"
      data-notes-selector="p, .annotation-target">
```

**Skip an element from annotation** — `data-no-notes` attribute on it or any ancestor.

**Layout your content for the rail** — the rail occupies ~280px on the right side of the viewport at widths ≥ 1000px. The wrong move is `margin: 0 auto` (centering a max-width column), because the wasted left margin forces the viewport to be much wider before the rail can fit, and the rail then floats inside that empty right gutter.

The right pattern is **left-align the content with a fixed left margin** and let the rail occupy the empty space to the right of the content column. **Do NOT add right padding to your content** — that shrinks the content's effective width whenever the rail shows, which is jarring. Content width should stay constant; the rail just uses whatever space is to the right.

```css
body { margin: 0; }
.page {
  max-width: 760px;
  margin: 80px 0 120px 80px;       /* top, right=0, bottom, left=80 — NOT auto */
  padding: 0 36px 0 0;             /* internal padding only — content width is fixed */
}
```

The rail's runtime positions itself 24px past `.page`'s right edge (here, at left+max-width = 840px). At viewport widths ≥ ~1144px (= 80 + 760 + 24 + 280) the rail fits cleanly past the content. Between 1000–1144px the rail clamps to fit and may slightly overlap the content's right edge — preferable to disappearing. Below 1000px the rail hides entirely; a right-edge **ghost rail** (a thin minimap with one tick per note, click to jump) and the bottom-right drawer take over. The drawer's toggle gains a `↔ widen for rail` hint so the user knows the full rail is available at wider widths.

Pick your `max-width` and `margin-left` with the rail width in mind: `viewport_for_clean_rail = margin-left + max-width + 24 + 280`. If you want the rail to fit without overlap at 1200px viewports, set `margin-left: 80px` and `max-width: 800px` (80 + 800 + 24 + 280 = 1184px, clean above that).

## Debug overlay

If notes ever look misaligned with their anchor elements, press **Alt+D** in the browser (or append `#notes-debug` to the URL) to reveal the debug overlay:

- **Magenta** outlines + labels mark each annotatable element's top edge and `data-note-anchor` id
- **Cyan** outlines + labels mark each card's set/actual position
- **Green** outline shows the rail's containing block and its document Y
- **Horizontal dashed guides** span the viewport at the rail's, anchor's, and card's top Y so misalignment is visible at a glance
- The browser console gets per-card diagnostic logs (anchor Y vs card Y vs delta)

Toggle off the same way (Alt+D), or remove the `#notes-debug` hash. State persists across reloads via `sessionStorage` so any auto-reload from the file watcher doesn't lose the overlay.

## Cross-document links

If the user serves files via VS Code Live Preview (or any static HTTP server) from the project root, **relative `<a href="…">` links between HTML files just work** — the user can click and the target opens in the same tab. Lean on this rather than copy-pasting paths or describing where to find a file:

```html
<!-- Inside an artifact at docs/some-feature.html -->
<a href="../mockups/some-feature-mockup.html">See the mockup</a>
<a href="./sibling-feature.html#section-id">Sibling spec, deep-linked</a>
```

Hash fragments work for in-page anchors (any element with `id="…"`). Use this to deep-link to specific sections.

**Style the link class to match the artifact** — don't rely on browser-default underlined-blue. Define a small CSS class for any link type you reference repeatedly so the references read as part of the design system, not as foreign chrome. Example:

```css
a.doc-ref {
  color: var(--accent-soft);
  text-decoration: underline dotted var(--accent);
  text-underline-offset: 3px;
}
a.doc-ref::before {
  content: "↗ ";
  font-family: monospace;
  font-size: 0.85em;
  color: var(--accent);
}
```

## Writing notes — choose the right endpoint

The notes-server exposes two write endpoints with DIFFERENT semantics. **Picking the wrong one will silently destroy the user's other notes.** This is not theoretical; it has happened.

### `POST /notes/upsert` — merge (USE THIS for any agent / CLI / script write)

Body: `{path, upsert?: Note[], delete?: string[]}`. Server reads the current array, merges your upserts in by `id` (existing id → replace fields; new id → append), removes any ids in `delete`, and writes the result. Notes you don't mention are LEFT INTACT.

```bash
curl -s -X POST http://127.0.0.1:5599/notes/upsert \
  -H "Content-Type: application/json" \
  -d '{"path":"<rel-path>","upsert":[{"id":"n_my_note","anchor":"...","label":"...","body":"..."}]}'
```

**This is the only safe endpoint when writing notes programmatically.** The user almost always has other notes in the file — your task is rarely to replace the entire list.

### `PUT /notes` — full replacement

Body: `{path, notes: [...]}`. Server replaces the entire array with what you send. The browser runtime uses this because it holds the canonical in-memory state and owns every interactive mutation. **Do not use this from an agent or script unless you have explicitly fetched the current array, modified it, and are putting back the complete intended state.** `POST /notes` is a transitional alias for PUT; treat it as equally dangerous.

## Addressing notes ("address my notes" / "check my notes")

1. **Fetch** — `curl -s "http://127.0.0.1:5599/notes?path=<rel-path>"` to read the notes JSON. The `path` is the artifact's path relative to the project root.

2. **Address each open note** — make whatever code/spec edits are needed. **Edits are NOT scoped to the note's anchor element** — touch any file or section needed to address the concern. The anchor records *where the user raised it*, not where you're allowed to edit.

3. **Wrap added content** in `<span class="claude-change" data-source-note="<note-id>">...</span>` so the user can click the note's rail card to see exactly what changed. Wrap inline text or short blocks; for multi-paragraph additions, wrap each paragraph individually. (Class name kept as `claude-change` for backward compatibility — it works for any AI agent.)

4. **Mark each addressed note via upsert** — send ONLY the notes you're touching, with `status: "addressed"` and `addressedAt: <iso-timestamp>`. The server merges them in; sibling notes are preserved.
   ```bash
   curl -s -X POST http://127.0.0.1:5599/notes/upsert \
     -H "Content-Type: application/json" \
     -d '{"path":"<rel-path>","upsert":[
       {"id":"<existing-note-id>","status":"addressed","addressedAt":"<iso>"}
     ]}'
   ```
   The upsert merges by id — you only need to send the fields you're changing.

5. **Summarize** what changed and where, with note-ID references so the user can click through.

## Recovering from accidental overwrites

Every write rotates a snapshot of the prior notes array into `scripts/notes-runtime/.backups/`. The last 20 per file are kept. To recover:

```bash
# 1. List backups for the affected file — newest first, each entry inlines its `prior` notes JSON.
curl -s "http://127.0.0.1:5599/notes/backups?path=<rel-path>"

# 2. Pick the backup entry you want (the one BEFORE the bad write).
#    Extract its `prior` field and PUT it back as the canonical array.
curl -s -X PUT http://127.0.0.1:5599/notes \
  -H "Content-Type: application/json" \
  -d '{"path":"<rel-path>","notes":[<the chosen prior.notes array>]}'
```

## Server endpoints

- `GET  /health` → `{ ok, root }` — server status + project root.
- `GET  /runtime.js`, `GET /runtime.css` — embedded runtime assets.
- `GET  /notes?path=<rel>` → `{ version, lastSaved, notes, purgedHighlights }` — fetch.
- `PUT  /notes`  body `{path, notes}` → full replace. Browser runtime only.
- `POST /notes`  → transitional alias for PUT; do not use from agents.
- `POST /notes/upsert` body `{path, upsert?, delete?}` → merge. **Use this from agents.**
- `GET  /notes/backups?path=<rel>` → list backup snapshots, newest first, with inlined prior state.
- `GET  /reload-events?path=<rel>` → SSE stream emitting `reload` events when the file mtime changes (used by `runtime.js`).

The server writes only to the `<script id="html-notes" type="application/json">` block in the artifact; spec content is never modified by the server.
