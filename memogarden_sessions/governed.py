"""Governed sessions: the daemon's view of a live, co-controlled browser.

Wraps one user-data-dir (from the store) in an async-Playwright persistent
context and wires in everything the spike proved: the per-tab arbiter,
tab-strip signaling via the companion extension, and the soft-lock pane.

Unlike the spike's fixed tabs, real sessions have users opening and
closing tabs freely - every page entering or leaving the context is
registered or unregistered on the arbiter, with the fact logged.

Playwright is async because the daemon is a single asyncio loop: page
events must pump while the daemon idles between commands, which the sync
API cannot do. Favicons are never touched (RFC-013 §12.2).
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import re
import time
from pathlib import Path

from memogarden_sessions.arbiter import AGENT, Arbiter
from memogarden_sessions.runtime import sigterm_and_wait
from memogarden_sessions.store import Session, cmdline_contains, _now_iso

EXTENSION_DIR = Path(__file__).resolve().parent / "extension"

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
  ['pointerdown', 'mousedown', 'dblclick', 'contextmenu', 'wheel', 'touchstart']
    .forEach((t) => pane.addEventListener(t, swallow, true));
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

# ---- snapshot / act-by-ref -------------------------------------------------
# The walker runs in EVERY frame (cross-origin included - CDP frame evaluate
# does not respect same-origin, which is exactly how bank login widgets become
# visible). Elements are marked with data-mg-ref attributes; action verbs
# address refs as [data-mg-ref="f1e12"] attribute selectors, so refs are the
# single addressing scheme across frames.

SNAPSHOT_JS = """(prefix) => {
  document.querySelectorAll('[data-mg-ref]').forEach(
    (el) => el.removeAttribute('data-mg-ref'));
  const out = [];
  const els = document.querySelectorAll(
    'a,button,input,select,textarea,[role],[onclick],[ng-click],'
    + 'h1,h2,h3,iframe,label,[contenteditable],mat-card');
  els.forEach((el) => {
    if (out.length >= 150) return;
    const tag = el.tagName.toLowerCase();
    const ref = prefix + 'e' + (out.length + 1);
    el.setAttribute('data-mg-ref', ref);
    let role = el.getAttribute('role') || tag;
    if (tag === 'input') {
      role = el.type === 'password' ? 'textbox(secret)'
        : (el.type === 'checkbox' ? 'checkbox' : 'textbox');
    } else if (tag === 'a') {
      role = 'link';
    } else if (tag.startsWith('h')) {
      role = 'heading';
    } else if (tag === 'iframe') {
      role = 'frame';
    }
    const name = (el.getAttribute('aria-label')
      || el.getAttribute('placeholder')
      || el.getAttribute('title')
      || (el.innerText || '').trim()
      || '').slice(0, 60);
    const value = (tag === 'input' || tag === 'textarea')
      ? (el.value || '').slice(0, 40) : '';
    out.push({
      ref,
      role,
      name,
      value,
      href: tag === 'a' ? (el.getAttribute('href') || '').slice(0, 70) : '',
    });
  });
  return out;
}"""

CLEAR_REFS_JS = """() => {
  document.querySelectorAll('[data-mg-ref]').forEach(
    (el) => el.removeAttribute('data-mg-ref'));
}"""

FILL_JS = """(cfg) => {
  const el = document.querySelector(cfg.sel);
  if (!el) throw new Error('no element ' + cfg.sel);
  el.focus();
  el.value = cfg.val;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}"""

CLICK_JS = """(cfg) => {
  const el = document.querySelector(cfg.sel);
  if (!el) throw new Error('no element ' + cfg.sel);
  el.click();
}"""

FOCUS_JS = """(cfg) => {
  const el = document.querySelector(cfg.sel);
  if (!el) throw new Error('no element ' + cfg.sel);
  el.focus();
}"""


def _label_for(url: str) -> str:
    tail = url.rsplit("/", 1)[-1] or url
    return (tail or "tab")[:24]


# Visit-history edge policy (ingestion register C3, pass-3 defaults): the
# browser's own chrome and blank tabs are not visits; everything else
# counts — SPA route changes included (framenavigated fires for them),
# reloads kept (facts are observations), full URLs incl. query strings.
SKIP_URL_PREFIXES = ("chrome://", "chrome-error://", "about:", "devtools://",
                     "view-source:", "edge:")


def _visitable_url(url: str) -> bool:
    return bool(url) and not url.startswith(SKIP_URL_PREFIXES)


class GovernedSession:
    """One live browser governed by an arbiter. Created per `open`."""

    def __init__(self, store_session: Session, pw):
        self.s = store_session
        self.pw = pw
        self.context = None
        self.pages = {}  # tab_id -> page
        self._next_id = 1
        self.extension_ok = False
        self.arbiter = Arbiter(
            self.s.dir / "events.jsonl", on_transition=self._schedule_refresh)

    # ------------------------------------------------------------ lifecycle

    async def launch(self, urls=()):
        # NOTE: URLs are never passed as launch args - Playwright forbids
        # page-opening arguments in launch_persistent_context. Also: closing
        # the context's auto-created blank page would close the (one-window)
        # browser - so the blank page is ADOPTED as the first tab instead
        # (urls[0] is navigated into it), never closed.
        ext_dirs = [str(EXTENSION_DIR)] + list(
            self.s.read_manifest().get("extra_extensions", []))
        joined = ",".join(ext_dirs)
        args = [
            "--start-maximized",
            "--no-first-run",
            "--no-default-browser-check",
            "--hide-crash-restore-bubble",
            # explicit restore: pref-driven restore proved unreliable under
            # playwright launch; this switch makes reopen deterministic
            "--restore-last-session",
            "--disable-extensions-except=" + joined,
            "--load-extension=" + joined,
        ]
        self.context = await self.pw.chromium.launch_persistent_context(
            str(self.s.profile),
            headless=False,
            args=args,
            ignore_default_args=["--enable-automation"],
            no_viewport=True,
            accept_downloads=True,
        )
        self.context.on("page", self._on_page)
        self.context.on("download",
                        lambda dl: asyncio.ensure_future(
                            self._save_download(dl)))

        # Adopt EVERY page that already exists here - restored-session tabs
        # are created during browser startup, BEFORE this subscription, and
        # never fire "page" events (verified: they showed up as
        # UNREGISTERED pages). Only pages created from now on arrive via
        # the event.
        initial = list(self.context.pages)
        for page in initial:
            await self._adopt(page)
        first = initial[0] if initial else await self.context.new_page()
        if not urls and len(initial) > 1:
            # restore brought real tabs home; drop the auto-created blank
            # (safe - it is not the last page, so the browser stays alive)
            for page in initial:
                if page.url in ("about:blank", "chrome://new-tab-page/"):
                    try:
                        await page.close()
                    except Exception:
                        pass
                    break
        if urls:
            try:
                await first.goto(urls[0], wait_until="load")
            except Exception:
                pass
        for url in urls[1:]:
            page = await self.context.new_page()  # adopted via the event
            try:
                await page.goto(url, wait_until="load")
            except Exception:
                pass

    async def _save_download(self, download):
        """Downloads land in the session's own dir, with the provenance the
        Core drain needs (RFC-013 §8 / ingestion register C1): a
        download_captured event carries origin URL, capture time, who held
        the downloading tab, size and content type. The drain folds this
        into the Attachment fact's metadata (D2), so nothing here needs to
        reach Core - cache semantics: this dir drains and empties."""
        ddir = self.s.dir / "downloads"
        ddir.mkdir(parents=True, exist_ok=True)
        name = download.suggested_filename or "download"
        try:
            await download.save_as(str(ddir / name))
        except Exception as exc:
            print("[daemon] download capture failed (%s): %s" % (name, exc),
                  flush=True)
            return
        try:
            size = (ddir / name).stat().st_size
        except OSError:
            size = None
        try:
            url = download.url
        except Exception:
            url = None
        mime = mimetypes.guess_type(name)[0]
        manifest = self.s.read_manifest()
        self.arbiter.emit(
            "download_captured",
            actor=self._download_controller(download),
            filename=name, url=url, size=size, content_type=mime,
            captured_at=_now_iso(),
            session=self.s.name, machine=manifest.get("machine"))
        print("[daemon] download captured: %s" % name, flush=True)

    def _download_controller(self, download) -> str:
        """Who held the tab that started this download (operator/agent);
        'unknown' if the page is no longer registered."""
        try:
            page = download.page
        except Exception:
            return "unknown"
        for tab_id, p in self.pages.items():
            if p is page:
                control = self.arbiter.tabs.get(tab_id)
                return control.state if control else "unknown"
        return "unknown"

    async def inspect_listeners(self, tab_id, selector):
        """DevTools-grade introspection: event listeners attached to the
        element, the document, and the window - plus whether the field
        currently holds a value (did our programmatic set stick?)."""
        page = self.page_for(tab_id)
        cdp = await self.context.new_cdp_session(page)
        try:
            out = {}
            ev = await cdp.send("Runtime.evaluate", {
                "expression": "(() => { const el = document.querySelector(%s);"
                              " return el ? el.value.length : -1; })()"
                              % json.dumps(selector),
                "returnByValue": True,
            })
            out["value_len_now"] = ev.get("result", {}).get("value")

            targets = [
                ("element", "document.querySelector(%s)" % json.dumps(selector)),
                ("document", "document"),
                ("window", "window"),
            ]
            for label, expr in targets:
                result = await cdp.send("Runtime.evaluate",
                                        {"expression": expr,
                                         "returnByValue": False})
                obj_id = result.get("result", {}).get("objectId")
                if not obj_id:
                    out[label] = "not found"
                    continue
                listeners = await cdp.send(
                    "DOMDebugger.getEventListeners", {"objectId": obj_id})
                out[label] = sorted({l.get("type")
                                     for l in listeners.get("listeners", [])})
            return out
        finally:
            try:
                await cdp.detach()
            except Exception:
                pass

    async def agent_type_clipboard(self, tab_id, target):
        """Defeat keystroke-tracking forms (UOB): type TRUSTED key events
        (CDP Input pipeline, isTrusted=true) character by character, with
        the daemon reading the OS clipboard and feeding characters in
        daemon memory. The secret never crosses to the agent, and is
        never logged. Keystroke listeners at document/window level fire
        naturally, so the app's own buffer builds up like real typing.
        """
        page = self.page_for(tab_id)
        sel = self._selector_for(target)

        async def action():
            # CRITICAL (verified live on UOB): trusted keyboard events are
            # DROPPED for background tabs - bring the target tab to the
            # front before typing or the keystrokes vanish silently.
            await page.bring_to_front()
            import shutil
            import subprocess
            origin = page.url
            try:
                await self.context.grant_permissions(
                    ["clipboard-read", "clipboard-write"], origin=origin)
            except Exception:
                pass
            secret = None
            for cmd in (["wl-paste", "--no-newline"],
                        ["xclip", "-selection", "clipboard", "-o"],
                        ["xsel", "-b", "-o"]):
                if shutil.which(cmd[0]):
                    out = subprocess.run(cmd, capture_output=True,
                                         text=True, timeout=5)
                    if out.returncode == 0 and out.stdout.strip():
                        secret = out.stdout.rstrip("\n")
                        break
            if not secret:
                # no OS clipboard tool - read through the page's own
                # clipboard API (permission granted above); the text still
                # only reaches daemon memory, never the agent
                try:
                    secret = await page.evaluate(
                        "async () => await navigator.clipboard.readText()")
                except Exception as exc:
                    raise RuntimeError(
                        "clipboard unreadable: no wl-paste/xclip/xsel and "
                        "page clipboard API refused (%s)" % exc)
            if not secret:
                raise RuntimeError("clipboard is empty")

            # focus the field, then trusted keystrokes through the browser
            await self._eval_frames(page, FOCUS_JS, {"sel": sel})
            await page.keyboard.type(secret, delay=45)
            n = len(secret)
            secret = None  # drop it from daemon memory immediately
            try:
                self.context.clear_permissions()
            except Exception:
                pass
            return "typed %d chars (trusted keystrokes)" % n

        return await self.agent_dispatch(
            tab_id, action, "type clipboard into " + target)

    async def close(self, timeout: float = 15.0):
        """Close the browser via SIGTERM (complete crash-classified
        snapshot - see runtime.sigterm_and_wait), then dispose the
        Playwright context. context.close() alone is NOT used: its CDP
        teardown closes pages one-by-one, producing a PARTIAL session
        snapshot (verified: restore then returned 1 of 2 tabs)."""
        pid = self.s.read_manifest().get("pid")
        if pid and cmdline_contains(pid, str(self.s.profile)):
            sigterm_and_wait(pid, str(self.s.profile), timeout)
        if self.context is not None:
            try:
                await self.context.close()
            except Exception:
                pass
            self.context = None

    # ------------------------------------------------- agent work surface

    def page_for(self, tab_id):
        page = self.pages.get(tab_id)
        if page is None:
            raise RuntimeError("no tab %r in this session" % tab_id)
        return page

    @staticmethod
    def _selector_for(target):
        """Unified addressing: refs (`ref:e12` or bare `e12`/`f1e3` as
        returned by snapshot) -> the marked attribute selector; anything
        else passes through as a plain CSS selector."""
        if target.startswith("ref:"):
            target = target[4:]
        if re.match(r"^(f\d+)?e\d+$", target):
            return '[data-mg-ref="%s"]' % target
        return target

    async def _eval_frames(self, page, js, arg):
        """Evaluate in the main frame first; on failure, every other frame.
        Cross-origin frames included (CDP frame evaluate ignores same-origin
        - that is how bank login widgets become reachable). Returns
        (result, frame_url); raises the last error if every frame fails."""
        last = None
        ordered = [page.main_frame] + \
            [f for f in page.frames if f is not page.main_frame]
        for frame in ordered:
            try:
                result = await frame.evaluate(js, arg)
                return result, frame.url
            except Exception as exc:
                last = exc
        raise last

    async def agent_dispatch(self, tab_id, coro_fn, description):
        """Gated agent dispatch, async form of Arbiter.guarded: runs
        coro_fn() iff the tab is agent-held; refuses + logs otherwise."""
        t = self.arbiter.tabs.get(tab_id)
        if t is None or t.state != AGENT:
            return self.arbiter.refuse_dispatch(
                tab_id, "held by %s" % (t.state if t else "nobody"))
        await coro_fn()
        return True

    async def agent_navigate(self, tab_id, url):
        page = self.page_for(tab_id)

        async def action():
            await page.goto(url, wait_until="load")

        return await self.agent_dispatch(tab_id, action,
                                         "navigate " + url[:40])

    async def agent_fill(self, tab_id, target, value):
        page = self.page_for(tab_id)
        sel = self._selector_for(target)

        async def action():
            # Runtime path (direct DOM) - pane-safe by design; frames looped
            await self._eval_frames(page, FILL_JS,
                                    {"sel": sel, "val": value})

        return await self.agent_dispatch(tab_id, action, "fill " + target)

    async def agent_click(self, tab_id, target):
        page = self.page_for(tab_id)
        sel = self._selector_for(target)

        async def action():
            await self._eval_frames(page, CLICK_JS, {"sel": sel})
            # a click often navigates; settle so subsequent reads/acts
            # see the new page instead of racing it
            try:
                await page.wait_for_load_state("load", timeout=8000)
            except Exception:
                pass

        return await self.agent_dispatch(tab_id, action, "click " + target)

    async def agent_paste(self, tab_id, target):
        """Paste the OS clipboard into a field WITHOUT the secret crossing
        the agent/daemon boundary: navigator.clipboard.readText() runs
        inside the browser; only the character count comes back. Bypasses
        sites that block paste events (no paste event is dispatched).
        All frames searched (main frame first).
        """
        page = self.page_for(tab_id)
        sel = self._selector_for(target)

        async def action():
            # trusted input (keyboard) only lands on the ACTIVE tab -
            # bring ours forward so dispatch isn't dropped
            await page.bring_to_front()
            js = """async (cfg) => {
                const el = document.querySelector(cfg.sel);
                if (!el) throw new Error('no element ' + cfg.sel);
                el.focus();
                const text = await navigator.clipboard.readText();
                el.value = text;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return text.length;
            }"""
            try:
                await self.context.grant_permissions(
                    ["clipboard-read", "clipboard-write"], origin=page.url)
            except Exception:
                pass
            result, _frame = await self._eval_frames(page, js, {"sel": sel})
            try:
                self.context.clear_permissions()
            except Exception:
                pass
            return "pasted %d chars" % result

        return await self.agent_dispatch(
            tab_id, action, "paste clipboard into " + target)

    async def read_content(self, tab_id):
        """Introspection - deliberately UNGATED: control gates input,
        not reads (RFC-013 §5)."""
        page = self.page_for(tab_id)
        try:
            title = await page.title()
            text = await page.evaluate(
                "() => document.body ? document.body.innerText.slice(0, 4000) : ''")
            return {"title": title, "url": page.url, "text": text}
        except Exception as exc:
            return {"error": str(exc)}

    async def snapshot(self, tab_id):
        """Accessibility-ish tree with STABLE element refs (ungated
        introspection). Walks EVERY frame - cross-origin included, which is
        how bank login widgets become visible. Refs are frame-qualified
        (e12 = main frame, f1e3 = frame 1) and valid until the next
        snapshot or navigation. Act on them with target='ref:e12' on any
        dispatch verb; the walker marks elements with data-mg-ref
        attributes and the verbs address them as attribute selectors.
        """
        page = self.page_for(tab_id)
        entries = []
        for fi, frame in enumerate(page.frames):
            if frame.url == "about:blank":
                continue
            prefix = "" if frame is page.main_frame else "f%d" % fi
            try:
                entries.extend(await frame.evaluate(SNAPSHOT_JS, prefix))
            except Exception:
                continue  # chrome:// and dead frames are skipped
        return entries

    async def wait_for(self, tab_id, text=None, selector=None, timeout=10.0):
        """Ungated: poll every frame until text or selector appears."""
        page = self.page_for(tab_id)
        sel = self._selector_for(selector) if selector else None
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for frame in page.frames:
                try:
                    if sel and await frame.evaluate(
                            "(s) => !!document.querySelector(s)", sel):
                        return {"found": True, "via": "selector"}
                    if text and await frame.evaluate(
                            "(t) => (document.body ? document.body.innerText"
                            + " : '').includes(t)", text):
                        return {"found": True, "via": "text"}
                except Exception:
                    continue
            await asyncio.sleep(0.3)
        return {"found": False, "timeout": timeout}

    async def screenshot(self, tab_id, full_page=False):
        """Visual verification: PNG saved into the session's screenshots/
        dir; returns the path (multimodal agents can Read it)."""
        page = self.page_for(tab_id)
        sdir = self.s.dir / "screenshots"
        sdir.mkdir(parents=True, exist_ok=True)
        path = sdir / ("shot-%s.png" % time.strftime("%H%M%S"))
        await page.screenshot(path=str(path), full_page=full_page)
        return {"path": str(path), "bytes": path.stat().st_size}

    # ------------------------------------------------- element enumeration

    ENUM_JS = """() => {
      const els = document.querySelectorAll(
        'a,button,[role=button],input[type=button],input[type=submit],mat-card');
      return Array.from(els).slice(0, 100).map((el, i) => ({
        i,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || '').trim().slice(0, 60),
        label: (el.getAttribute('aria-label') || el.getAttribute('title') || '').slice(0, 60),
        href: (el.getAttribute('href') || '').slice(0, 80),
        cls: ((el.className || '') + '').slice(0, 50),
      }));
    }"""

    async def list_elements(self, tab_id):
        """Ungated introspection: interactive elements with stable
        per-enumeration indices; click_element_at() re-enumerates and
        clicks by index, so indices are valid within one page state."""
        page = self.page_for(tab_id)
        try:
            return await page.evaluate(self.ENUM_JS)
        except Exception as exc:
            return {"error": str(exc)}

    async def click_element_at(self, tab_id, index):
        """Gated dispatch: re-enumerate, click the element at `index`."""
        page = self.page_for(tab_id)

        async def action():
            clicked = await page.evaluate(
                """(idx) => {
                    const els = document.querySelectorAll(
                      'a,button,[role=button],input[type=button],input[type=submit],mat-card');
                    const el = els[idx];
                    if (!el) throw new Error('no element at index ' + idx);
                    el.click();
                    return (el.innerText || '').trim().slice(0, 60);
                }""", index)
            print("[daemon] clicked [%s]: %s" % (index, clicked), flush=True)
            try:
                await page.wait_for_load_state("load", timeout=8000)
            except Exception:
                pass

        return await self.agent_dispatch(tab_id, action,
                                         "click element #%d" % index)

    # ------------------------------------------------------------------ tabs

    def _on_page(self, page):
        asyncio.ensure_future(self._adopt(page))

    async def _adopt(self, page):
        if any(p is page for p in self.pages.values()):
            return  # already adopted (event + manual path can overlap)
        tab_id = self._next_id
        self._next_id += 1
        self.pages[tab_id] = page
        self.arbiter.register_tab(tab_id, _label_for(page.url))
        page.on("close", lambda _page, t=tab_id: self._drop(t))
        # Visit history (register C3): restored-session tabs never fire
        # page events, so their reopening URL is recorded here at adoption;
        # subsequent navigations arrive via the frame hook below.
        page.on("framenavigated",
                lambda frame, p=page, t=tab_id: self._on_frame_navigated(p, t, frame))
        url = page.url
        if _visitable_url(url):
            asyncio.ensure_future(
                self._emit_visit(page, time.time(), url, "unknown"))
        await self.refresh_tab(tab_id)

    def _on_frame_navigated(self, page, tab_id, frame):
        """Main-frame navigations only — the visit unit is the page, not
        its iframes (bank login widgets live in frames and must not
        pollute history)."""
        if frame is not page.main_frame:
            return
        url = frame.url
        if not _visitable_url(url):
            return
        control = self.arbiter.tabs.get(tab_id)
        actor = control.state if control else "unknown"
        asyncio.ensure_future(self._emit_visit(page, time.time(), url, actor))

    async def _emit_visit(self, page, nav_ts, url, actor):
        """Append a page_visited lifecycle event (register C3: per-
        navigation PageVisit feedstock). Title is read after a short
        stabilization — cross-document loads settle, same-document
        (SPA) returns immediately; failures leave title None."""
        title = None
        try:
            await asyncio.wait_for(
                page.wait_for_load_state("domcontentloaded"), timeout=3)
            title = await page.title()
        except Exception:
            pass
        manifest = self.s.read_manifest()
        self.arbiter.emit(
            "page_visited", actor=actor, url=url, title=title,
            visited_at=_now_iso(), nav_ts=round(nav_ts, 3),
            session=self.s.name, machine=manifest.get("machine"))

    def _drop(self, tab_id):
        if tab_id in self.pages:
            del self.pages[tab_id]
            self.arbiter.unregister_tab(tab_id)

    async def tab_states(self):
        out = []
        adopted = {}
        for tab_id, page in self.pages.items():
            adopted[id(page)] = tab_id
        for tab_id, page in sorted(self.pages.items()):
            t = self.arbiter.tabs.get(tab_id)
            try:
                title = await page.title()
            except Exception:
                title = "?"
            out.append({
                "tab": tab_id,
                "title": title[:40] or _label_for(page.url),
                "url": page.url,
                "state": t.state if t else "?",
                "pending": bool(t and t.pending_request),
            })
        for page in self.context.pages:
            if id(page) not in adopted:
                # invariant check: a live page we never registered
                out.append({
                    "tab": None,
                    "title": "UNREGISTERED PAGE",
                    "url": page.url,
                    "state": "?",
                    "pending": False,
                })
        return out

    # ------------------------------------------------------------- signaling

    def _schedule_refresh(self, tab_id):
        asyncio.ensure_future(self.refresh_tab(tab_id))

    async def refresh_tab(self, tab_id):
        page = self.pages.get(tab_id)
        if page is None:
            return
        t = self.arbiter.tabs.get(tab_id)
        if t is None:
            return
        state = "request" if t.pending_request else t.state
        try:
            if page.url.startswith(("http://", "https://", "file://")):
                await self._check_extension(page)
            await page.evaluate(
                "() => { document.documentElement.dataset.mgControl = %r; }" % state)
            if t.state == "agent":
                await page.evaluate(PANE_JS)
            else:
                await page.evaluate(PANE_REMOVE_JS)
        except Exception:
            pass  # pages navigate/crash constantly; signaling is best-effort

    async def _check_extension(self, page):
        if self.extension_ok:
            return
        try:
            v = await page.evaluate(
                "() => document.documentElement.getAttribute('data-mg-bridge')")
        except Exception:
            return
        if v:
            self.extension_ok = True
            print("[daemon] companion extension live - tab-strip signaling armed")
