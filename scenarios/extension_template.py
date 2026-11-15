"""One-time template browser: operator installs password-manager extensions
from the Web Store; this script harvests them into the shared extensions
dir (~/.local/share/memogarden/extensions/<name>/) for per-session wiring.

Opens two Web Store tabs; polls the template profile for both installs;
copies each extension out; closes the browser. Re-runnable (re-harvests
on extension updates).
"""

from __future__ import annotations

import shutil
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

IDS = {
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa": "1password",
    "nngceckbapebfimnlniiiahkandclblb": "bitwarden",
}
STORE = {
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa":
        "https://chromewebstore.google.com/detail/"
        "1password-password-manager/aeblfdkhhhdcdjpifhhbdiojplfjncoa",
    "nngceckbapebfimnlniiiahkandclblb":
        "https://chromewebstore.google.com/detail/"
        "bitwarden-password-manager/nngceckbapebfimnlniiiahkandclblb",
}

TEMPLATE_ROOT = Path.home() / ".local/share/memogarden/extensions/template-profile"
DEST = Path.home() / ".local/share/memogarden/extensions"
TIMEOUT = 600  # 10 minutes of operator patience


def harvest(ext_id, short):
    hits = sorted(TEMPLATE_ROOT.glob("Default/Extensions/%s/*" % ext_id))
    if not hits:
        return False
    src = hits[-1]
    dest = DEST / short
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest)
    print("[harvest] %s -> %s" % (short, dest), flush=True)
    return True


def main() -> int:
    TEMPLATE_ROOT.mkdir(parents=True, exist_ok=True)
    DEST.mkdir(parents=True, exist_ok=True)

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            str(TEMPLATE_ROOT),
            headless=False,
            args=["--start-maximized", "--no-first-run",
                  "--no-default-browser-check", "--hide-crash-restore-bubble"],
            ignore_default_args=["--enable-automation"],
            no_viewport=True,
        )
        pages = list(ctx.pages)
        first = pages[0] if pages else ctx.new_page()
        first.goto(STORE[list(IDS)[0]], wait_until="load")
        for ext_id in list(IDS)[1:]:
            page = ctx.new_page()
            page.goto(STORE[ext_id], wait_until="load")
        print("[template] browser open - install BOTH extensions from the "
              "Web Store tabs (Add to Chrome each)", flush=True)

        pending = set(IDS)
        deadline = time.time() + TIMEOUT
        while pending and time.time() < deadline:
            for ext_id in list(pending):
                hits = list(TEMPLATE_ROOT.glob("Default/Extensions/%s/*" % ext_id))
                if hits:
                    pending.discard(ext_id)
                    print("[template] installed: %s" % IDS[ext_id], flush=True)
            if pending:
                time.sleep(2)
        for ext_id, short in IDS.items():
            harvest(ext_id, short)
        ctx.close()

    done = all((DEST / short).exists() for short in IDS.values())
    print("[template] %s" % ("all harvested" if done else "INCOMPLETE"), flush=True)
    return 0 if done else 1


if __name__ == "__main__":
    sys.exit(main())
