"""Headed Chrome session for the spike (google-chrome-stable via channel='chrome').

One browser process, one window, N tabs - the session entity the RFC-013
daemon will own. Control state is SIGNALLED via a badge injected into each
page; the badge is cosmetic - the arbiter stays the source of truth.
"""

from playwright.sync_api import sync_playwright

BADGE_JS = """(cfg) => {
  const old = document.getElementById('__mg_badge');
  if (old) old.remove();
  const d = document.createElement('div');
  d.id = '__mg_badge';
  d.style.cssText = 'position:fixed;top:14px;right:14px;z-index:2147483647;'
    + 'padding:10px 16px;border-radius:8px;color:#fff;'
    + 'font:600 14px/1.2 system-ui,sans-serif;'
    + 'box-shadow:0 2px 12px rgba(0,0,0,.4);pointer-events:none;';
  d.textContent = cfg.text;
  d.style.background = cfg.bg;
  document.body.appendChild(d);
}"""

AGENT_BADGE = {"text": "\U0001F916 AGENT has control  -  take it back: seize <tab>", "bg": "#6d28d9"}
REQUEST_BADGE = {"text": "\U0001F916 agent requesting control  -  approve: grant <tab>", "bg": "#b45309"}
OPERATOR_BADGE = {"text": "\U0001F464 YOU (operator)", "bg": "#15803d"}


def badge_cfg(arbiter, tab_id):
    t = arbiter.tabs[tab_id]
    if t.state == "agent":
        return AGENT_BADGE
    if t.pending_request:
        return REQUEST_BADGE
    return OPERATOR_BADGE


class Session:
    """One headed browser window holding all spike tabs."""

    def __init__(self, arbiter):
        self.arbiter = arbiter
        self.pages = {}  # tab_id -> page
        self._next_id = 1
        self._pw = None
        self._browser = None
        self._context = None
        arbiter.on_transition = self.refresh_badge

    def __enter__(self):
        self._pw = sync_playwright().start()
        self._browser = self._pw.chromium.launch(
            channel="chrome",
            headless=False,
            args=[
                "--start-maximized",
                "--no-first-run",
                "--no-default-browser-check",
                "--hide-crash-restore-bubble",
            ],
            ignore_default_args=["--enable-automation"],
        )
        self._context = self._browser.new_context(no_viewport=True)
        return self

    def __exit__(self, *exc):
        self.close()

    def open_tab(self, url, label):
        page = self._context.new_page()
        tab_id = self._next_id
        self._next_id += 1
        self.pages[tab_id] = page
        self.arbiter.register_tab(tab_id, label)
        page.on("load", lambda _page, t=tab_id: self.refresh_badge(t))
        page.goto(url, wait_until="load")
        self.refresh_badge(tab_id)
        return tab_id, page

    def refresh_badge(self, tab_id):
        page = self.pages.get(tab_id)
        if page is None:
            return
        try:
            page.evaluate(BADGE_JS, badge_cfg(self.arbiter, tab_id))
        except Exception as exc:
            print("  (badge inject failed on tab %d: %s)" % (tab_id, exc))

    def close(self):
        try:
            if self._browser:
                self._browser.close()
        finally:
            if self._pw:
                self._pw.stop()
