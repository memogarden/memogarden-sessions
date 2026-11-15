"""Mock bank for the Exhibit A co-control scenario.

Local, credential-free, deliberately trivial:

    /login      GET  form - any non-empty customer ID + password
    /auth       POST -> redirect /2fa
    /2fa        GET  6-digit code form (any 6 digits work)
    /verify     POST -> redirect /statement
    /statement  GET  account overview with TX- lines

Login state is a class-level flag (one mock "account" at a time; fine for
a single-operator scenario). Serves on 127.0.0.1, ephemeral port.
"""

from __future__ import annotations

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

PAGE = """<!doctype html><html><head><meta charset="utf-8">
<title>Meridian Bank - {title}</title>
<style>body{{font-family:system-ui,sans-serif;margin:3rem auto;max-width:32rem;
background:#f8fafc}}h1{{color:#0f766e}}input{{font-size:1.1rem;padding:8px;
width:100%;margin:.4rem 0}}button{{font-size:1.1rem;padding:8px 20px;
background:#0f766e;color:#fff;border:0;border-radius:6px;cursor:pointer}}
table{{border-collapse:collapse;width:100%}}td,th{{border:1px solid #cbd5e1;
padding:6px 10px;text-align:left}}</style></head><body>{body}</body></html>"""

LOGIN = PAGE.format(title="Sign in", body="""
<h1>Meridian Bank &mdash; Internet Banking</h1>
<form method="POST" action="/auth">
  <input id="username" name="username" placeholder="Customer ID">
  <input id="password" name="password" type="password" placeholder="Password">
  <button id="login" type="submit">Sign in</button>
</form>""")

TWOFactor = """
<h1>Two-factor authentication</h1>
<p>We sent a 6-digit code to your registered device.
(Any 6 digits work in this mock.)</p>
<form method="POST" action="/verify">
  <input id="code" name="code" inputmode="numeric" placeholder="000000">
  <button id="verify" type="submit">Verify</button>
</form>"""

STATEMENT = PAGE.format(title="Account overview", body="""
<h1>Account overview</h1>
<p>Statements for <b>demo-operator</b> &mdash; current account</p>
<table>
<tr><th>Reference</th><th>Description</th><th>Amount</th></tr>
<tr><td>TX-1001</td><td>Grocery run</td><td>-42.10</td></tr>
<tr><td>TX-1002</td><td>Salary</td><td>+2500.00</td></tr>
<tr><td>TX-1003</td><td>Bookshop</td><td>-18.50</td></tr>
</table>""")


class BankHandler(BaseHTTPRequestHandler):
    logged_in = False  # one mock account at a time

    def log_message(self, *args):
        pass

    def _page(self, body, code=200):
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.end_headers()

    def _form(self):
        length = int(self.headers.get("Content-Length", 0) or 0)
        return parse_qs(self.rfile.read(length).decode())

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/login"):
            self._page(LOGIN)
        elif path == "/2fa":
            if not BankHandler.logged_in:
                return self._redirect("/")
            self._page(PAGE.format(title="Two-factor", body=TWOFactor))
        elif path == "/statement":
            if not BankHandler.logged_in:
                return self._redirect("/")
            self._page(STATEMENT)
        else:
            self._page("not found", code=404)

    def do_POST(self):
        form = self._form()
        path = self.path.split("?")[0]
        if path == "/auth":
            if form.get("username", [""])[0].strip() and \
                    form.get("password", [""])[0].strip():
                BankHandler.logged_in = True
                return self._redirect("/2fa")
            return self._redirect("/")
        if path == "/verify":
            code = form.get("code", [""])[0].strip()
            if len(code) == 6 and code.isdigit():
                return self._redirect("/statement")
            return self._redirect("/2fa")
        self._page("not found", code=404)


def start_bank(port=0):
    httpd = ThreadingHTTPServer(("127.0.0.1", port), BankHandler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, "http://127.0.0.1:%d" % httpd.server_address[1]
