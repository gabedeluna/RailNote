#!/usr/bin/env node
/**
 * railnote — companion HTTP server for the inline-notes overlay.
 *
 * Each annotated HTML file carries a `<script id="html-notes" type="application/json">`
 * block. This server reads / writes only that block. It cannot touch markup
 * outside the block, and it refuses any path that escapes the project root or
 * doesn't end in `.html`.
 *
 * Routes:
 *   GET  /health                          → { ok, root }
 *   GET  /notes?path=<rel>                → { version, notes, lastSaved, purgedHighlights }
 *
 *   PUT  /notes        { path, notes,
 *                        clientId? }      → replace entire notes array (browser
 *                                            runtime uses this; it owns the
 *                                            canonical in-memory state).
 *                                            `clientId` lets the server suppress
 *                                            the SSE reload echo for that one
 *                                            browser, so a save doesn't bounce
 *                                            back as a reload that wipes drafts.
 *   POST /notes        { path, notes }    → ALIAS for PUT /notes (transition).
 *                                            Prefer PUT going forward.
 *   POST /notes/upsert { path,
 *                       upsert?: Note[],
 *                       delete?:  string[] } → merge into existing array — for
 *                                              programmatic callers (CLI / agents)
 *                                              that must NOT clobber sibling notes.
 *
 *   GET  /notes/backups?path=<rel>        → list backup snapshots, newest first.
 *                                            Each entry inlines its notes JSON so
 *                                            recovery is a single PUT away.
 *
 *   GET  /reload-events?path=<rel>&clientId=<id>
 *                                         → SSE stream: emits `reload` whenever
 *                                            the host file's mtime changes. The
 *                                            `clientId` is matched against the
 *                                            same id sent on PUT /notes so the
 *                                            server can skip echoing a browser's
 *                                            own save back at it.
 *
 * Backups: every successful write rotates a snapshot of the PRIOR notes block
 * into `scripts/notes-runtime/.backups/<sanitized-path>-<iso>.json`, keeping
 * the last MAX_BACKUPS_PER_FILE. Recoverable via the list endpoint + PUT.
 *
 * Run:
 *   node scripts/notes-server.mjs        (port 5599, project root = repo root)
 *
 * Env overrides:
 *   NOTES_PORT      — port to bind (default 5599)
 *   RAILNOTE_ROOT   — absolute path to use as project root (default: parent of this script)
 */

import { createServer } from 'node:http';
import { readFile, writeFile, stat, mkdir, readdir, unlink } from 'node:fs/promises';
import { watch as fsWatch } from 'node:fs';
import { resolve, relative, sep, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.NOTES_PORT) || 5599;

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = process.env.RAILNOTE_ROOT
  ? resolve(process.env.RAILNOTE_ROOT)
  : resolve(__dirname, '..');
const RUNTIME_DIR = resolve(__dirname, 'notes-runtime');
const BACKUP_DIR = resolve(RUNTIME_DIR, '.backups');
const MAX_BACKUPS_PER_FILE = 20;

const NOTES_BLOCK_RE = /(<script id="html-notes" type="application\/json">)([\s\S]*?)(<\/script>)/;

// ─── Live reload (SSE) ────────────────────────────────────────────────────
//
// We watch the PARENT DIRECTORY of each subscribed file (not the file itself).
// Reason: atomic-rename writes (write-to-tmp + rename-over) break file-level
// `fs.watch` on Windows — the watch fires once for the original inode then
// goes silent because the file's underlying handle is gone. Directory
// watching with a basename filter catches both in-place writes and
// rename-over writes uniformly.
//
// State:
//   sseClientsByFile : absPath → Set<ServerResponse>  active SSE clients
//   dirWatchers      : absDir  → { watcher, refCount } shared watcher per dir
//   debounceTimers   : absPath → Timeout              coalesces rapid events
//   selfWriteSuppressionsByFile : absPath → Map<clientId, { until, remaining }>
const sseClientsByFile = new Map();
const dirWatchers = new Map();
const debounceTimers = new Map();
const selfWriteSuppressionsByFile = new Map();
const FS_DEBOUNCE_MS = 120;
const SSE_HEARTBEAT_MS = 25_000;
const SELF_WRITE_SUPPRESS_MS = 10_000;
const SELF_WRITE_SUPPRESS_EVENTS = 3;

// fs.watch alone is not enough on Windows. Editor tools that write from WSL
// via the `/mnt/c/...` mapping update the file's mtime on the Windows side
// but the Windows kernel does NOT fire ReadDirectoryChangesW notifications
// across the WSL boundary, so `fs.watch` is blind to them. We compensate
// with mtime polling. Polling every ~600ms is essentially free for a handful
// of small files and guarantees external writes (WSL / network drive / SMB)
// still trigger a reload.
const POLL_INTERVAL_MS = 600;
const lastMtimeByFile = new Map(); // absPath → ms
let pollTimer = null;

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders() });
  res.end(JSON.stringify(body));
}

/**
 * Resolve a client-supplied path against the project root. Refuses:
 *   - paths that escape the root via `..`
 *   - paths that don't end in `.html`
 *   - paths to files that don't exist
 * Accepts both POSIX and Windows separators in the input.
 */
async function safeResolve(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('path required');
  }
  // Normalize: strip leading slashes, decode URI components, replace `\` with `/`.
  const cleaned = decodeURIComponent(rawPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const abs = resolve(PROJECT_ROOT, cleaned);
  const rel = relative(PROJECT_ROOT, abs);
  if (rel.startsWith('..' + sep) || rel === '..' || rel.startsWith('../')) {
    throw new Error('path escapes project root');
  }
  if (!/\.html?$/i.test(abs)) {
    throw new Error('only .html files allowed');
  }
  // Existence check (read path):
  try {
    const s = await stat(abs);
    if (!s.isFile()) throw new Error('not a file');
  } catch {
    throw new Error('file not found: ' + rel);
  }
  return abs;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function normalizeClientId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || !/^[a-zA-Z0-9_.:-]+$/.test(trimmed)) return null;
  return trimmed;
}

function suppressSelfWriteReload(absPath, clientId) {
  const normalized = normalizeClientId(clientId);
  if (!normalized) return;
  let suppressions = selfWriteSuppressionsByFile.get(absPath);
  if (!suppressions) {
    suppressions = new Map();
    selfWriteSuppressionsByFile.set(absPath, suppressions);
  }
  suppressions.set(normalized, {
    until: Date.now() + SELF_WRITE_SUPPRESS_MS,
    remaining: SELF_WRITE_SUPPRESS_EVENTS,
  });
}

async function handleGetNotes(url, res) {
  let abs;
  try {
    abs = await safeResolve(url.searchParams.get('path'));
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  const text = await readFile(abs, 'utf8');
  const match = text.match(NOTES_BLOCK_RE);
  if (!match) return send(res, 200, { version: 1, notes: [] });
  let data;
  try {
    data = JSON.parse((match[2] || '').trim() || '{"notes":[]}');
  } catch {
    data = { version: 1, notes: [] };
  }
  return send(res, 200, {
    version: data.version || 1,
    lastSaved: data.lastSaved || null,
    notes: Array.isArray(data.notes) ? data.notes : [],
    purgedHighlights: Array.isArray(data.purgedHighlights) ? data.purgedHighlights : [],
  });
}

// ─── Backups ──────────────────────────────────────────────────────────────
// Every successful write rotates a snapshot of the PRIOR notes block into
// `.backups/<sanitized-path>-<iso>.json`. Keeps the last MAX_BACKUPS_PER_FILE
// per source file. The backup file's name encodes both source path and
// timestamp so listing is a simple readdir + filter — no sidecar index.

function backupSlug(relPath) {
  // Replace path separators + chars that would confuse the filesystem.
  // Drop the .html suffix so the backup name is `…page-<iso>.json`, not
  // `…page.html-<iso>.json`.
  return relPath
    .replace(/\\/g, '/')
    .replace(/\.html?$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '__');
}

function backupTimestampForName() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function ensureBackupDir() {
  await mkdir(BACKUP_DIR, { recursive: true });
}

async function writeBackup(relPath, priorNotesData) {
  await ensureBackupDir();
  const slug = backupSlug(relPath);
  const stamp = backupTimestampForName();
  const filename = `${slug}-${stamp}.json`;
  const target = resolve(BACKUP_DIR, filename);
  const payload = {
    sourcePath: relPath,
    savedAt: new Date().toISOString(),
    prior: priorNotesData,
  };
  await writeFile(target, JSON.stringify(payload, null, 2), 'utf8');
  await pruneBackupsForSlug(slug);
}

async function pruneBackupsForSlug(slug) {
  let entries;
  try {
    entries = await readdir(BACKUP_DIR);
  } catch {
    return;
  }
  const matches = entries
    .filter((name) => name.startsWith(slug + '-') && name.endsWith('.json'))
    .sort(); // ISO timestamps sort lexically as chronologically.
  const excess = matches.length - MAX_BACKUPS_PER_FILE;
  if (excess <= 0) return;
  const toDelete = matches.slice(0, excess);
  await Promise.all(
    toDelete.map((name) => unlink(resolve(BACKUP_DIR, name)).catch(() => {})),
  );
}

// ─── Shared write helpers ────────────────────────────────────────────────

/**
 * Read the current notes block as structured data. Returns the parsed JSON
 * with safe defaults applied. Throws if the notes block is missing — the
 * host file is required to declare a `<script id="html-notes">` block.
 */
async function readNotesBlock(abs) {
  const text = await readFile(abs, 'utf8');
  const match = text.match(NOTES_BLOCK_RE);
  if (!match) {
    const err = new Error(
      'no <script id="html-notes" type="application/json"> block found in file',
    );
    err.statusCode = 400;
    throw err;
  }
  let data;
  try {
    data = JSON.parse((match[2] || '').trim() || '{"notes":[]}');
  } catch {
    data = { version: 1, notes: [] };
  }
  return {
    fileText: text,
    version: data.version || 1,
    lastSaved: data.lastSaved || null,
    notes: Array.isArray(data.notes) ? data.notes : [],
    purgedHighlights: Array.isArray(data.purgedHighlights) ? data.purgedHighlights : [],
  };
}

/**
 * Atomically replace the notes block. Writes a backup of the PRIOR notes
 * snapshot before mutating the file. `notes` is the FULL post-state array.
 */
async function commitNotesBlock(abs, relPath, current, nextNotes, opts) {
  const prior = {
    version: current.version,
    lastSaved: current.lastSaved,
    notes: current.notes,
  };
  if (current.purgedHighlights.length) prior.purgedHighlights = current.purgedHighlights;
  await writeBackup(relPath, prior);

  const payload = {
    version: 1,
    lastSaved: new Date().toISOString(),
    notes: nextNotes,
  };
  if (opts && Array.isArray(opts.purgedHighlights)) {
    payload.purgedHighlights = opts.purgedHighlights;
  }
  const json = JSON.stringify(payload, null, 2);
  const updated = current.fileText.replace(NOTES_BLOCK_RE, `$1\n${json}\n  $3`);
  await writeFile(abs, updated, 'utf8');
  return payload;
}

// ─── Route handlers: write paths ─────────────────────────────────────────

/**
 * PUT /notes (and its POST alias) — full-replacement semantics. The body's
 * `notes` array becomes the new canonical array, replacing whatever's there.
 * Browser runtime uses this — it holds the in-memory canonical state and
 * owns every interactive mutation.
 *
 * `clientId` (optional): when provided, the server suppresses the next few
 * SSE `reload` events to that specific client so the browser doesn't bounce
 * its own save back as a reload. Suppression is bounded by time and event
 * count so unrelated edits aren't hidden indefinitely.
 *
 * Use this from agents / CLIs ONLY when you intend to wipe sibling notes.
 * For per-note adds / edits / deletes, use POST /notes/upsert instead.
 */
async function handlePutNotes(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { error: 'invalid JSON body' });
  }
  if (!body || !Array.isArray(body.notes)) {
    return send(res, 400, { error: 'expected { path, notes: [] }' });
  }
  let abs;
  try {
    abs = await safeResolve(body.path);
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  const relPath = relative(PROJECT_ROOT, abs).replace(/\\/g, '/');
  const clientId = normalizeClientId(body.clientId);

  let current;
  try {
    current = await readNotesBlock(abs);
  } catch (e) {
    return send(res, e.statusCode || 500, { error: e.message });
  }

  try {
    suppressSelfWriteReload(abs, clientId);
    const payload = await commitNotesBlock(abs, relPath, current, body.notes, {
      purgedHighlights: body.purgedHighlights,
    });
    suppressSelfWriteReload(abs, clientId);
    return send(res, 200, {
      ok: true,
      lastSaved: payload.lastSaved,
      count: body.notes.length,
    });
  } catch (e) {
    return send(res, 500, { error: 'write failed: ' + e.message });
  }
}

/**
 * POST /notes/upsert — merge semantics. The body's `upsert` array is matched
 * against the existing notes by id; same-id notes are REPLACED (shallow), new
 * ids are APPENDED. `delete` removes by id. Existing notes whose ids appear in
 * NEITHER list are LEFT INTACT — that's the whole point of this endpoint.
 *
 * Use this from any non-browser writer (CLI, agent, script). Never POST a
 * full array here; that's PUT /notes' job.
 */
async function handleUpsertNotes(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { error: 'invalid JSON body' });
  }
  if (!body || (!Array.isArray(body.upsert) && !Array.isArray(body.delete))) {
    return send(res, 400, {
      error: 'expected { path, upsert?: Note[], delete?: string[] } — at least one of upsert/delete required',
    });
  }
  const upserts = Array.isArray(body.upsert) ? body.upsert : [];
  const deletes = Array.isArray(body.delete) ? body.delete : [];

  // Validate upsert shape — every upsert note MUST carry an id.
  for (const n of upserts) {
    if (!n || typeof n !== 'object' || typeof n.id !== 'string' || !n.id) {
      return send(res, 400, { error: 'every upsert note must include a string id' });
    }
  }

  let abs;
  try {
    abs = await safeResolve(body.path);
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  const relPath = relative(PROJECT_ROOT, abs).replace(/\\/g, '/');

  let current;
  try {
    current = await readNotesBlock(abs);
  } catch (e) {
    return send(res, e.statusCode || 500, { error: e.message });
  }

  const now = new Date().toISOString();
  const byId = new Map(current.notes.map((n) => [n.id, n]));
  for (const incoming of upserts) {
    const existing = byId.get(incoming.id);
    if (existing) {
      // Merge: incoming wins per-field; preserve createdAt from existing
      // unless caller explicitly overrides it.
      byId.set(incoming.id, {
        ...existing,
        ...incoming,
        createdAt: incoming.createdAt || existing.createdAt || now,
        updatedAt: incoming.updatedAt || now,
      });
    } else {
      byId.set(incoming.id, {
        createdAt: now,
        updatedAt: now,
        ...incoming,
      });
    }
  }
  for (const id of deletes) {
    byId.delete(id);
  }
  const nextNotes = Array.from(byId.values());

  try {
    const payload = await commitNotesBlock(abs, relPath, current, nextNotes);
    return send(res, 200, {
      ok: true,
      lastSaved: payload.lastSaved,
      count: nextNotes.length,
      upserted: upserts.length,
      deleted: deletes.length,
    });
  } catch (e) {
    return send(res, 500, { error: 'write failed: ' + e.message });
  }
}

/**
 * GET /notes/backups?path=<rel> — list snapshots for a source file, newest
 * first. Each entry inlines its `prior` notes JSON, so recovery is a single
 * PUT /notes away.
 */
async function handleListBackups(url, res) {
  let abs;
  try {
    abs = await safeResolve(url.searchParams.get('path'));
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  const relPath = relative(PROJECT_ROOT, abs).replace(/\\/g, '/');
  const slug = backupSlug(relPath);

  let entries;
  try {
    entries = await readdir(BACKUP_DIR);
  } catch {
    return send(res, 200, { path: relPath, backups: [] });
  }
  const matches = entries
    .filter((name) => name.startsWith(slug + '-') && name.endsWith('.json'))
    .sort()
    .reverse(); // newest first

  const backups = [];
  for (const name of matches) {
    try {
      const raw = await readFile(resolve(BACKUP_DIR, name), 'utf8');
      const parsed = JSON.parse(raw);
      backups.push({
        file: name,
        savedAt: parsed.savedAt,
        notesCount: Array.isArray(parsed.prior?.notes) ? parsed.prior.notes.length : 0,
        prior: parsed.prior,
      });
    } catch {
      // Skip unreadable / corrupt backups silently.
    }
  }
  return send(res, 200, { path: relPath, backups });
}

function broadcastReload(absPath) {
  const clients = sseClientsByFile.get(absPath);
  if (!clients || clients.size === 0) return;
  const payload = `event: reload\ndata: ${JSON.stringify({ mtime: new Date().toISOString() })}\n\n`;
  const now = Date.now();
  const suppressions = selfWriteSuppressionsByFile.get(absPath);
  for (const res of clients) {
    const clientId = res.notesClientId;
    const suppression = clientId && suppressions ? suppressions.get(clientId) : null;
    // Skip this client if it has an active suppression: a recent PUT from
    // this same browser is being echoed back. Bounded by time and event
    // count so unrelated subsequent edits still propagate.
    if (suppression && suppression.until > now && suppression.remaining > 0) {
      suppression.remaining -= 1;
      if (suppression.remaining <= 0) suppressions.delete(clientId);
      continue;
    }
    if (suppression) suppressions.delete(clientId);
    try {
      res.write(payload);
    } catch {
      // Dead client; cleanup happens on req close.
    }
  }
  if (suppressions && suppressions.size === 0) selfWriteSuppressionsByFile.delete(absPath);
}

function scheduleBroadcast(absPath) {
  if (debounceTimers.has(absPath)) {
    clearTimeout(debounceTimers.get(absPath));
  }
  const timer = setTimeout(() => {
    debounceTimers.delete(absPath);
    broadcastReload(absPath);
  }, FS_DEBOUNCE_MS);
  debounceTimers.set(absPath, timer);
}

function ensureDirWatcher(absPath) {
  const dir = dirname(absPath);
  const target = basename(absPath);

  const existing = dirWatchers.get(dir);
  if (existing) {
    existing.refCount += 1;
    return;
  }

  let watcher;
  try {
    watcher = fsWatch(dir, { persistent: false }, (eventType, filename) => {
      if (!filename) return;
      // On Windows `filename` is the basename; match exactly. We treat both
      // `change` and `rename` as content-write signals — atomic-rename writes
      // surface as `rename` on the basename without the file disappearing.
      if (filename === target) {
        scheduleBroadcast(absPath);
      }
    });
    watcher.on('error', (err) => {
      console.warn('[railnote] dir watcher error', dir, err.message);
    });
  } catch (err) {
    console.warn('[railnote] failed to watch dir', dir, err.message);
    return;
  }

  dirWatchers.set(dir, { watcher, refCount: 1 });
}

function releaseDirWatcher(absPath) {
  const dir = dirname(absPath);
  const entry = dirWatchers.get(dir);
  if (!entry) return;
  entry.refCount -= 1;
  if (entry.refCount <= 0) {
    try { entry.watcher.close(); } catch { /* noop */ }
    dirWatchers.delete(dir);
  }
}

async function pollAllSubscribed() {
  // Stat every file with at least one subscriber; if mtime changed, fire.
  // We stat the files serially (Promise.all would also be fine; this is
  // a tiny set in practice).
  for (const absPath of sseClientsByFile.keys()) {
    let mtime;
    try {
      const s = await stat(absPath);
      mtime = s.mtimeMs;
    } catch {
      continue; // File transiently missing during an atomic rename; try next tick.
    }
    const prev = lastMtimeByFile.get(absPath);
    lastMtimeByFile.set(absPath, mtime);
    if (prev === undefined) continue; // First observation — establish baseline.
    if (mtime !== prev) {
      scheduleBroadcast(absPath);
    }
  }
}

function ensurePollLoopRunning() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (sseClientsByFile.size === 0) {
      clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    pollAllSubscribed().catch(() => {});
  }, POLL_INTERVAL_MS);
  pollTimer.unref?.(); // Don't keep the process alive purely for polling.
}

async function handleReloadEvents(url, req, res) {
  let abs;
  try {
    abs = await safeResolve(url.searchParams.get('path'));
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  res.notesClientId = normalizeClientId(url.searchParams.get('clientId'));

  // Stream headers — keep the connection open.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...corsHeaders(),
  });
  res.write('retry: 3000\n\n');
  res.write(': connected\n\n');

  // Register this client.
  let clients = sseClientsByFile.get(abs);
  if (!clients) {
    clients = new Set();
    sseClientsByFile.set(abs, clients);
  }
  clients.add(res);
  ensureDirWatcher(abs);
  // Seed the polling baseline for this file so the first real change
  // (rather than the first observation) is what triggers a broadcast.
  try {
    const s = await stat(abs);
    if (!lastMtimeByFile.has(abs)) lastMtimeByFile.set(abs, s.mtimeMs);
  } catch { /* noop */ }
  ensurePollLoopRunning();

  // Heartbeat to keep proxies / browsers from dropping the idle connection.
  const heartbeat = setInterval(() => {
    try { res.write(`: heartbeat ${Date.now()}\n\n`); } catch { /* noop */ }
  }, SSE_HEARTBEAT_MS);

  const cleanup = () => {
    clearInterval(heartbeat);
    const set = sseClientsByFile.get(abs);
    if (set) {
      set.delete(res);
      if (set.size === 0) {
        sseClientsByFile.delete(abs);
        lastMtimeByFile.delete(abs);
        selfWriteSuppressionsByFile.delete(abs);
      }
    }
    releaseDirWatcher(abs);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
}

async function handleRuntimeAsset(res, filename, contentType) {
  try {
    const data = await readFile(resolve(RUNTIME_DIR, filename), 'utf8');
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      ...corsHeaders(),
    });
    res.end(data);
  } catch (e) {
    send(res, 500, { error: 'failed to load ' + filename + ': ' + e.message });
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, root: PROJECT_ROOT });
    }
    if (req.method === 'GET' && url.pathname === '/runtime.js') {
      return handleRuntimeAsset(res, 'runtime.js', 'application/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/runtime.css') {
      return handleRuntimeAsset(res, 'runtime.css', 'text/css; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/notes') {
      return handleGetNotes(url, res);
    }
    if (req.method === 'GET' && url.pathname === '/notes/backups') {
      return handleListBackups(url, res);
    }
    if (req.method === 'PUT' && url.pathname === '/notes') {
      return handlePutNotes(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/notes') {
      // Transitional alias — same semantics as PUT (full-replacement). Kept
      // so in-flight browser sessions don't break across the runtime upgrade.
      return handlePutNotes(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/notes/upsert') {
      return handleUpsertNotes(req, res);
    }
    if (req.method === 'GET' && url.pathname === '/reload-events') {
      return handleReloadEvents(url, req, res);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: 'server error: ' + (e && e.message ? e.message : String(e)) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[railnote] listening at http://127.0.0.1:${PORT}`);
  console.log(`[railnote] project root: ${PROJECT_ROOT}`);
  console.log('[railnote] endpoints:');
  console.log('           GET  /health');
  console.log('           GET  /runtime.js · GET /runtime.css');
  console.log('           GET  /notes?path=...');
  console.log('           PUT  /notes               { path, notes, clientId? }   (full replace)');
  console.log('           POST /notes               (alias for PUT — transitional)');
  console.log('           POST /notes/upsert        { path, upsert?, delete? }   (merge)');
  console.log('           GET  /notes/backups?path=...');
  console.log('           GET  /reload-events?path=...&clientId=...');
});

process.on('SIGINT', () => {
  console.log('[railnote] shutting down');
  server.close(() => process.exit(0));
});
