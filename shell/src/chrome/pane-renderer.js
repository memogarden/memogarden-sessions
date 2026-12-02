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
  // thin progress strip: visible while downloads are in flight; determinate
  // when totals are known, indeterminate animation otherwise
  const bar = document.getElementById('dlbar');
  const act = s.active || [];
  if (act.length) {
    bar.hidden = false;
    if (s.badge && s.badge.pct != null) {
      bar.classList.remove('indeterminate');
      bar.firstElementChild.style.width = Math.min(100, s.badge.pct) + '%';
    } else {
      bar.classList.add('indeterminate');
    }
  } else {
    bar.hidden = true;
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
