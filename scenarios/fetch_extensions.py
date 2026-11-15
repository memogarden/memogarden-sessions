"""Fetch password-manager extensions from Google's update CDN and unpack.

The Chrome Web Store refuses inline installs on unbranded Chromium (client
hints say 'Chromium'; the store wants 'Google Chrome'). But Google's own
update2 endpoint serves the raw CRX for any extension id — and CRX3 is a
fixed header + a plain zip. So: fetch, strip header, unzip into
~/.local/share/memogarden/extensions/<name>/ for per-session loading via
the manifest extra_extensions mechanism. Re-runnable (updates).
"""

from __future__ import annotations

import io
import json
import struct
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

EXTENSIONS = {
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa": "1password",
    "nngceckbapebfimnlniiiahkandclblb": "bitwarden",
}

DEST = Path.home() / ".local/share/memogarden/extensions"
UPDATE_URL = "https://clients2.google.com/service/update2/crx"


def prodversion() -> str:
    """Version string from our pinned chromium build (store needs a modern
    prodversion to serve the current CRX)."""
    from memogarden_sessions.runtime import find_chromium
    out = subprocess.run([str(find_chromium()), "--version"],
                         capture_output=True, text=True).stdout
    for token in out.split():
        if token[0].isdigit() and "." in token:
            return token
    return "159.0.8154.6"


def fetch_crx(ext_id: str, version: str) -> bytes:
    url = (UPDATE_URL
           + "?response=redirect&acceptformat=crx2,crx3"
           + "&prodversion=" + version
           + "&x=id%3D" + ext_id + "%26installsource%3Dondemand%26uc")
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = resp.read()
    if data[:4] != b"Cr24":
        raise RuntimeError("did not receive a CRX (got %.1f KiB, magic %r)"
                           % (len(data) / 1024, data[:4]))
    return data


def unpack_crx(data: bytes, dest: Path) -> str:
    header_len = struct.unpack("<I", data[8:12])[0]
    zip_data = data[12 + header_len:]
    with zipfile.ZipFile(io.BytesIO(zip_data)) as z:
        z.extractall(dest)
    manifest = json.loads((dest / "manifest.json").read_text())
    return manifest.get("version", "?")


def main() -> int:
    version = prodversion()
    print("[fetch] chromium prodversion:", version)
    DEST.mkdir(parents=True, exist_ok=True)
    ok = True
    for ext_id, short in EXTENSIONS.items():
        dest = DEST / short
        print("[fetch] %s (%s)..." % (short, ext_id))
        try:
            data = fetch_crx(ext_id, version)
            ver = unpack_crx(data, dest)
            print("[fetch] %s -> %s (store version %s)"
                  % (short, dest, ver), flush=True)
        except Exception as exc:
            ok = False
            print("[fetch] %s FAILED: %s" % (short, exc), flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
