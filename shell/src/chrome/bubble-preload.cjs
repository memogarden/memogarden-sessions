'use strict';
// Status bubble relay preload (sandboxed, status-bubble slice). TWO jobs,
// nothing else — nothing is exposed to the bubble page (pure main-world
// preload; no contextBridge):
// 1. INPUT RELAY — pass-through ("equivalent" of setIgnoreMouseEvents, which
//    E45 lacks on views; probed 2026-12-28). Mouse/wheel input routed to the
//    bubble view by the window is reported to main, which mirrors it onto the
//    page webContents below (sendInputEvent — the house trusted-input path).
//    The bubble page never acts on input itself.
// 2. TEXT/FIT — main pushes the target URL; the preload paints it and
//    reports the fitted box size back (Chrome sizes the bubble to its text).
const { ipcRenderer } = require('electron');

// window-routed input → main's mirror. Coordinates are view-local CSS px
// (the same space bubbleBoundsFor maps from — main adds the view origin).
for (const type of ['mousemove', 'mousedown', 'mouseup', 'wheel']) {
  window.addEventListener(type, (e) => {
    try {
      ipcRenderer.send('status-bubble:input', {
        type,
        x: e.clientX,
        y: e.clientY,
        button: typeof e.button === 'number' ? e.button : 0,
        buttons: e.buttons,
        deltaX: e.deltaX || 0,
        deltaY: e.deltaY || 0,
      });
    } catch { /* never let relay errors surface into the page */ }
  });
}
// suppress the bubble page's own reactions (context menu, selection) — input
// belongs to the page below
window.addEventListener('contextmenu', (e) => e.preventDefault());

// target URL from main → paint + report fitted size (view bounds carry it).
// MEASUREMENT GOTCHA (found in the smoke, 2026-12-28): measuring the span in
// flow is circular — the view viewport clamps the flex item (max-width:100%
// + flex-shrink), so a 40px view measures a ~20px span and the bubble can
// never grow. Measure OFF-FLOW (absolute + hidden + unclamped), then restore.
ipcRenderer.on('status-bubble:url', (_e, url) => {
  const box = document.getElementById('box');
  const span = document.getElementById('url');
  if (!box || !span) return;
  span.textContent = String(url || '');
  span.title = String(url || '');
  const show = !!url;
  box.classList.toggle('on', show);
  let w = 0;
  if (show) {
    span.style.maxWidth = 'none';
    span.style.position = 'absolute';
    span.style.visibility = 'hidden';
    w = Math.ceil(span.getBoundingClientRect().width) + 20; // + 2 * 10px box padding
    span.style.maxWidth = '';
    span.style.position = '';
    span.style.visibility = '';
  }
  try { ipcRenderer.send('status-bubble:fit', { w }); } catch {}
});
