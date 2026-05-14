/* ============================================================================
 * railnote — inline-notes runtime
 * Served at http://127.0.0.1:5599/runtime.js
 *
 * Required in the host page:
 *   <link rel="stylesheet" href="http://127.0.0.1:5599/runtime.css">
 *   <script src="http://127.0.0.1:5599/runtime.js" defer></script>
 *   <script id="html-notes" type="application/json">{"version":1,"notes":[]}</script>
 *
 * Optional overrides on <body>:
 *   data-notes-content="<selector>"   — content root for annotation + rail positioning
 *                                       (default: <main> if present, else <body>)
 *   data-notes-selector="<selector>"  — what's clickable
 *                                       (default: "p, li, h1, h2, h3, h4, h5, h6, blockquote")
 *
 * Skip an element from annotation: add `data-no-notes` attribute on it
 * (or any ancestor).
 *
 * Debug overlay: press Alt+D (or append #notes-debug to the URL). Reveals
 * magenta anchor.top markers, cyan card.top markers, and a green rail outline
 * plus horizontal alignment guides. See `setNotesDebug` below.
 * ============================================================================ */

(function () {
  'use strict';

  // ── Derive the notes-server origin from our own <script> src ───────────
  // Works through `defer` because the loop runs at execution time.
  function detectServerOrigin() {
    var scripts = document.getElementsByTagName('script');
    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].src || '';
      if (src.indexOf('/runtime.js') !== -1) {
        try { return new URL(src).origin; } catch (e) { /* fall through */ }
      }
    }
    return 'http://127.0.0.1:5599';
  }

  var NOTES_SERVER = detectServerOrigin();
  var NOTES_SCRIPT_ID = 'html-notes';
  var DEFAULT_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote';
  var NOTES_UI_SKIP = '.notes-rail, .notes-card, .notes-toolbar, .notes-drawer, [data-no-notes]';

  // ── State ──────────────────────────────────────────────────────────────
  var serverOnline = false;
  var serverPath = null;
  var notes = [];
  var expandedCardId = null;
  // Live-reload state. `selfWriteIgnoreUntil` suppresses our own save's
  // echo — when runtime.js POSTs notes, the server's file write fires the
  // SSE reload event back at us. Without this window we'd reload mid-save
  // and lose scroll / expanded-card state. The server ALSO does per-client
  // suppression keyed by CLIENT_ID; both layers exist because filesystems
  // can be slow and either layer alone is racey.
  var CLIENT_ID = 'notes_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  var reloadSource = null;
  var selfWriteIgnoreUntil = 0;
  var pendingReloadTimer = null;
  var pendingReloadSince = 0;
  var pendingReloadReason = null;
  var lastTextEditAt = 0;
  var lastDraftActivityAt = 0;
  var SELF_WRITE_IGNORE_MS = 5000;
  var RELOAD_IDLE_MS = 1500;
  var RELOAD_RETRY_MS = 500;

  // ── Utils ──────────────────────────────────────────────────────────────
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function formatTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.toLocaleDateString() + ' · ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function uid() { return 'n_' + Math.random().toString(36).slice(2, 10); }

  function detectServerPath() {
    var p = window.location.pathname || '';
    var stripped = p.replace(/^\/+/, '');
    if (!/\.html?$/i.test(stripped)) return null;
    try { return decodeURIComponent(stripped); } catch (e) { return stripped; }
  }

  function getContentRoot() {
    var sel = document.body.dataset.notesContent;
    if (sel) {
      var el = document.querySelector(sel);
      if (el) return el;
    }
    return document.querySelector('main') || document.body;
  }
  function getAnnotatableSelector() {
    return document.body.dataset.notesSelector || DEFAULT_SELECTOR;
  }

  function isTextEntryElement(el) {
    if (!el) return false;
    return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable;
  }

  function markTextEditActivity() {
    lastTextEditAt = Date.now();
  }

  function markDraftActivity() {
    lastDraftActivityAt = Date.now();
    markTextEditActivity();
  }

  function getReloadBlocker() {
    var now = Date.now();
    if (document.querySelector('.notes-card.draft')) return 'draft card open';
    if (isTextEntryElement(document.activeElement)) return 'text input focused';
    if (now - lastDraftActivityAt < RELOAD_IDLE_MS) return 'recent draft activity';
    if (now - lastTextEditAt < RELOAD_IDLE_MS) return 'recent text input';
    return null;
  }

  function schedulePendingReload(reason, blocker) {
    if (!pendingReloadSince) {
      pendingReloadSince = Date.now();
      pendingReloadReason = reason || 'sse';
      console.log('[notes] reload deferred: ' + blocker);
    }
    clearTimeout(pendingReloadTimer);
    pendingReloadTimer = setTimeout(function () {
      pendingReloadTimer = null;
      attemptPendingReload();
    }, RELOAD_RETRY_MS);
  }

  function attemptPendingReload() {
    var blocker = getReloadBlocker();
    if (blocker) {
      schedulePendingReload(pendingReloadReason, blocker);
      return;
    }
    var waited = pendingReloadSince ? Date.now() - pendingReloadSince : 0;
    var reason = pendingReloadReason || 'sse';
    pendingReloadSince = 0;
    pendingReloadReason = null;
    console.log('[notes] reload proceeding: ' + reason + (waited ? ' after ' + waited + 'ms defer' : ''));
    window.location.reload();
  }

  function bindReloadSafetyListeners() {
    ['input', 'keydown', 'paste', 'compositionstart', 'compositionupdate', 'compositionend'].forEach(function (eventName) {
      document.addEventListener(eventName, function (e) {
        if (isTextEntryElement(e.target)) markTextEditActivity();
        if (e.target && e.target.closest && e.target.closest('.notes-card.draft')) markDraftActivity();
      }, true);
    });
    document.addEventListener('focusin', function (e) {
      if (isTextEntryElement(e.target)) markTextEditActivity();
    }, true);
  }

  // ── DOM scaffolding — injected into the host page on boot ──────────────
  function injectToolbar() {
    if (document.querySelector('.notes-toolbar')) return;
    var t = document.createElement('div');
    t.className = 'notes-toolbar';
    t.innerHTML =
      '<span class="notes-status-dot" id="notes-status-dot" data-state="idle"></span>' +
      '<button class="notes-connect-btn" id="notes-connect-btn" type="button">Connect notes</button>';
    document.body.appendChild(t);
  }
  function injectRail() {
    if (document.getElementById('notes-rail')) return;
    var r = document.createElement('aside');
    r.className = 'notes-rail';
    r.id = 'notes-rail';
    r.setAttribute('aria-label', 'Notes rail');
    document.body.appendChild(r);
  }
  // Ghost rail: a thin minimap visible only at viewport widths where the
  // full rail is hidden. One tick per note, vertically aligned with its
  // anchor; click jumps to the anchor and flashes it.
  function injectGhostRail() {
    if (document.getElementById('notes-ghost-rail')) return;
    var g = document.createElement('aside');
    g.className = 'notes-ghost-rail';
    g.id = 'notes-ghost-rail';
    g.setAttribute('aria-label', 'Notes minimap');
    document.body.appendChild(g);
  }
  function injectDrawer() {
    if (document.getElementById('notes-drawer')) return;
    var d = document.createElement('div');
    d.className = 'notes-drawer';
    d.id = 'notes-drawer';
    d.innerHTML =
      '<button class="notes-drawer-toggle" id="notes-drawer-toggle" type="button">' +
        'Notes' +
        '<span class="notes-drawer-count-badge" id="notes-drawer-count">0</span>' +
        '<span class="notes-drawer-rail-hint" aria-hidden="true">↔ widen for rail</span>' +
      '</button>' +
      '<div class="notes-drawer-panel">' +
        '<div class="notes-drawer-head">' +
          '<span class="notes-drawer-title">All notes</span>' +
          '<button class="notes-drawer-close" id="notes-drawer-close" type="button">✕</button>' +
        '</div>' +
        '<div class="notes-drawer-list" id="notes-drawer-list"></div>' +
      '</div>';
    document.body.appendChild(d);
  }

  // ── Read existing notes from inline <script id="html-notes"> block ─────
  function loadNotes() {
    var el = document.getElementById(NOTES_SCRIPT_ID);
    if (!el) { notes = []; return; }
    try {
      var data = JSON.parse((el.textContent || '').trim() || '{}');
      notes = Array.isArray(data.notes) ? data.notes : [];
    } catch (e) {
      console.warn('[notes] failed to parse inline block:', e);
      notes = [];
    }
  }

  // ── Server I/O ─────────────────────────────────────────────────────────
  function pingServer() {
    return fetch(NOTES_SERVER + '/health', { method: 'GET', cache: 'no-store' })
      .then(function (r) {
        serverOnline = r.ok;
        setStatus(serverOnline ? 'online' : 'offline');
        return serverOnline;
      })
      .catch(function () { serverOnline = false; setStatus('offline'); return false; });
  }

  function fetchFromServer() {
    if (!serverOnline || !serverPath) return Promise.resolve();
    return fetch(NOTES_SERVER + '/notes?path=' + encodeURIComponent(serverPath), { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) {
          return r.json().then(function (d) {
            console.warn('[notes] GET /notes failed:', d.error || r.status);
          }).catch(function () {});
        }
        return r.json().then(function (data) {
          notes = Array.isArray(data.notes) ? data.notes : [];
          renderRail();
          var el = document.getElementById(NOTES_SCRIPT_ID);
          if (el) el.textContent = '\n' + JSON.stringify({ version: 1, notes: notes }, null, 2) + '\n';
        });
      })
      .catch(function (e) { console.warn('[notes] fetch error:', e); });
  }

  function saveAllToServer() {
    if (!serverOnline) {
      return Promise.reject(new Error('railnote server is offline. Run `node scripts/notes-server.mjs` from project root.'));
    }
    // Mark a self-write window so the SSE reload echo from our own POST
    // doesn't force-reload the page mid-edit.
    selfWriteIgnoreUntil = Date.now() + SELF_WRITE_IGNORE_MS;
    // PUT semantics: this is the browser runtime's canonical in-memory state.
    // Server's PUT /notes replaces the on-disk array wholesale. (POST /notes
    // is kept as a transitional alias; programmatic writers use
    // POST /notes/upsert for merge semantics so they don't clobber siblings.)
    // We pass our CLIENT_ID so the server can suppress THIS browser's reload
    // echo (a per-client suppression layer that's more precise than the
    // global time window above).
    return fetch(NOTES_SERVER + '/notes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: serverPath, notes: notes, clientId: CLIENT_ID }),
    }).then(function (r) {
      selfWriteIgnoreUntil = Date.now() + SELF_WRITE_IGNORE_MS;
      if (!r.ok) {
        return r.json().then(function (d) {
          throw new Error(d.error || ('HTTP ' + r.status));
        }, function () { throw new Error('HTTP ' + r.status); });
      }
      return r.json();
    }, function (err) {
      selfWriteIgnoreUntil = Date.now() + SELF_WRITE_IGNORE_MS;
      throw err;
    });
  }

  // ── Live reload via SSE ────────────────────────────────────────────────
  // The notes-server watches the file's parent directory and pushes a
  // `reload` event whenever the file changes. We refuse to reload while a
  // draft is open, a text input is focused, or the user has been typing
  // recently — instead we defer and retry. Echoes of our own writes are
  // suppressed twice (once server-side by CLIENT_ID, once client-side by
  // `selfWriteIgnoreUntil`).
  function openReloadStream() {
    if (!serverPath) return;
    if (typeof EventSource === 'undefined') return;
    if (reloadSource) {
      try { reloadSource.close(); } catch (e) { /* noop */ }
      reloadSource = null;
    }
    var url = NOTES_SERVER + '/reload-events?path=' + encodeURIComponent(serverPath) +
      '&clientId=' + encodeURIComponent(CLIENT_ID);
    try {
      reloadSource = new EventSource(url);
    } catch (e) {
      console.warn('[notes] EventSource open failed:', e);
      return;
    }
    reloadSource.addEventListener('reload', function (event) {
      if (Date.now() < selfWriteIgnoreUntil) {
        console.log('[notes] reload suppressed: self-write echo');
        return;
      }
      var reason = 'sse';
      if (event && event.data) {
        try {
          var data = JSON.parse(event.data);
          if (data && data.mtime) reason = 'sse mtime ' + data.mtime;
        } catch (e) { /* noop */ }
      }
      // Don't kill an in-progress draft or active text edit. Editors that
      // touch the file (format-on-save, etc.) fire mtime changes; reloading
      // mid-typing wipes the user's draft. Keep retrying until the user is
      // no longer editing and the page has been quiet for a short interval.
      var blocker = getReloadBlocker();
      if (blocker) {
        schedulePendingReload(reason, blocker);
        return;
      }
      pendingReloadReason = reason;
      attemptPendingReload();
    });
    reloadSource.addEventListener('error', function () {
      // EventSource has built-in exponential reconnect with the `retry`
      // hint the server sends. We don't need to manually reconnect.
    });
  }

  // ── Annotate anchorable elements + add .annotatable class ─────────────
  function annotateAnchorables() {
    var contentRoot = getContentRoot();
    var selector = getAnnotatableSelector();
    var counters = {};
    contentRoot.querySelectorAll(selector).forEach(function (el) {
      if (el.closest(NOTES_UI_SKIP)) return;
      if (el.dataset.noteAnchor) { el.classList.add('annotatable'); return; }
      // Build a stable anchor: <nearest-id-ancestor>__<tag>_<n>
      var idAncestor = el.closest('[id]');
      var anchorRoot = (idAncestor && idAncestor.id) || 'doc';
      var kind = el.tagName.toLowerCase();
      var key = anchorRoot + '__' + kind;
      counters[key] = (counters[key] || 0) + 1;
      el.dataset.noteAnchor = key + '_' + counters[key];
      var labelText = (el.textContent || '').replace(/§\s*/, '').trim();
      if (labelText.length > 60) labelText = labelText.slice(0, 57) + '…';
      el.dataset.noteLabel = labelText || (anchorRoot + ' · ' + kind);
      el.classList.add('annotatable');
    });
  }

  // ── Click handler: any annotatable → draft card ────────────────────────
  function setupClickListeners() {
    document.addEventListener('click', function (e) {
      if (e.target.closest('a, button, textarea, input, select, label')) return;
      if (e.target.closest('.notes-card, .notes-rail, .notes-toolbar, .notes-drawer')) return;
      var sel = window.getSelection && window.getSelection();
      if (sel && sel.toString && sel.toString().length > 0) return;
      var el = e.target.closest('.annotatable');
      if (!el) return;
      e.preventDefault();
      createDraftFor(el);
    });
  }

  // Document Y of the rail's top edge. The rail is appended to body with
  // CSS `top: 0`, but its actual document Y can be > 0 if body is shifted
  // (most commonly by margin collapse from a first-child with margin-top).
  // Cards' `style.top` is relative to the rail, so we MUST subtract this to
  // align cards with their anchors in document space.
  function getRailDocY() {
    var rail = document.getElementById('notes-rail');
    return rail ? rail.getBoundingClientRect().top + window.scrollY : 0;
  }
  function getGhostRailDocY() {
    var g = document.getElementById('notes-ghost-rail');
    return g ? g.getBoundingClientRect().top + window.scrollY : 0;
  }

  // ── Rail positioning + collision-aware rendering ───────────────────────
  // Prefer to sit 24px past the content's right edge. If the viewport is too
  // narrow for that, clamp the rail to fit inside the viewport — overlapping
  // the content slightly is acceptable as a "last few hundred pixels before
  // the rail disappears entirely" mode.
  function positionRail() {
    var rail = document.getElementById('notes-rail');
    if (!rail) return;
    var contentRoot = getContentRoot();
    var railWidth = rail.offsetWidth || 280;
    var maxLeft = Math.max(0, window.innerWidth + window.scrollX - railWidth - 12);
    if (contentRoot === document.body) {
      rail.style.left = maxLeft + 'px';
    } else {
      var rect = contentRoot.getBoundingClientRect();
      var preferred = rect.right + window.scrollX + 24;
      rail.style.left = Math.min(preferred, maxLeft) + 'px';
    }
  }

  function renderRail() {
    positionRail();
    var rail = document.getElementById('notes-rail');
    if (!rail) { renderDrawer(); return; }

    // Clear stale anchor highlights from cards removed mid-hover
    document.querySelectorAll('.notes-anchor-highlight').forEach(function (el) {
      el.classList.remove('notes-anchor-highlight');
    });

    // Drop non-draft cards
    Array.from(rail.querySelectorAll('.notes-card:not(.draft)')).forEach(function (c) { c.remove(); });

    var withY = notes.map(function (n) {
      var anchorEl = document.querySelector('[data-note-anchor="' + n.anchor + '"]');
      return {
        note: n,
        y: anchorEl ? anchorEl.getBoundingClientRect().top + window.scrollY : -1,
      };
    }).filter(function (e) { return e.y >= 0; })
      .sort(function (a, b) { return a.y - b.y; });

    var railOffset = getRailDocY();
    withY.forEach(function (entry) {
      var card = makeCard(entry.note);
      card.style.top = (entry.y - railOffset) + 'px';
      rail.appendChild(card);
    });

    requestAnimationFrame(resolveCollisions);
    renderGhostRail();
    renderDrawer();
  }

  // Render the minimap ticks. Cheap to rebuild from scratch each call.
  function renderGhostRail() {
    var ghost = document.getElementById('notes-ghost-rail');
    if (!ghost) return;
    ghost.innerHTML = '';
    var ghostOffset = getGhostRailDocY();
    notes.forEach(function (n) {
      var anchorEl = document.querySelector('[data-note-anchor="' + n.anchor + '"]');
      if (!anchorEl) return;
      var y = anchorEl.getBoundingClientRect().top + window.scrollY - ghostOffset;
      var tick = document.createElement('button');
      tick.type = 'button';
      tick.className = 'notes-ghost-tick' + (n.status === 'addressed' ? ' addressed' : '');
      tick.style.top = y + 'px';
      tick.title = (n.label || '') + (n.body ? ' — ' + n.body.slice(0, 80) : '');
      tick.setAttribute('aria-label', 'Jump to note: ' + (n.label || 'unlabeled'));
      tick.addEventListener('click', function () {
        anchorEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        anchorEl.classList.add('notes-anchor-highlight');
        setTimeout(function () { anchorEl.classList.remove('notes-anchor-highlight'); }, 1800);
      });
      tick.addEventListener('mouseenter', function () {
        anchorEl.classList.add('notes-anchor-highlight');
      });
      tick.addEventListener('mouseleave', function () {
        anchorEl.classList.remove('notes-anchor-highlight');
      });
      ghost.appendChild(tick);
    });
  }

  function resolveCollisions() {
    var rail = document.getElementById('notes-rail');
    if (!rail) return;
    var cards = Array.from(rail.querySelectorAll('.notes-card'));
    var railOffset = getRailDocY();

    // Reset to natural Y so cards float back up when room frees. naturalY
    // is stored as RAIL-RELATIVE (already adjusted for the rail's document
    // offset) so collision math compares apples to apples.
    cards.forEach(function (c) {
      var anchor = c.dataset.anchor;
      var anchorEl = anchor ? document.querySelector('[data-note-anchor="' + anchor + '"]') : null;
      var naturalY = anchorEl
        ? (anchorEl.getBoundingClientRect().top + window.scrollY - railOffset)
        : parseFloat(c.style.top) || 0;
      c.dataset.naturalY = naturalY;
    });
    cards.sort(function (a, b) {
      return parseFloat(a.dataset.naturalY || 0) - parseFloat(b.dataset.naturalY || 0);
    });
    var prevBottom = 0;
    var debug = document.body.dataset.notesDebug === '1';
    // Always clear any prior debug guides; only re-inject if debug is on.
    // Without unconditional removal, toggling debug off would leave orphaned
    // horizontal guide DIVs persistent on the page.
    Array.from(document.querySelectorAll('.notes-debug-guide')).forEach(function (g) { g.remove(); });
    if (!debug) {
      delete rail.dataset.debugTop;
      cards.forEach(function (c) { delete c.dataset.debugTop; });
    }
    if (debug) {
      // Log the rail's own rendered top — if it's not at 0 in document
      // coords, every card inherits that offset.
      var railRect = rail.getBoundingClientRect();
      var bodyRect = document.body.getBoundingClientRect();
      var railTopDoc = railRect.top + window.scrollY;
      rail.dataset.debugTop = Math.round(railTopDoc) + 'px (offsetTop=' + rail.offsetTop + ' offsetParent=' + (rail.offsetParent ? rail.offsetParent.tagName : 'null') + ')';
      var railGuide = document.createElement('div');
      railGuide.className = 'notes-debug-guide guide-rail';
      railGuide.style.top = railTopDoc + 'px';
      railGuide.setAttribute('data-label', 'rail.top = ' + Math.round(railTopDoc));
      document.body.appendChild(railGuide);
      console.log('[notes:debug] containers', {
        'rail-top-doc': railTopDoc,
        'rail-offsetTop': rail.offsetTop,
        'rail-offsetParent': rail.offsetParent ? rail.offsetParent.tagName + (rail.offsetParent.id ? '#' + rail.offsetParent.id : '') : 'null',
        'body-top-doc': bodyRect.top + window.scrollY,
        'body-position': getComputedStyle(document.body).position,
        'body-margin-top': getComputedStyle(document.body).marginTop,
        'body-padding-top': getComputedStyle(document.body).paddingTop,
        'html-margin-top': getComputedStyle(document.documentElement).marginTop,
        'html-padding-top': getComputedStyle(document.documentElement).paddingTop,
        'scrollY': window.scrollY,
      });
    }
    cards.forEach(function (c) {
      var naturalY = parseFloat(c.dataset.naturalY || 0);
      var top = Math.max(naturalY, prevBottom + 8);
      c.style.top = top + 'px';
      prevBottom = top + c.offsetHeight;
      if (debug) {
        var anchor = c.dataset.anchor;
        var anchorEl = anchor ? document.querySelector('[data-note-anchor="' + anchor + '"]') : null;
        var anchorTopDoc = anchorEl ? anchorEl.getBoundingClientRect().top + window.scrollY : null;
        var cardRect = c.getBoundingClientRect();
        var cardTopDoc = cardRect.top + window.scrollY;
        c.dataset.debugTop = Math.round(top) + ' | actual=' + Math.round(cardTopDoc) + ' | anchor=' + Math.round(anchorTopDoc);
        // Inject horizontal guides at this card's anchor.top and card.top.
        if (anchorTopDoc != null) {
          var ag = document.createElement('div');
          ag.className = 'notes-debug-guide guide-anchor';
          ag.style.top = anchorTopDoc + 'px';
          ag.setAttribute('data-label', 'anchor.top = ' + Math.round(anchorTopDoc));
          document.body.appendChild(ag);
        }
        var cg = document.createElement('div');
        cg.className = 'notes-debug-guide guide-card';
        cg.style.top = cardTopDoc + 'px';
        cg.setAttribute('data-label', 'card.top = ' + Math.round(cardTopDoc));
        document.body.appendChild(cg);
        console.log('[notes:debug] card', {
          anchor: anchor,
          'css-top-set': top,
          'card-actual-top-doc': cardTopDoc,
          'anchor-top-doc': anchorTopDoc,
          'delta(card-anchor)': anchorTopDoc != null ? cardTopDoc - anchorTopDoc : 'n/a',
        });
      }
    });
  }

  // Debug overlay toggle — Alt+D. Persists across reloads via URL hash so
  // any SSE-triggered page reload doesn't lose the overlay (or the draft).
  function setNotesDebug(on) {
    if (on) {
      document.body.dataset.notesDebug = '1';
      try { sessionStorage.setItem('notesDebug', '1'); } catch (e) {}
      if (window.location.hash !== '#notes-debug') {
        history.replaceState(null, '', window.location.pathname + window.location.search + '#notes-debug');
      }
    } else {
      delete document.body.dataset.notesDebug;
      try { sessionStorage.removeItem('notesDebug'); } catch (e) {}
      if (window.location.hash === '#notes-debug') {
        history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    }
    renderRail();
  }
  function bindDebugHotkey() {
    document.addEventListener('keydown', function (e) {
      if (e.altKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        setNotesDebug(document.body.dataset.notesDebug !== '1');
      }
    });
    var persistedOn = false;
    try { persistedOn = sessionStorage.getItem('notesDebug') === '1'; } catch (e) {}
    if (persistedOn || (window.location && window.location.hash === '#notes-debug')) {
      setNotesDebug(true);
    }
  }

  // ── Card factory ───────────────────────────────────────────────────────
  function makeCard(note) {
    var card = document.createElement('div');
    card.className = 'notes-card';
    if (note.status === 'addressed') card.classList.add('addressed');
    card.dataset.id = note.id;
    card.dataset.anchor = note.anchor;
    var doneLabel = note.status === 'addressed' ? 'Reopen' : 'Done';
    card.innerHTML =
      '<div class="notes-card-anchor-label">' + escapeHtml(note.label || '') + '</div>' +
      '<div class="notes-card-body">' + escapeHtml(note.body || '') + '</div>' +
      '<div class="notes-card-meta">' +
        '<span class="notes-card-time">' + formatTime(note.updatedAt || note.createdAt) + '</span>' +
        '<span class="notes-card-actions">' +
          '<button class="done" type="button">' + doneLabel + '</button>' +
          '<button class="edit" type="button">Edit</button>' +
          '<button class="delete" type="button">Delete</button>' +
        '</span>' +
      '</div>';

    card.addEventListener('click', function (e) {
      if (e.target.closest('button') || e.target.tagName === 'TEXTAREA') return;
      toggleExpand(card);
    });
    card.querySelector('.done').addEventListener('click', function (e) {
      e.stopPropagation(); toggleAddressed(note.id);
    });
    card.querySelector('.edit').addEventListener('click', function (e) {
      e.stopPropagation(); startEdit(card, note);
    });
    card.querySelector('.delete').addEventListener('click', function (e) {
      e.stopPropagation(); deleteNoteById(note.id);
    });
    card.addEventListener('mouseenter', function () {
      var anchorEl = document.querySelector('[data-note-anchor="' + note.anchor + '"]');
      if (anchorEl) anchorEl.classList.add('notes-anchor-highlight');
    });
    card.addEventListener('mouseleave', function () {
      var anchorEl = document.querySelector('[data-note-anchor="' + note.anchor + '"]');
      if (anchorEl) anchorEl.classList.remove('notes-anchor-highlight');
    });

    if (note.id === expandedCardId) card.classList.add('expanded');
    return card;
  }

  // ── Expand / collapse — also toggles agent-change highlights ──────────
  function toggleExpand(card) {
    var id = card.dataset.id;
    var rail = document.getElementById('notes-rail');
    if (expandedCardId === id) {
      card.classList.remove('expanded');
      expandedCardId = null;
      setActiveHighlights(null);
    } else {
      if (rail) rail.querySelectorAll('.notes-card.expanded').forEach(function (c) {
        c.classList.remove('expanded');
      });
      card.classList.add('expanded');
      expandedCardId = id;
      setActiveHighlights(id);
    }
    requestAnimationFrame(resolveCollisions);
  }

  function setActiveHighlights(noteId) {
    document.querySelectorAll('.claude-change.active').forEach(function (el) {
      el.classList.remove('active');
    });
    if (!noteId) return;
    document.querySelectorAll('.claude-change[data-source-note="' + noteId + '"]').forEach(function (el) {
      el.classList.add('active');
    });
  }

  // ── Mutate notes ───────────────────────────────────────────────────────
  function toggleAddressed(id) {
    var n = notes.find(function (x) { return x.id === id; });
    if (!n) return;
    if (n.status === 'addressed') {
      n.status = 'open';
      delete n.addressedAt;
    } else {
      n.status = 'addressed';
      n.addressedAt = new Date().toISOString();
    }
    n.updatedAt = new Date().toISOString();
    persist().catch(function (err) { alert('Save failed: ' + err.message); });
  }

  function startEdit(card, note) {
    card.classList.add('expanded');
    expandedCardId = note.id;
    card.innerHTML =
      '<div class="notes-card-anchor-label">' + escapeHtml(note.label || '') + '</div>' +
      '<textarea>' + escapeHtml(note.body || '') + '</textarea>' +
      '<div class="notes-card-draft-actions">' +
        '<button class="cancel" type="button">Cancel</button>' +
        '<button class="save" type="button">Save</button>' +
      '</div>';
    var ta = card.querySelector('textarea');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);

    card.querySelector('.cancel').addEventListener('click', function (e) {
      e.stopPropagation(); renderRail();
    });
    card.querySelector('.save').addEventListener('click', function (e) {
      e.stopPropagation();
      var newBody = ta.value.trim();
      if (!newBody) return;
      var n = notes.find(function (x) { return x.id === note.id; });
      if (!n) return;
      n.body = newBody;
      n.updatedAt = new Date().toISOString();
      persist().catch(function (err) { alert('Save failed: ' + err.message); });
    });
    requestAnimationFrame(resolveCollisions);
  }

  function createDraftFor(anchorEl) {
    var rail = document.getElementById('notes-rail');
    if (!rail || getComputedStyle(rail).display === 'none') {
      // Narrow viewport — rail hidden; fall back to a window prompt.
      var body = window.prompt('Note for: "' + (anchorEl.dataset.noteLabel || '') + '"');
      if (!body || !body.trim()) return;
      addNote({
        anchor: anchorEl.dataset.noteAnchor,
        label: anchorEl.dataset.noteLabel,
        body: body.trim(),
      }).catch(function (err) { alert('Save failed: ' + err.message); });
      return;
    }

    var draft = document.createElement('div');
    draft.className = 'notes-card draft expanded';
    draft.dataset.anchor = anchorEl.dataset.noteAnchor;
    draft.innerHTML =
      '<div class="notes-card-anchor-label">' + escapeHtml(anchorEl.dataset.noteLabel || '') + '</div>' +
      '<textarea placeholder="Leave a note…"></textarea>' +
      '<div class="notes-card-draft-actions">' +
        '<button class="cancel" type="button">Cancel</button>' +
        '<button class="save" type="button" disabled>Save</button>' +
      '</div>';
    draft.style.top = (anchorEl.getBoundingClientRect().top + window.scrollY - getRailDocY()) + 'px';
    rail.appendChild(draft);
    markDraftActivity();
    requestAnimationFrame(resolveCollisions);

    var ta = draft.querySelector('textarea');
    var saveBtn = draft.querySelector('.save');
    var cancelBtn = draft.querySelector('.cancel');
    ta.focus();
    ta.addEventListener('input', function () {
      markDraftActivity();
      saveBtn.disabled = !ta.value.trim() || !serverOnline;
    });
    ta.addEventListener('keydown', function (e) {
      markDraftActivity();
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!saveBtn.disabled) saveBtn.click();
      }
      if (e.key === 'Escape') {
        e.preventDefault(); cancelBtn.click();
      }
    });
    cancelBtn.addEventListener('click', function (e) {
      e.stopPropagation(); draft.remove();
      requestAnimationFrame(resolveCollisions);
    });
    saveBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      var body = ta.value.trim();
      if (!body) return;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      addNote({
        anchor: anchorEl.dataset.noteAnchor,
        label: anchorEl.dataset.noteLabel,
        body: body,
      }).then(function () {
        draft.remove(); renderRail();
      }).catch(function (err) {
        alert('Save failed: ' + err.message);
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save';
      });
    });
  }

  function addNote(input) {
    var now = new Date().toISOString();
    notes.push({
      id: uid(),
      anchor: input.anchor,
      label: input.label,
      body: input.body,
      createdAt: now,
      updatedAt: now,
    });
    return persist();
  }

  function deleteNoteById(id) {
    notes = notes.filter(function (n) { return n.id !== id; });
    if (expandedCardId === id) expandedCardId = null;
    // Strip any active green-tint highlights tied to this note. If the
    // deleted note's card was the expanded one, its .claude-change spans
    // still carry .active — without this, the green tint persists in the
    // content after the card disappears.
    document.querySelectorAll('.claude-change.active[data-source-note="' + id + '"]').forEach(function (el) {
      el.classList.remove('active');
    });
    return persist().catch(function (err) { alert('Delete failed: ' + err.message); });
  }

  function persist() {
    setStatus('saving');
    var el = document.getElementById(NOTES_SCRIPT_ID);
    if (el) el.textContent = '\n' + JSON.stringify({ version: 1, notes: notes }, null, 2) + '\n';
    return saveAllToServer().then(function () {
      renderRail(); setStatus('saved');
    }, function (err) {
      renderRail(); setStatus('error'); throw err;
    });
  }

  // ── Status indicator ───────────────────────────────────────────────────
  function setStatus(state) {
    var btn = document.getElementById('notes-connect-btn');
    var dot = document.getElementById('notes-status-dot');
    if (!btn || !dot) return;
    btn.disabled = false;
    btn.classList.remove('connected');
    if (state === 'online') {
      btn.textContent = 'Notes · live';
      btn.classList.add('connected');
      dot.dataset.state = 'live';
    } else if (state === 'saving') {
      btn.textContent = 'Notes · saving…';
      btn.classList.add('connected');
      dot.dataset.state = 'live';
    } else if (state === 'saved') {
      btn.textContent = 'Notes · saved ✓';
      btn.classList.add('connected');
      dot.dataset.state = 'live';
      setTimeout(function () { if (serverOnline) setStatus('online'); }, 1400);
    } else if (state === 'error') {
      btn.textContent = 'Save failed · retry';
      dot.dataset.state = 'idle';
    } else {
      btn.textContent = 'Notes · offline · retry';
      dot.dataset.state = 'idle';
    }
  }
  function onStatusClick() {
    pingServer().then(function (ok) {
      if (ok) {
        fetchFromServer();
        openReloadStream();
      }
    });
  }

  // ── Drawer ─────────────────────────────────────────────────────────────
  function renderDrawer() {
    var list = document.getElementById('notes-drawer-list');
    var count = document.getElementById('notes-drawer-count');
    if (!list || !count) return;
    count.textContent = notes.length;
    if (notes.length === 0) {
      list.innerHTML = '<div class="notes-drawer-empty">No notes yet.<br/>Click any paragraph or list item to add one.</div>';
      return;
    }
    var sorted = notes.slice().sort(function (a, b) {
      return (a.createdAt < b.createdAt ? 1 : -1);
    });
    list.innerHTML = sorted.map(function (n) {
      return '<div class="notes-drawer-item" data-anchor="' + escapeHtml(n.anchor) + '">' +
        '<div class="notes-drawer-item-label">' + escapeHtml(n.label || '') + '</div>' +
        '<div class="notes-drawer-item-body">' + escapeHtml(n.body || '') + '</div>' +
        '<div class="notes-drawer-item-time">' + formatTime(n.updatedAt || n.createdAt) + '</div>' +
      '</div>';
    }).join('');
    list.querySelectorAll('.notes-drawer-item').forEach(function (item) {
      item.addEventListener('click', function () {
        var anchor = item.dataset.anchor;
        var h = document.querySelector('[data-note-anchor="' + anchor + '"]');
        if (h) {
          document.getElementById('notes-drawer').classList.remove('open');
          h.scrollIntoView({ behavior: 'smooth', block: 'center' });
          h.classList.add('notes-anchor-highlight');
          setTimeout(function () { h.classList.remove('notes-anchor-highlight'); }, 1800);
          setTimeout(function () {
            var card = document.querySelector('.notes-card[data-anchor="' + anchor + '"]');
            if (card && !card.classList.contains('expanded')) toggleExpand(card);
          }, 500);
        }
      });
    });
  }

  // ── Layout reflow on resize / font load ────────────────────────────────
  var resizeTimer = null;
  function scheduleRailRerender() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { renderRail(); }, 80);
  }

  // ── Boot ───────────────────────────────────────────────────────────────
  function boot() {
    serverPath = detectServerPath();

    injectToolbar();
    injectRail();
    injectGhostRail();
    injectDrawer();

    loadNotes();
    annotateAnchorables();
    setupClickListeners();
    bindReloadSafetyListeners();
    renderRail();

    document.getElementById('notes-connect-btn').addEventListener('click', onStatusClick);
    document.getElementById('notes-drawer-toggle').addEventListener('click', function () {
      document.getElementById('notes-drawer').classList.toggle('open');
    });
    document.getElementById('notes-drawer-close').addEventListener('click', function () {
      document.getElementById('notes-drawer').classList.remove('open');
    });

    window.addEventListener('resize', scheduleRailRerender);
    bindDebugHotkey();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { renderRail(); });
    }

    if (!serverPath) {
      var btn = document.getElementById('notes-connect-btn');
      btn.textContent = 'Path detection failed';
      btn.disabled = true;
      return;
    }

    pingServer().then(function (ok) {
      if (ok) {
        fetchFromServer();
        openReloadStream();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
