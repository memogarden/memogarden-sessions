'use strict';
// Chrome-UI renderer: draws tab strip + omnibox from pushed state, invokes
// main-process actions. Control model (2026-11-30 two-verb redesign):
//   open tab        → [📌 use] holds it for you (agents queue instead of taking)
//   agent-held tab  → [⬅ use] takes over IMMEDIATELY (fence lifts); an
//                     optional note typed afterwards is sent to the agent
//   your held tab   → [Release] (→ agent when one is waiting/was preempted)
// A queued agent ask shows as an amber chip; your release hands over.

const tabsEl = document.getElementById('tabs');
const omni = document.getElementById('omni');
const pillEl = document.getElementById('session-pill');
const pillTextEl = pillEl.querySelector('.pill-text');
let state = { tabs: [], activeId: null, session: '', label: null, scope: null, keep: false };

window.terrarium.state((s) => { state = s; render(); });
// focusOmni = omnibox takeover (Ctrl+L, and now a fresh operator blank
// tab): select everything so typing replaces the stale URL, Chromium-style
window.terrarium.focusOmni(() => {
  if (grabNoteTarget != null) closeNote();
  if (renamingSession) closeRename();
  if (findingOpen) hideFind(true); // free the omnibox slot first — omni is
  // display:none while the find row holds it, so omni.focus() would no-op
  // and Ctrl+L would look dead (found live 2026-12-09)
  omni.focus();
  try { omni.select(); } catch {}
});
// The take-over note prompt arrives FROM MAIN after the control flip
// settles — opening it inline in the ⬅ click handler raced the fence's
// page-focus restore and the field closed itself (2026-11-30).
window.terrarium.grabNote((id) => openGrabNote(id));
window.terrarium.renameSession((data) => openRenameSession(data && data.label));

// ---- tab strip scrolling + edge fades (many-tabs slice, 2026-12-11) ----
// #tabs scrolls horizontally once tabs exceed the strip (scrollbar hidden —
// wheel is the gesture). Chromium maps only Shift+wheel to horizontal
// natively, so plain wheel is converted here. Fades signal tabs beyond
// either edge; render() and the scroll/resize events refresh them.
const fadeL = document.getElementById('fade-l');
const fadeR = document.getElementById('fade-r');
function updateFades() {
  const max = tabsEl.scrollWidth - tabsEl.clientWidth;
  fadeL.classList.toggle('on', tabsEl.scrollLeft > 1);
  fadeR.classList.toggle('on', tabsEl.scrollLeft < max - 1);
}
tabsEl.addEventListener('scroll', updateFades, { passive: true });
// (the resize listener lives in the constant-width block below — it now
// also drives tab-width recomputation, debounced)
tabsEl.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; // already horizontal
  if (tabsEl.scrollWidth <= tabsEl.clientWidth) return; // nothing to scroll
  e.preventDefault();
  tabsEl.scrollLeft += e.deltaY;
}, { passive: false });

// ---- constant tab width + post-resize interaction guard
// (constant-tab-width slice, 2026-12-28) ----
// Tab width used to track TITLE CONTENT (flex-basis auto, state min-width
// flips, hover-grow): every async title/favicon arrival, custody flip or
// hover re-flowed the strip and shifted × close buttons under a stationary
// cursor — the reported instability. Now every tab shares ONE width, a pure
// function of (tab count, strip width) and NOTHING else: W recomputes only
// on tab create/close (via render()'s memo) and on a debounced window
// resize; state pushes (title, custody, loading) recompute at the same
// (n, clientWidth) key and land on the memo as no-ops. Any ACTUAL W change
// engages a short pointer-interaction guard (operator addendum): a click in
// flight or aimed from muscle memory must not land on a close button that
// just moved — 500ms ≈ visual-reaction latency (~200-250ms) + in-flight
// click completion (~150-250ms). No animation: width snaps (pinned).
const TAB_W_MIN = 96;
const TAB_W_MAX = 220;
const TAB_GAP = 2; // the #tabs flex gap
const RESIZE_GUARD_MS = 500;

/** Pure: uniform width for n tabs in an avail-wide strip. The −1 is
 *  sub-pixel safety; clamped to the 96..220 window (past the floor the
 *  scroll strip takes over — wheel conversion + edge fades, 0.1.0-30). */
function computeTabWidth(n, avail) {
  if (n <= 0) return TAB_W_MAX;
  const raw = Math.floor((avail - (n - 1) * TAB_GAP - 1) / n);
  return Math.max(TAB_W_MIN, Math.min(TAB_W_MAX, raw));
}

let tabWidthKey = null; // memo: 'n|clientWidth' — same-geometry recomputes stop here
let tabW = null; // width currently in effect (null = none applied yet; the CSS 96px fallback paints first)

function applyTabWidth() {
  const avail = tabsEl.clientWidth;
  const key = state.tabs.length + '|' + avail;
  if (key === tabWidthKey) return; // nothing that moves W happened (title/custody/loading push)
  tabWidthKey = key;
  const w = computeTabWidth(state.tabs.length, avail);
  if (w === tabW) return; // geometry moved but width didn't (e.g. +1 tab at the floor) — no move, no guard
  const firstApplication = tabW === null;
  tabW = w;
  tabsEl.style.setProperty('--tab-w', w + 'px');
  // The FIRST application is not a "move" — there is no settled layout the
  // user could have aimed at yet, so it must not freeze the strip at boot
  // (a fast click/drag right after launch would otherwise be eaten — found
  // live by smoke:tab-reorder 2026-12-28).
  if (!firstApplication) engageResizeGuard();
}

let resizeGuardTimer = null;
function engageResizeGuard() {
  tabsEl.classList.add('resize-guard');
  if (resizeGuardTimer) clearTimeout(resizeGuardTimer); // restart-safe: the strip stays click-dead until the LAST move + 500ms
  resizeGuardTimer = setTimeout(() => {
    resizeGuardTimer = null;
    tabsEl.classList.remove('resize-guard');
  }, RESIZE_GUARD_MS);
}

// Window resize: debounce 150ms (a drag-resize fires dozens of events) then
// recompute widths from the new strip size and refresh the fades — the old
// bare updateFades wiring, now behind the same gate as the width it serves.
let resizeDebounce = null;
window.addEventListener('resize', () => {
  if (resizeDebounce) clearTimeout(resizeDebounce);
  resizeDebounce = setTimeout(() => {
    resizeDebounce = null;
    applyTabWidth();
    updateFades();
  }, 150);
});

// ---- tab strip drag reorder (tab-reorder slice, 2026-12-28) ----
// Pointer-event drag on .tab elements (Chrome parity: the dragged tab
// follows the pointer and siblings shift live). NOT on the per-tab control
// buttons (×, ⬅ grab, ⮕ release, 📌 use) — their handlers win. No HTML5
// drag-and-drop APIs. Truth lives in the state-push pipeline: the drag only
// REQUESTS order changes via the reorder_tab invoke (main clamps + applies
// to the views Map + push() re-renders); the final order is always the last
// main-side push. render() rebuilds nodes on every push, so the dragged
// element is re-keyed by tab id across re-renders (followDrag re-finds and
// re-dresses it) and a local transform keeps it under the pointer between
// swaps — a push landing mid-drag (loading flip, title change) can neither
// drop the drag nor resurrect the pre-drag order. Plain clicks still
// activate: engage only past DRAG_THRESHOLD, and the trailing click after a
// real drag is swallowed at the capture phase (justDragged) without
// touching the plain-click path. The strip is operator chrome and NEVER
// gated on control state — dragging a held tab works; content input stays
// fenced independently.
const DRAG_THRESHOLD = 5; // px of travel before a press becomes a drag
let drag = null; // {id, pointerId, startX, startY, offsetX, offsetY, lastX, lastY, engaged, lastSentIndex}
let justDragged = false; // suppress the trailing click-activation after a real drag

tabsEl.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  const tab = e.target.closest('.tab');
  if (!tab || tab.dataset.tabId == null) return;
  if (e.target.closest('button')) return; // ×, ⬅, ⮕, 📌 — their handlers win
  const r = tab.getBoundingClientRect();
  drag = {
    id: Number(tab.dataset.tabId),
    pointerId: e.pointerId,
    startX: e.clientX, startY: e.clientY,
    offsetX: e.clientX - r.left, offsetY: e.clientY - r.top,
    lastX: e.clientX, lastY: e.clientY,
    engaged: false,
    lastSentIndex: -1,
  };
});

window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  drag.lastX = e.clientX;
  drag.lastY = e.clientY;
  if (!drag.engaged) {
    if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < DRAG_THRESHOLD) return;
    drag.engaged = true;
  }
  followDrag();
  // Live reorder (Chrome parity): the slot the pointer is over is the slot
  // the tab should occupy. The engaged tab is pointer-events:none (CSS), so
  // elementFromPoint sees the sibling underneath it. lastSentIndex guards
  // against re-sending while a push is still in flight; main-side clamping
  // makes every request safe and the LAST one wins.
  const over = document.elementFromPoint(e.clientX, e.clientY);
  const hit = over && over.closest ? over.closest('.tab') : null;
  if (hit && hit.dataset.tabId != null) {
    const overIdx = state.tabs.findIndex((t) => t.id === Number(hit.dataset.tabId));
    const ownIdx = state.tabs.findIndex((t) => t.id === drag.id);
    if (overIdx >= 0 && overIdx !== ownIdx && overIdx !== drag.lastSentIndex) {
      drag.lastSentIndex = overIdx;
      window.terrarium.invoke('reorder_tab', { id: drag.id, index: overIdx });
    }
  }
});

function endDrag() {
  if (!drag) return;
  const { id, engaged } = drag;
  drag = null;
  if (!engaged) return;
  justDragged = true;
  const el = tabsEl.querySelector('.tab[data-tab-id="' + id + '"]');
  if (el) {
    el.classList.remove('dragging');
    el.style.transform = ''; // no leftover transform: post-drag clicks/renders are normal
  }
  setTimeout(() => { justDragged = false; }, 0); // clear after the trailing click (if any) dispatched
}
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);
window.addEventListener('blur', endDrag); // window blur cancels a live drag (Chrome behavior)

// Trailing click after a real drag: swallowed at the CAPTURE phase so the
// per-element onclick (activate) never runs. Plain clicks (no drag engaged)
// pass through untouched.
tabsEl.addEventListener('click', (e) => {
  if (!justDragged) return;
  e.stopPropagation();
  e.preventDefault();
}, true);

/** Keep the engaged tab under the pointer: re-find the CURRENT node (render
 *  rebuilds on every push), re-add the drag class, and set a local transform
 *  from the element's rest position to the pointer (minus the grab offset).
 *  Clear-then-measure in one synchronous turn — no paint between, no flicker,
 *  and it works identically for fresh (untransformed) and already-following
 *  nodes. */
function followDrag() {
  if (!drag || !drag.engaged) return;
  const el = tabsEl.querySelector('.tab[data-tab-id="' + drag.id + '"]');
  if (!el) return;
  el.classList.add('dragging');
  el.style.transform = 'none';
  const r = el.getBoundingClientRect();
  // Horizontal-only (operator ruling 2026-12-29, Chrome parity): the tab
  // tracks the pointer on the X axis alone — the Y transform term is a
  // literal 0, so vertical pointer movement moves the tab vertically by
  // ZERO. drag.lastY is still tracked above for the engagement gate
  // (hypot(dx,dy)); the reorder decision is X-driven via elementFromPoint.
  el.style.transform = 'translate(' + (drag.lastX - drag.offsetX - r.left) + 'px, 0)';
}

let lastActiveId = null; // reveal-on-switch guard, see render()

function render() {
  applyTabWidth(); // FIRST: width is pure f(n, clientWidth) — a state push
  // recomputes at the same memo key and no-ops, so title/custody/loading
  // changes can never move W; only create/close (n) and resizes do.
  tabsEl.textContent = '';
  for (const t of state.tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.active ? ' active' : '')
      + (t.control === 'agent' ? ' agent-held' : '')
      + (t.useQueued ? ' queued-ask' : '')
      + (t.control === 'operator' ? ' op-held' : '');
    // Drag re-key (tab-reorder slice): render() rebuilds nodes on every
    // state push — the drag re-finds the rebuilt node by tab id (followDrag).
    el.dataset.tabId = String(t.id);
    // mouseover context (native tooltip): control state + the ask/note reason
    el.title = t.control === 'agent'
      ? 'Agent is using this tab' + (t.controlReason ? ' — ' + t.controlReason : '')
        + ' (⬅ use it yourself; it returns to the agent when you release)'
      : t.useQueued
        ? 'Agent wants this tab' + (t.controlReason ? ' — ' + t.controlReason : '')
          + ' (your release hands it over)'
        : t.control === 'operator'
          ? 'In use by you — agent input is refused'
            + (t.handback ? ' (release returns it to the agent)' : '')
          : '';
    el.onclick = () => window.terrarium.invoke('activate', { id: t.id });

    if (t.favicon) {
      const i = document.createElement('img');
      i.src = t.favicon;
      el.appendChild(i);
    }
    const label = document.createElement('span');
    const tag = t.control === 'agent' ? '🤖 '
      : t.useQueued ? '🤖? '
      : t.control === 'operator' ? '📌 ' : '';
    label.textContent = (t.loading ? '⏳ ' : '') + tag + (t.title || 'New tab');
    el.appendChild(label);

    // open: 📌 use — hold the tab for exclusive use (agents queue)
    if (t.control === 'open') {
      const p = document.createElement('button');
      p.className = 'ctl use';
      p.textContent = '📌';
      p.title = 'Use this tab exclusively — agent input is refused until you release';
      p.onclick = (e) => {
        e.stopPropagation();
        window.terrarium.invoke('use_tab', { id: t.id });
      };
      el.appendChild(p);
    }

    // agent-held: ⬅ use — take over IMMEDIATELY (note typed afterwards;
    // the prompt itself comes from main via chrome:grab-note)
    if (t.control === 'agent') {
      const c = document.createElement('button');
      c.className = 'ctl grab';
      c.textContent = '⬅';
      c.title = 'Use it yourself (takes over now — you can add a note after; release returns it to the agent)';
      c.onclick = (e) => {
        e.stopPropagation();
        window.terrarium.invoke('use_tab', { id: t.id });
      };
      el.appendChild(c);
    }

    // operator-held: Release — to the queued/preempted agent, or to open
    if (t.control === 'operator') {
      const r = document.createElement('button');
      r.className = 'ctl release';
      r.textContent = '⮕';
      r.title = (t.useQueued || t.handback)
        ? 'Release — hands the tab to the agent'
        : 'Release — agents may use the tab again';
      r.onclick = (e) => {
        e.stopPropagation();
        window.terrarium.invoke('release_tab', { id: t.id });
        closeNote(); // a pending note target is stale after the handover
      };
      el.appendChild(r);
    }

    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Close tab (Ctrl+W)';
    x.onclick = (e) => { e.stopPropagation(); window.terrarium.invoke('close_tab', { id: t.id }); };
    el.appendChild(x);

    tabsEl.appendChild(el);
  }

  const active = state.tabs.find((t) => t.active);
  if (grabNoteTarget == null && !renamingSession && document.activeElement !== omni && active) {
    omni.value = active.url || '';
  }

  // Session Pill (far-right of toolbar): scope color dot + human label/scope
  // + keep shield + multi-line tooltip. Single-sourced from session-meta.cjs.
  pillTextEl.textContent = state.pillText || state.session || 'Terrarium';
  pillEl.title = state.pillTooltip || state.session || 'Terrarium';
  pillEl.style.setProperty('--pill-color', state.scopeColor || '#6b7280');
  pillEl.classList.toggle('is-kept', !!state.keep);

  // Strip now scrolls: reveal the tab you switched TO (minimal nudge, only
  // on an actual switch — re-centering on every state push would yank the
  // strip while you're reading an inactive tab), then refresh the fades for
  // the new geometry (tab count / width changes alter scrollWidth).
  if (active && active.id !== lastActiveId) {
    lastActiveId = active.id;
    const activeEl = tabsEl.querySelector('.tab.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  // Mid-drag push (tab-reorder slice): render() rebuilt every node — re-find
  // the dragged element by tab id and re-dress it, or the drag would drop.
  if (drag && drag.engaged) followDrag();
  updateFades();
}

// ---- grab-note input: swaps INTO the omnibox slot ----
// (the chrome UI only owns the top 76px — anything below is covered by the
// page's WebContentsView overlay, so a second row would be invisible.
// Sandboxed renderers have no prompt().)
// The take-over ALREADY happened when this opens (operator ruling: the use
// command effects immediately; the note is typed afterwards). Enter sends
// the note; Esc or clicking elsewhere skips it — the hold is not affected.
// Labelled ("reason → agent:") so the field identifies itself even
// mid-typing — the placeholder alone confused at least one operator
// (2026-11-30).
const noteLabel = document.createElement('span');
noteLabel.id = 'reason-label';
noteLabel.textContent = 'reason → agent:';
noteLabel.style.display = 'none';
const noteInput = document.createElement('input');
noteInput.id = 'reason-input';
noteInput.placeholder = 'why you took over (optional — Enter sends, Esc skips)';
noteInput.style.display = 'none';
const toolbarEl = document.getElementById('toolbar');
toolbarEl.insertBefore(noteLabel, omni);
toolbarEl.insertBefore(noteInput, omni);
let grabNoteTarget = null;

function openGrabNote(tabId) {
  if (renamingSession) closeRename();
  if (findingOpen) hideFind(true); // the slot belongs to the note now
  grabNoteTarget = tabId;
  omni.style.display = 'none';
  noteLabel.style.display = '';
  noteInput.style.display = '';
  noteInput.value = '';
  noteInput.focus();
  // re-assert shortly after: any pending focus handoff (window raise, view
  // swap) must not out-win the prompt — the operator should type immediately
  setTimeout(() => { if (grabNoteTarget === tabId) noteInput.focus(); }, 50);
}

function closeNote() {
  grabNoteTarget = null;
  noteLabel.style.display = 'none';
  noteInput.style.display = 'none';
  omni.style.display = '';
  noteInput.value = '';
}

noteInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && grabNoteTarget != null) {
    const reason = noteInput.value.trim();
    if (reason) window.terrarium.invoke('use_note', { id: grabNoteTarget, reason });
    closeNote();
  } else if (e.key === 'Escape') {
    closeNote();
  }
});
noteInput.addEventListener('blur', () => { if (grabNoteTarget != null) closeNote(); });

// ---- inline session-rename input: swaps INTO the omnibox slot ----
// Same 76px-chrome constraint as grab-note: no modal prompt() in sandboxed
// renderers and nothing below 76px is visible above the WebContentsView.
// Enter saves live to session.json; blank clears the label; Esc cancels.
const renameLabel = document.createElement('span');
renameLabel.id = 'rename-label';
renameLabel.textContent = 'session label:';
renameLabel.style.display = 'none';
const renameInput = document.createElement('input');
renameInput.id = 'rename-input';
renameInput.maxLength = 120;
renameInput.placeholder = 'Name this session (Enter saves, blank clears, Esc cancels)';
renameInput.style.display = 'none';
toolbarEl.insertBefore(renameLabel, omni);
toolbarEl.insertBefore(renameInput, omni);
let renamingSession = false;
let renameOpenedAt = 0;

function openRenameSession(currentLabel) {
  if (grabNoteTarget != null) closeNote();
  if (findingOpen) hideFind(true); // the slot belongs to the rename now
  renamingSession = true;
  renameOpenedAt = Date.now();
  omni.style.display = 'none';
  renameLabel.style.display = '';
  renameInput.style.display = '';
  renameInput.value = typeof currentLabel === 'string' ? currentLabel : (state.label || '');
  renameInput.focus();
  try { renameInput.select(); } catch {}
  setTimeout(() => {
    if (renamingSession) {
      renameInput.focus();
      try { renameInput.select(); } catch {}
    }
  }, 50);
}

function closeRename() {
  renamingSession = false;
  renameLabel.style.display = 'none';
  renameInput.style.display = 'none';
  omni.style.display = '';
  renameInput.value = '';
}

renameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && renamingSession) {
    const label = renameInput.value;
    closeRename();
    window.terrarium.invoke('rename_session', { label });
  } else if (e.key === 'Escape') {
    closeRename();
  }
});
renameInput.addEventListener('blur', () => {
  // Guard against transient Wayland focus handoff right after native menu dismissal
  if (renamingSession && (Date.now() - renameOpenedAt) > 150) closeRename();
});

// ---- find-in-page row: swaps INTO the omnibox slot (same 76px-chrome
// constraint as grab-note/rename — Chromium floats its find bar over the
// page, which this shell's layered views cannot show). Chrome parity:
// Enter = next, Shift+Enter = previous, Esc = close (match kept as a
// selection), reopening keeps the query. Clicks into the page or the rest
// of the toolbar close it — Chromium behavior for free via blur-close.
const findInput = document.createElement('input');
findInput.id = 'find-input';
findInput.placeholder = 'Find in page';
findInput.spellcheck = false;
findInput.style.display = 'none';
const findCount = document.createElement('span');
findCount.id = 'find-count';
findCount.style.display = 'none';
const mkFindBtn = (id, glyph, title) => {
  const b = document.createElement('button');
  b.id = id;
  b.className = 'find-btn';
  b.textContent = glyph;
  b.title = title;
  b.style.display = 'none';
  return b;
};
const findPrev = mkFindBtn('find-prev', '↑', 'Previous match (Shift+Enter)');
const findNext = mkFindBtn('find-next', '↓', 'Next match (Enter)');
const findClose = mkFindBtn('find-close', '×', 'Close find (Esc)');
toolbarEl.insertBefore(findInput, omni);
toolbarEl.insertBefore(findCount, omni);
toolbarEl.insertBefore(findPrev, omni);
toolbarEl.insertBefore(findNext, omni);
toolbarEl.insertBefore(findClose, omni);
let findingOpen = false;
let findDebounce = null;

// mousedown prevented → the buttons never take focus → clicking ↑/↓/×
// neither blurs the input (blur-close) nor steals keystrokes from it.
for (const b of [findPrev, findNext, findClose]) {
  b.onmousedown = (e) => e.preventDefault();
}
findPrev.onclick = () => window.terrarium.invoke('find_next', { forward: false });
findNext.onclick = () => window.terrarium.invoke('find_next', { forward: true });
findClose.onclick = () => hideFind(true);

function openFind() {
  if (grabNoteTarget != null) closeNote();
  if (renamingSession) closeRename();
  findingOpen = true;
  omni.style.display = 'none';
  findInput.style.display = '';
  findCount.style.display = '';
  findPrev.style.display = '';
  findNext.style.display = '';
  findClose.style.display = '';
  findInput.focus();
  try { findInput.select(); } catch {} // Chrome parity: reopening selects the query
  // re-assert shortly after — but FOCUS ONLY, never select(): a keystroke
  // that arrives inside this window would be selected by a second
  // select() and overwritten by the next key ('needle' → 'eedle', found
  // live 2026-12-09). The guard skips a field already focused.
  setTimeout(() => {
    if (findingOpen && document.activeElement !== findInput) findInput.focus();
  }, 50);
  // Reopen re-runs the cached query so highlights + count come back
  // without retyping (Chromium behavior).
  scheduleFindQuery();
}

/** Hide the row. notifyMain=true → also invoke find_close (main stops the
 *  search, keeps the match as a selection, and echoes chrome:find-hide —
 *  harmless here since hideFind re-enters as a no-op). */
function hideFind(notifyMain) {
  if (!findingOpen) return;
  findingOpen = false;
  if (findDebounce) { clearTimeout(findDebounce); findDebounce = null; }
  findInput.style.display = 'none';
  findCount.style.display = 'none';
  findPrev.style.display = 'none';
  findNext.style.display = 'none';
  findClose.style.display = 'none';
  omni.style.display = '';
  if (notifyMain) window.terrarium.invoke('find_close', {});
}

function scheduleFindQuery() {
  if (!findingOpen) return;
  if (findDebounce) clearTimeout(findDebounce);
  findDebounce = setTimeout(() => {
    findDebounce = null;
    window.terrarium.invoke('find_query', { text: findInput.value });
  }, 100);
}

findInput.addEventListener('input', scheduleFindQuery);
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    window.terrarium.invoke('find_next', { forward: !e.shiftKey });
  } else if (e.key === 'Escape') {
    hideFind(true);
  }
});
// Clicks into the page (window blur) or elsewhere in the toolbar
// (focusout with a relatedTarget outside the row) close the bar —
// Chromium's close-on-page-click, via the same blur semantics as
// grab-note. The buttons above never take focus, so they don't trigger it.
const inFindRow = (el) => el === findInput || el === findCount
  || el === findPrev || el === findNext || el === findClose;
findInput.addEventListener('focusout', (e) => {
  if (findingOpen && !inFindRow(e.relatedTarget)) hideFind(true);
});
window.addEventListener('blur', () => hideFind(true));

window.terrarium.findOpen(() => openFind());
window.terrarium.findHide(() => hideFind(false));
window.terrarium.findResult((d) => {
  findCount.textContent = (d && d.active) + '/' + ((d && d.matches) || 0);
});

pillEl.onclick = () => {
  const rect = pillEl.getBoundingClientRect();
  window.terrarium.invoke('open_session_menu', {
    x: Math.round(rect.left),
    y: Math.round(rect.bottom + 2),
  });
};

// ≡ page menu (save-page slice): opens the native page menu anchored at the
// button — same rect pattern as the session pill (pill onclick precedent).
const pageMenuEl = document.getElementById('page-menu');
pageMenuEl.onclick = () => {
  const rect = pageMenuEl.getBoundingClientRect();
  window.terrarium.invoke('open_page_menu', {
    x: Math.round(rect.left),
    y: Math.round(rect.bottom + 2),
  });
};

document.getElementById('newtab').onclick = () => window.terrarium.invoke('new_tab', {});
document.getElementById('back').onclick = () => window.terrarium.invoke('back', {});
document.getElementById('fwd').onclick = () => window.terrarium.invoke('forward', {});
document.getElementById('reload').onclick = () => window.terrarium.invoke('reload', {});

// Downloads button (downloads slice): toggle the pane; badge reflects the
// tracker push on chrome:downloads (active count + mean progress). Instant
// downloads complete before an active-count badge would ever be seen, so a
// fresh capture also flashes the glyph green for ~2.5s (lastCapturedAt).
const dlEl = document.getElementById('downloads');
const dlBadge = document.getElementById('dl-badge');
let dlFlashTimer = null;
dlEl.onclick = () => window.terrarium.invoke('toggle_downloads', {});
window.terrarium.downloads((d) => {
  const n = (d && d.badge && d.badge.active) || 0;
  dlEl.classList.toggle('has-active', n > 0);
  dlBadge.textContent = n > 99 ? '99+' : String(n);
  const fresh = d && d.lastCapturedAt && (Date.now() - d.lastCapturedAt) < 2500;
  dlEl.classList.toggle('has-captured', !!fresh);
  if (dlFlashTimer) { clearTimeout(dlFlashTimer); dlFlashTimer = null; }
  if (fresh) {
    dlFlashTimer = setTimeout(() => {
      dlFlashTimer = null;
      dlEl.classList.remove('has-captured');
    }, 2600);
  }
  dlEl.title = n > 0
    ? 'Downloads — ' + n + ' in progress (captured to MemoGarden)'
    : 'Downloads (captured to MemoGarden)';
});

// Blocked-hotkey chip (held-hotkeys slice): main pushes chrome:hotkey-blocked
// when a blocked hotkey (shield gate on the agent-held active tab) or an
// omnibox navigate (main's gate — binding null there) is refused. The pill
// never takes focus or clicks (pointer-events:none in the CSS); visible
// ~2.6s with the timer restarted on re-trigger (the downloads has-captured
// flash pattern). Text shape pinned by the slice note; hide rides
// style.display inline — no display:none CSS rule, so the tabstrip scanner
// contract (grab/release/close never hidden) stays untouched.
const chipEl = document.getElementById('hotkey-chip');
let chipTimer = null;
window.terrarium.hotkeyBlocked((d) => {
  const label = (d && d.label) || '';
  const binding = d && d.binding;
  chipEl.textContent = binding
    ? binding + ' — ' + label + ' is blocked while the agent holds this tab'
    : label + ' is blocked while the agent holds this tab';
  chipEl.style.display = 'block';
  if (chipTimer) { clearTimeout(chipTimer); chipTimer = null; }
  chipTimer = setTimeout(() => {
    chipTimer = null;
    chipEl.style.display = 'none';
  }, 2600);
});

omni.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    let input = omni.value.trim();
    // Ctrl+Enter: www + .com completion (Chromium behavior) — conservative:
    // bare-host-ish text only (no scheme, no spaces); prepend www. if
    // absent, append .com if the host still has no dot.
    if (e.ctrlKey && input && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) && !input.includes(' ')) {
      let host = input;
      if (!/^www\./i.test(host)) host = 'www.' + host;
      if (!host.includes('.')) host += '.com';
      input = host;
    }
    window.terrarium.invoke('navigate', { input });
    omni.blur();
  } else if (e.key === 'Escape') {
    omni.blur();
  }
});
