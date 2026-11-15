"""Headed Chrome session for the spike (google-chrome-stable via channel='chrome').

One persistent user-data-dir, one window, N tabs - the session entity the
RFC-013 daemon will own. Control state is SIGNALLED on the tab strip:

- tab-group colors via a tiny companion extension (spike/extension/):
  agent-held = green group, pending request = blinking yellow group,
  operator-held = ungrouped (no decoration - you know which tab you're on)
- favicon dot via CDP as a redundant per-tab signal

Agent-held tabs also get a transparent soft-lock pane: it swallows the
operator's physical keyboard/pointer input (inadvertent keystrokes), and
the first interception raises a toast with a Commandeer button. It does
NOT obstruct the agent, whose dispatch on locked tabs uses the Runtime
path (direct DOM actions, no hit-tested Input events).

The tab strip itself is not scriptable via CDP; a shipped extension is
the composition-safe hook. The daemon owns the browser process, so
loading it at launch is part of the session shape, not a user install.
"""

import functools
import http.server
import shutil
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
EXTENSION_DIR = HERE / "extension"
DEFAULT_PROFILE = HERE / "out" / "profile"
DEFAULT_PAGES = HERE / "pages"

FAVICON_JS = """(color) => {
  const old = document.getElementById('__mg_fav');
  if (old) old.remove();
  if (!color) return;
  const c = document.createElement('canvas');
  c.width = 32; c.height = 32;
  const ctx = c.getContext('2d');
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(16, 16, 14, 0, Math.PI * 2);
  ctx.fill();
  const link = document.createElement('link');
  link.id = '__mg_fav';
  link.rel = 'icon';
  link.href = c.toDataURL('image/png');
  document.head.appendChild(link);
}"""

PANE_JS = """() => {
  if (document.getElementById('__mg_pane')) return;
  const pane = document.createElement('div');
  pane.id = '__mg_pane';
  pane.style.cssText = 'position:fixed;inset:0;z-index:2147483646;'
    + 'background:transparent;cursor:not-allowed;';
  document.body.appendChild(pane);

  const showToast = () => {
    if (document.getElementById('__mg_toast')) return;
    const toast = document.createElement('div');
    toast.id = '__mg_toast';
    toast.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483647;'
      + 'display:flex;gap:10px;align-items:center;padding:10px 14px;border-radius:8px;'
      + 'background:rgba(15,23,42,.92);color:#e2e8f0;'
      + 'font:500 13px system-ui,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.4);';
    toast.appendChild(document.createTextNode('\\uD83E\\uDD16 agent-held \\u2014 input intercepted'));
    const btn = document.createElement('button');
    btn.textContent = 'Commandeer';
    btn.style.cssText = 'padding:4px 10px;border:0;border-radius:6px;'
      + 'background:#6d28d9;color:#fff;font:600 12px system-ui;cursor:pointer;';
    btn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      window.__mg_commandeer_request = true;
      toast.remove();
    };
    toast.appendChild(btn);
    document.body.appendChild(toast);
    setTimeout(() => { const t = document.getElementById('__mg_toast'); if (t) t.remove(); }, 3000);
  };

  const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); showToast(); };
  const types = ['pointerdown', 'mousedown', 'dblclick', 'contextmenu', 'wheel', 'touchstart'];
  types.forEach((t) => pane.addEventListener(t, swallow, true));
  const keySwallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); showToast(); };
  window.addEventListener('keydown', keySwallow, true);
  window.addEventListener('keypress', keySwallow, true);
  pane.__mg_cleanup = () => {
    window.removeEventListener('keydown', keySwallow, true);
    window.removeEventListener('keypress', keySwallow, true);
  };
}"""

PANE_REMOVE_JS = """() => {
  const p = document.getElementById('__mg_pane');
  if (p) { if (p.__mg_cleanup) p.__mg_cleanup(); p.remove(); }
  const t = document.getElementById('__mg_toast');
  if (t) t.remove();
}"""

# state -> (favicon color, control attribute for the extension bridge)
STATE_SIGNAL = {
    "agent": ("#16a34a", "agent"),
    "request": ("#eab308", "request"),
    "operator": (None, "operator"),
}


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


def _serve_pages(directory):
    handler = functools.partial(_QuietHandler, directory=str(directory))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, "http://127.0.0.1:%d" % httpd.server_address[1]


class Session:
    """One headed browser window holding all spike tabs."""

    def __init__(self, arbiter, profile_dir=None, pages_dir=None):
        self.arbiter = arbiter
        self.pages = {}  # tab_id -> page
        self._next_id = 1
        self._profile = Path(profile_dir or DEFAULT_PROFILE)
        self._pages_dir = Path(pages_dir or DEFAULT_PAGES)
        self._pw = None
        self._context = None
        self._httpd = None
        self._base_url = None
        arbiter.on_transition = self.refresh_tab

    def __enter__(self):
        shutil.rmtree(self._profile, ignore_errors=True)
        self._profile.mkdir(parents=True, exist_ok=True)
        self._httpd, self._base_url = _serve_pages(self._pages_dir)
        self._pw = sync_playwright().start()
        self._context = self._pw.chromium.launch_persistent_context(
            str(self._profile),
            channel="chrome",
            headless=False,
            args=[
                "--start-maximized",
                "--no-first-run",
                "--no-default-browser-check",
                "--hide-crash-restore-bubble",
                "--disable-extensions-except=" + str(EXTENSION_DIR),
                "--load-extension=" + str(EXTENSION_DIR),
            ],
            ignore_default_args=["--enable-automation"],
            no_viewport=True,
        )
        return self

    def __exit__(self, *exc):
        self.close()

    def open_tab(self, page_name, label):
        page = self._context.new_page()
        tab_id = self._next_id
        self._next_id += 1
        self.pages[tab_id] = page
        self.arbiter.register_tab(tab_id, label)
        page.on("load", lambda _page, t=tab_id: self.refresh_tab(t))
        page.goto(self._base_url + "/" + page_name, wait_until="load")
        self.refresh_tab(tab_id)
        return tab_id, page

    def refresh_tab(self, tab_id):
        """Re-apply all per-tab signaling for the current control state."""
        page = self.pages.get(tab_id)
        if page is None:
            return
        t = self.arbiter.tabs[tab_id]
        state = t.state
        if t.pending_request:
            state = "request"
        color, attr = STATE_SIGNAL[state]
        try:
            page.evaluate(FAVICON_JS, color)
            page.evaluate(
                "() => { document.documentElement.dataset.mgControl = %r; }" % attr)
            if t.state == "agent":
                page.evaluate(PANE_JS)
            else:
                page.evaluate(PANE_REMOVE_JS)
        except Exception as exc:
            print("  (tab refresh failed on tab %d: %s)" % (tab_id, exc))

    def close(self):
        try:
            if self._context:
                self._context.close()
        finally:
            if self._httpd:
                self._httpd.shutdown()
            if self._pw:
                self._pw.stop()
