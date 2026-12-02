'use strict';
// Download pane renderer: renders tracker snapshots pushed on pane:downloads.

function fmtBytes(n) {
  if (n == null) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function rowHtml(r) {
  let meta = '';
  let bar = '';
  if (r.state === 'active') {
    if (r.total) {
      meta = fmtBytes(r.received) + ' / ' + fmtBytes(r.total);
      bar = '<div class="bar"><i style="width:'
        + Math.min(100, Math.round((r.received / r.total) * 100)) + '%"></i></div>';
    } else {
      meta = fmtBytes(r.received) + ' — ' + (r.url ? esc(r.url) : '');
      bar = '<div class="bar indeterminate"><i></i></div>';
    }
  } else if (r.state === 'captured') {
    meta = '<span class="state-captured">✓ Captured → ' + esc(r.scopeLabel) + '</span>'
      + ' · ' + fmtBytes(r.size)
      + (r.dup ? ' · <span class="dup">re-download — already in MemoGarden (duplicate discarded at drain)</span>' : '');
  } else {
    meta = '<span class="state-failed">✕ Failed (' + esc(r.failState || 'interrupted') + ')</span>'
      + (r.url ? ' · ' + esc(r.url) : '');
  }
  return '<div class="row"><div class="name">' + esc(r.filename) + '</div>'
    + '<div class="meta">' + meta + '</div>' + bar + '</div>';
}

function render(s) {
  document.getElementById('scope').textContent = s.scopeLabel || 'Triage';
  // thin strip = DISMISSAL COUNTDOWN (operator ruling 2026-12-02): when a
  // closeAt deadline is armed (auto-opened pane, downloads quiet), the bar
  // depletes linearly to the auto-dismiss. Hidden while downloads are in
  // flight (no timer) and on pinned panes. Row bars carry download progress.
  const bar = document.getElementById('dlbar');
  const fill = bar.firstElementChild;
  const remain = s.closeAt ? s.closeAt - Date.now() : 0;
  if (s.closeAt && remain > 0) {
    bar.hidden = false;
    bar.classList.remove('indeterminate');
    fill.style.transition = 'none';
    fill.style.width = '100%';
    void fill.offsetWidth; // flush so the transition animates from full
    fill.style.transition = 'width ' + remain + 'ms linear';
    fill.style.width = '0%';
  } else {
    bar.hidden = true;
    fill.style.transition = 'none';
    fill.style.width = '0%';
  }
  const rows = document.getElementById('rows');
  const items = [].concat(s.active || []).concat(s.completed || []);
  if (!items.length) {
    rows.innerHTML = '<div class="empty">No downloads yet this session.</div>';
    return;
  }
  rows.innerHTML = items.map(rowHtml).join('');
}

window.terrariumPane.downloads(render);
document.getElementById('close').onclick = () => window.terrariumPane.close();
