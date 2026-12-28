# Cert gate — main-frame TLS certificate errors need a Proceed path

Date: 2026-12-28 · Status: implemented; smoke PASS 319/319 unit; live outcome below (work branch `feat/cert-gate`)
Trigger: operator reported the router admin page (https://192.168.1.1/) renders blank white in Terrarium.

## Diagnosis (live-verified 2026-12-28)

**Router side (live probes):** it's a Netgear. `http://192.168.1.1/` 301-redirects to
`https://192.168.1.1/` (forced TLS upgrade by the router itself); the HTTPS endpoint
presents a **self-signed** certificate (`CN=www.routerlogin.net`, issuer = self, Netgear
stock cert, notBefore 2021-05-28); unauthenticated GET `/` returns a 401-status page
whose JS bounces to `/unauth.cgi`, which serves 200 + the real login form. So the page
loads fine in any browser once the cert warning is accepted — stock Chrome paints the
standard "Your connection is not private" interstitial (Advanced → Proceed to
192.168.1.1).

**Terrarium side (scratch session `router-cert-probe`, live via the bridge):** navigating
to the router URL lands on `chrome-error://chromewebdata/` with empty title/text and a
**blank-white** render (screenshot in the session's `screenshots/` dir). The shell has
**zero** certificate handling — grep over `shell/src` finds nothing matching
`certificate`; Electron's default rejects the cert → main-frame `did-fail-load` → a
`load_failed` fact fires (tabs.cjs:139 → onFail; the probe session's `events.jsonl`
carries `load_failed` with `error_code:-202`, `ERR_CERT_AUTHORITY_INVALID`), but the tab
renders an empty error page. Unlike stock Chromium, Electron paints no interstitial, so
there is nothing to click through. Net result: Terrarium cannot load the router admin
page at all today.

### Second wall — HTTP Basic auth challenge (live 2026-12-28, after first launch)

The router ALSO challenges with HTTP Basic auth before any page content:
`curl -kD- https://192.168.1.1/` → `HTTP/1.1 401 Unauthorized` +
`WWW-Authenticate: Basic realm="NETGEAR Orbi"` + `Set-Cookie: auth_token=…(JWT)` —
the operator's Firefox screenshot shows Firefox's **native Basic dialog** ("This site
is asking you to sign in", Username/Password) for exactly this challenge. The shell
has zero `login` handling (grep over `shell/src` → nothing), and Electron cancels
unhandled auth requests — so the cert gate alone leaves the router flow broken at the
auth step (Proceed → 401 Basic → cancelled → blank again). Electron 45 ships the
app-level `login` event with listener `(event, webContents|null,
authenticationResponseDetails, authInfo, callback)` — `webContents` can be **null**
for utility-process auth (electron.d.ts:601,611) — with default behavior "cancel all
authentications". Firefox shows the native Basic dialog; Electron ships none. So the
slice grows a second pane: a minimal Basic-auth prompt completing the full router
shape (self-signed cert + Basic challenge) end-to-end.

## Design — cert gate (pane-family overlay)

Scope: main-frame TLS certificate failures get a Terrarium-styled gate + explicit
Proceed path. Modeled on SaveModal (savemodal.cjs) — NOT a tab navigation (keeps the
omnibox and trajectory clean; held.html/pane.cjs precedent).

**New module `shell/src/certgate.cjs`** — two parts:

1. **Pure logic (plain-node unit-testable, downloads.cjs precedent):**
   - `isGateableCode(code)` — gateable = the ERR_CERT_* family where an override is
     meaningful: −200 COMMON_NAME_INVALID, −201 DATE_INVALID, −202 AUTHORITY_INVALID,
     −203 WEAK_SIGNATURE_ALGORITHM, −206 WEAK_KEY, −207 NAME_CONSTRAINT_VIOLATION,
     −210 VALIDITY_TOO_LONG, −211 CERTIFICATE_TRANSPARENCY_REQUIRED, −212
     SYMANTEC_LEGACY. Explicitly NOT gateable: ERR_SSL_PROTOCOL_ERROR (−106) and
     everything else — an override cannot help those (protocol-level breakage, not
     trust). `certificate-error` events carry the error as a NAME string
     (electron.d.ts:347) while `did-fail-load` carries the numeric code (−202), so the
     predicate accepts the numeric and bare-name forms. CORRECTION (live 2026-12-28):
     the OBSERVED app-level string is `net::`-prefixed —
     `net::ERR_CERT_AUTHORITY_INVALID` — which would NOT match the bare-name table;
     harmless to gating (the gate keys on did-fail-load numerics only — the string
     form rides the payload display), but the "accepts both forms" claim holds only
     for the bare d.ts shape, not the observed wire string.
   - `hostPortFor(url)` → `host:port` storage key, lowercased host, https/wss default
     port 443 (http 80), IPv6 literals kept in Node's bracketed form (`[v6]:port`) —
     one pinned storage form, produced identically on both sides so keys round-trip.
     No-host URLs (about:blank, file://) → null (nothing to key a grant on).
   - Grant store: `grant(wcId, hostPort)` / `hasGrant(wcId, hostPort)` /
     `dropWebContents(wcId)` — in-memory `Map<wcId, Set<hostPort>>`, dies with the
     shell. A grant exists ONLY after an explicit Proceed click — no auto-grant on
     retry/navigation; agent `navigate` to the same URL re-fails into the gate
     (agents cannot reach chrome overlays — that lane is a named follow-up, not
     built here). Scoped per tab webContents + host:port, so subresource loads from
     the same host:port pass too (the Netgear page pulls css/js from the router).
     Tab close drops the tab's grants (onWcDisposed hook — covers close() AND the
     promoteOnscreen recreate); a leak until shell exit would be acceptable but the
     hook makes both `views.delete` sites clean.
   - LIVE AMENDMENT (smoke probe, 2026-12-28): once a Proceed's `callback(true)`
     lands, **Chromium caches the cert exception session-wide** (profile network
     context, in-memory) — a fresh tab to the same host then loads WITHOUT
     re-failing, outside our store's control. Our store stays load-bearing as the
     gatekeeper (the exception cache only warms through an accepted verification,
     which only our handler can mint), but the EFFECTIVE grant after any Proceed is
     session-wide until shell restart. The smoke pins this (fresh tab → no gate)
     instead of asserting the unsupportable per-tab re-gate.
   - LIVE AMENDMENT (smoke, 2026-12-28): the overlays' hide() flips `visible` FIRST
     — removing a FOCUSED WebContentsView fires a synchronous artifact `blur`
     (found live: it re-entered hide(), double-emitted close events, and in the
     remount path cleared the JUST-SET pending — a ghost gate that swallowed the
     next Proceed). The remount itself suppresses its own artifact blur
     (`_remounting` guard); savemodal.cjs carries the same latent pattern
     (harmless there — no pending record to lose — left untouched).
2. **`CertGate` overlay class** (SaveModal template): deps `{surface, win, log, tabs}`;
   view via `surface.view.createPane(preload)`; `chrome/cert-gate.html` +
   `chrome/certgate-preload.cjs`; bounds cover the page area below the chrome strip
   (pageBoundsFor parity, HEADER_H=76 — an interstitial stands in for the failed
   page, unlike the save dialog's centered box); `visible` flips BEFORE `syncBounds`
   (the dead-⤓ lesson, pane.cjs comment); close contract = the ext-popup-overlay one
   (Esc via before-input-event, blur, tab switch, window resize — main wires
   tabs.onTabActivated/onWindowResize exactly as for savemodal).
   Shows over the failed tab, and only if that tab IS the active tab at failure time
   (background-tab cert failures just record `load_failed` — the gate is
   operator-only in v1). Payload: failed URL, error code/desc, cert subject/issuer
   common names from the certificate-error `certificate` struct (fallback to
   code/desc when unknown; the tabs.cjs stash is trusted only when its URL's
   host:port matches the failing URL's — redirects must not smuggle another host's
   cert identity). Buttons: **Proceed anyway** → `grant(wc.id, hostPortFor(url))` →
   hide → `wc.loadURL(originalUrl)`; **Go back** → hide only. Emits
   `cert_gate_shown {url, error_code, subject, issuer}` and
   `cert_gate_decided {url, action:'proceed'|'dismiss'}` via log.emit
   (pane_toggled/save_modal_* precedent — diagnostic events, never silent); hide
   itself emits `cert_gate_closed {reason}` (save_modal_closed parity).

**Wiring:** tabs.cjs `create()` adds a `certificate-error` listener that does NOT
preventDefault (default rejection stands) and stashes
`t.certError = {url, errorCode, subject, issuer}` (last-error-wins, subresource
errors also stash); `did-fail-load` keeps `onFail` and adds the gate handoff
(main-frame + `isGateableCode(code)` + active tab) through a `this.onCertGate` hook
— same decoupling pattern as `onPageLoaded`/`onFoundInPage`. main.cjs instantiates
`CertGate` next to SaveModal (~line 350), stashes `globalThis.__terrariumCertGate`
(savemodal precedent, main.cjs:357), and registers `cert_gate_proceed` /
`cert_gate_dismiss` on the `chrome:invoke` seam exactly like
`save_modal_confirm`/`save_modal_cancel` (chrome-preload.cjs `window.terrarium.invoke`
→ surface.ipc `chrome:invoke`). A new `app.on('certificate-error')` handler
(electron.d.ts:341 — `(event, wc, url, error: string, certificate, callback,
isMainFrame)`) answers grant hits with `event.preventDefault(); callback(true)` and
everything else with `callback(false)` — today's default rejection preserved
explicitly; subresource loads from a granted host:port pass on the same key.

**Trajectory/facts:** NO new fact kinds; `load_failed` unchanged;
`cert_gate_shown`/`cert_gate_decided` are diagnostic events on the existing log
stream. The gate is an overlay — no navigation to it, omnibox keeps the failed URL,
no visit fact for the gate itself.

## Design — auth pane (the Basic-auth prompt, same family)

**New module `shell/src/authpane.cjs`** + `chrome/auth-pane.html` +
`chrome/authpane-preload.cjs`, the same SaveModal/pane family (shared close
contract; bounds ride tabs.onLayout; visible-before-syncBounds; centered dialog
box — save-modal geometry). `app.on('login')` dispatch (pinned):

- `webContents == null` (utility process) OR `authInfo.isProxy` → immediate
  `callback()` (cancel — exactly today's unhandled behavior, no pane). Pinned as the
  pure predicate `AuthPane.shouldPane(webContents, authInfo)`.
- Server Basic/Digest challenge on a tab load: `event.preventDefault()`, pane shows
  over that tab — active-tab-only, same rule as the cert gate (background-tab
  challenges just `callback()`). Payload `{host, port, realm, scheme}` — **NO
  credentials ever enter payloads, events, or logs**; the login `callback` is held
  only in main-process memory on the pending record.
- **Sign in** → `callback(username, password)` (fields read at click time), hide,
  `auth_prompt_decided {host, action:'signin'}`. **Cancel** → `callback()`, hide,
  `auth_prompt_decided {host, action:'cancel'}`. Show emits
  `auth_prompt_shown {host, port, realm, scheme}`; hide emits
  `auth_prompt_closed {reason}` (cert_gate_closed parity).
- A failed auth re-challenges → the pane re-shows (Firefox parity; no retry counting
  in v1). A second challenge while the pane is visible REPLACES the payload and
  rebinds the pending callback (last-wins). A close-contract hide (Esc/blur/
  tab-switch/resize) cancels the unanswered `callback()` — an unanswered callback
  would hang the load forever. Cancel hands the auth error back to the page:
  Chromium COMMITS a net-error page for the attempted URL (visit fact fires,
  omnibox shows the URL) — "the load never completes" honestly means no
  fixture content ever renders, not "no URL shows" (that is the router's
  blank-white symptom).
- `globalThis.__terrariumAuthPane` test hook (savemodal precedent);
  `auth_pane_signin`/`auth_pane_cancel` handlers on the same `chrome:invoke` seam
  family as cert gate proceed/dismiss.

## Test plan

- **Unit** `shell/test/certgate.test.mjs` (node --test, plain-node, existing
  `test/*.test.mjs` style): isGateableCode boundaries (−202 gateable; −106/−3/
  garbage not); hostPortFor (IP literal, explicit port, default 443, case, IPv6
  bracket form, no-host null); grant/hasGrant/dropWebContents lifecycle; CertGate
  state machine over stub deps (savemodal.test.mjs makeDeps idiom); AuthPane's
  shouldPane/bounds/callback-consumption rules in `shell/test/authpane.test.mjs`
  (credentials never appear in emitted events).
- **E2E smoke** `shell/test/smoke.cert-gate.e2e.mjs`, modeled on
  `test/smoke.save-page.e2e.mjs`: committed fixtures
  `test/fixtures/cert-gate/{key.pem,cert.pem}` (self-signed, CN=localhost, generated
  once with openssl); three HTTPS endpoints — plain marker, Basic realm="Fixture"
  (admin:fixturepass → marker), Basic realm="Fixture-Wrong" (always-failed creds).
  Legs: navigate → `load_failed` + `cert_gate_shown` → Proceed via the REAL seam
  (`window.terrarium.invoke('cert_gate_proceed')` from the chrome page — the
  save_modal_confirm seam) → marker text renders → `cert_gate_decided proceed`;
  fresh tab → gate re-shows (no grant leak across wcIds) → dismiss →
  `cert_gate_decided dismiss` → re-navigate re-fails (no grant); router-shaped flow:
  cert gate → Proceed → `auth_prompt_shown` → Sign in via the real seam → marker →
  `auth_prompt_decided signin`; wrong creds → re-challenge → pane re-shows →
  Cancel → `auth_prompt_decided cancel`, load never completes. Scratch `--root`
  only — never touches operator sessions.

## Live outcome on the trigger router (2026-12-28)

Live verification against the REAL https://192.168.1.1/ with this branch's
shell, plus a standalone always-accept Electron probe:

1. **The gate works exactly as designed against the router:** load_failed −202 →
   cert_gate_shown (subject/issuer = www.routerlogin.net) → Proceed → reload.
2. **The reload then fails with −181 ERR_SSL_KEY_USAGE_INCOMPATIBLE** — not in the
   gateable set, and hard in a worse way: a standalone probe whose app-level
   certificate-error listener unconditionally `preventDefault()`s and
   `callback(true)`s EVERY error still ended
   `DID-FAIL-LOAD -181 ERR_SSL_KEY_USAGE_INCOMPATIBLE https://192.168.1.1/`,
   and the recorded cert-events show ONLY
   `CERT-EVENTS-SEEN ["net::ERR_CERT_AUTHORITY_INVALID"]` (note the `net::`
   prefix at app level). **certificate-error never fires for KEY_USAGE at all —
   the enforcement sits in the cert verifier with no API hook** (HSTS-style
   deliberately non-overridable).
3. **Why the cert trips it:** `openssl x509 -ext keyUsage` on the router cert
   (CN=www.routerlogin.net, notBefore 2021) shows `Key Encipherment, Data
   Encipherment` — **no Digital Signature**, which modern Chromium requires for
   TLS server auth. This hits every Chromium-family browser (Terrarium AND stock
   Chrome); Firefox's stack tolerates it (the operator's Firefox screenshot
   shows the Basic dialog fine).
4. **No HTTP escape:** every http:// path (including /unauth.cgi) 301s to https
   (curl -D- probes).

Net: the gate + auth pane are correct and live-verified for the general case
(smoke PASS — ordinary self-signed + Basic flows), but the NAMED trigger router
is unreachable in any Chromium-family browser, full stop. The only theoretical
hook left is `session.setCertificateVerifyProc` — it replaces verification
wholesale but must answer synchronously, so pausing it for a user dialog stalls
every load on the session; deliberately NOT built (named escape hatch only).
The operator's working path for THIS router today: Firefox.

Post-proceed UX wart, noted for the record: a Proceed into a verifier-fatal
cert lands on a blank error tab again — one more data point for the
already-named general non-cert/net-error page-surface follow-up, not new
scope.
