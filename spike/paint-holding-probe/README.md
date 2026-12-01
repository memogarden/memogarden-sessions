# Paint-holding probe pack — input suppression on never-mapped windows (issue #28 follow-up)

Evidence pack for the finding recorded on
[#28](https://github.com/memogarden/memogarden-sessions/issues/28) and the
shell fix (`allow-pre-commit-input`, `3fc30d4`). Everything here is
standalone Electron 45.5.0 — no Terrarium, no memogarden code — so the
repro is upstream-ready once the filing gate (bottom) clears.

## Run

```bash
# terminal A — serve the probe dir over http (needed only by probe-http-partition.js)
python -m http.server 18743 --directory <this-dir>

# terminal B — one probe
ELECTRON_OZONE_PLATFORM_HINT=wayland /opt/terrarium/electron/terrarium <this-dir-with-package.json>
```

Each probe prints one JSON line with the trusted-event counters (`k` =
trusted keydowns, `p` = trusted pointerdowns; `1` = delivered, `0` =
suppressed). `page.html` counts `isTrusted` events only.

## What each probe isolates

| file | isolates | expected |
|---|---|---|
| `main.js` | plain `show:false` window, own webContents, `file://` — baseline | `k:1, p:1` (delivers) |
| `main-view.js` | WebContentsView child, `file://` — view architecture excluded | `k:1, p:1` |
| `main-bisect.js --bisect=sbx` | sandbox+contextIsolation+partition view, `file://` — prefs excluded; ALSO proves `visibilityState:"hidden"` pages DO receive input | `k:1, p:1` at `vis:"hidden"` |
| `partprobe.js` | **the conclusive standalone repro**: partition view + `http://` + `show:false` | `k:0, p:0` (suppressed — both Wayland and X11 backends) |
| `main-http.js` | own-webContents + view over `http://` (default session) | known environment quirk — see below |
| `inspector.mjs` | driver for the in-situ bisect on a live shell (`--inspect=9229`, `Runtime.evaluate` needs `process.mainModule.require`) | — |

## The evidence matrix (recorded 2026-12-01, Electron 45.5.0 on Plasma Wayland + XWayland)

| # | configuration | input |
|---|---|---|
| 1 | plain `show:false` + `file://` (own wc / view / in-live-app) | delivers |
| 2 | `show:false` + `file://` at `vis:"hidden"` | delivers |
| 3 | Terrarium boot tab / any tab + `http(s)://`, window never mapped | suppressed (keys, pointer; sendInputEvent AND CDP Input) |
| 4 | same tab, navigate `http` → `file://` | **revives instantly** |
| 5 | same tab, window mapped (reveal) | delivers |
| 6 | `allow-pre-commit-input` + `show:false` + `http` | delivers (Terrarium matrix) |
| 7 | standalone + `http` + `show:false` (no Terrarium) | suppressed |

Rows 3/4/6 came from the live Terrarium matrix (gate page + bridge verbs);
rows 1/2/7 from this pack (all standalone, no Terrarium code). Rows 4 is
the per-navigation discriminator; row 7 removes Terrarium entirely.

## Mechanism

Chromium paint holding: navigations suppress input ("pre-commit input")
until the navigation commits a frame. A never-mapped window produces no
compositor-driven commit, so http(s) navigations stay pre-commit forever.
`file://` navigations skip paint holding entirely. The same mechanism
electron#35155 traced to Chromium CL 3212624; `--allow-pre-commit-input`
is the WebDriver/Playwright-standard bypass and is what Terrarium now
ships before app ready (main.cjs, `3fc30d4`).

## Filing gate — do NOT file upstream until ALL of these clear

1. Run `partprobe.js` on stock `electron` (npm dist, not the renamed
   Terrarium binary) — excludes the Terrarium binary rename/--class.
2. Electron 44 and 46 one-run sanity (version breadth; only 45.5.0 today).
3. Verify the CDP leg under the fix: `Input.dispatchMouseEvent` on a
   never-mapped http tab WITH `allow-pre-commit-input` (sendInputEvent is
   verified; the CDP leg with the switch is not).
4. Bound the suppression: does an http tab on an unmapped window EVER
   release (long-wait test, e.g. 30 min)? (Observed suppressed at ~10 min
   in today's matrix; not bounded.)
5. Standalone-with-switch control: `allow-pre-commit-input` + `partprobe`
   → expect `k:1, p:1` (closes the last standalone A/B).
6. Then: minimal repro app cleanup (single file, both backends, both
   schemes), upstream issue with the matrix + pointers to #35155/CL
   3212624/PR #55667.

## Known environment quirk (documented so nobody chases it again)

From the ZCode Bash tool context, directly-spawned electron probes on the
DEFAULT session fail ALL http loads with `ERR_FAILED (-2)` — the
connection never reaches a simultaneously-reachable-by-curl server. The
same binary networks fine when spawned detached (Terrarium sessions) or
when the webContents uses a `partition` (hence `partprobe.js`). npm/git
networking from the same shell works. Do not chase this as part of the
paint-holding repro — use the partition view.