"""Structured per-row capture for chat panes (bubble records, v2).

The whatsapp importer's robustness slice (2026-12-17, root brief
``notes/wa-robustness-brief.md``) moves message capture from the flat
content-verb text dump to per-row structured records: the DOM carries
alignment (own vs other), author blocks, system-row flags, media nodes
and emoji alts that text land provably loses (the "Luca - Gentleness
2027" mis-parse: system rows merged into user bubbles, an image row
invisible, own direction unknown).

READ-ONLY: ``query`` + ``content`` verbs only — the same ungated
introspection surface as snapshot/content (RFC-013 §12.4). Never
clicks, never downloads, never writes.

Vocabulary of record (live probe on the whatsapp session, 2026-12-17):
root repo ``providers/whatsapp-importer/observations/
2026-12-17-community-rows-probe.md``. Key anchors:

- message rows      ``div[data-testid^="conv-msg-"]`` (+ live ``data-id``)
- user bubble       ``[data-testid="msg-container"]``
- system rows       ``[data-testid="msg-notification-container"]`` with
  ``system_message`` or ``subtype-*`` nodes; system rows carry NO
  ``msg-meta`` (ts-less confirmed at the DOM level)
- author block      two ``[data-testid="author"]`` nodes (name, phone) on
  group bubbles; none on own rows
- direction         ``span[aria-label="You:"]`` + `` Read `` + ``tail-out``
  on own rows; ``tail-in`` + author nodes on incoming rows
- ts                ``[data-testid="msg-meta"]`` (as-shown "16:30");
  text bubbles also carry ``data-pre-plain-text="[HH:MM, DD/MM/YYYY]
  <sender>: "`` (media rows do not)
- emoji             ``img[alt][data-plain-text]`` (row innerText renders
  the img as a double-space hole)
- media             ``div[data-testid="image-thumb"][aria-label="Open picture"]``
- system CTA        ``[data-testid="system-notification-cta-text"]``
  (chrome — stripped from bodies)

Record shape (one per message row, DOM order)::

    {
      "wa_id": str|None,          # data-id == conv-msg testid id
      "type": "user" | "system",
      "subtype": str|None,        # system only: token after "subtype-"
      "direction": "out"|"in"|None,  # user rows only
      "author": str|None,         # first author node text
      "author_phone": str|None,   # second author node text when phone-shaped
      "body": str,                # chrome excluded; emoji re-injected
      "emoji": [str, ...],        # img alts, DOM order
      "ts_text": str|None,        # msg-meta text as shown
      "sent_at_full": str|None,   # raw data-pre-plain-text
      "media": [{"node": ..., "aria_label": ...}, ...],
      "cta_texts": [str, ...],
      "heading": str|None,        # community-message-card-heading text
    }

Bodies are sliced from the caller's pane text (the query verb caps
per-node text at 300 chars — long bodies would truncate), anchored on
each row's exact head; system rows skip the stream (their bodies are
short and assembled structurally). ``ok: False`` on any anchor failure —
the caller falls back to the legacy text parser (chain + fallback).
"""

from __future__ import annotations

import re

CONV_MSG_PREFIX = "conv-msg-"
ROW_SELECTOR = 'div[data-testid^="conv-msg-"]'
ROW_ATTRS = ("data-testid", "data-id")

# One structural-descendants query per row: authors, ts, direction,
# emoji, media, system flags, CTA texts, card heading, full-ts attr —
# every field the record needs, attributed to its row.
STRUCT_SELECTOR = (
    'div[data-testid="conv-msg-{wid}"] :is('
    '[data-testid="author"], '
    '[data-testid="msg-meta"], '
    '[data-testid="system_message"], '
    '[data-testid="system-notification-cta-text"], '
    '[data-testid^="subtype-"], '
    '[data-testid="community-message-card-heading"], '
    '[data-testid="image-thumb"], '
    '[data-testid="tail-in"], [data-testid="tail-out"], '
    "img[data-plain-text], "
    "[data-pre-plain-text], "
    'span[role="link"], '
    "span[aria-label]"
    ")"
)
STRUCT_ATTRS = ("data-testid", "aria-label", "alt", "data-plain-text",
                "data-icon", "data-pre-plain-text", "role")

SUBTITLE_SELECTOR = '[data-testid="chat-subtitle"]'

# Author phone shape (probe: "+65 9027 1699", "+65 9694 1936"). Strict
# leading-plus form — body text can contain bare "(96941936)" without
# the country code and must not classify.
_AUTHOR_PHONE_RE = re.compile(r"^\+\d[\d\s()-.]{2,20}\d$")

COMPOSE_MARKER = "Type a message"


def _text_of(match: dict) -> str:
    return (match.get("text") or "").strip()


def collapse_ws(s: str) -> str:
    return " ".join(s.split())


def strip_cta(text: str, cta_texts) -> str:
    """Remove chrome CTA strings (as standalone segments) from a system
    row's text — "Explore the community", "Send message history",
    "Learn more" (probe: they render inline or as trailing segments)."""
    out = text
    for cta in cta_texts or []:
        if not cta:
            continue
        out = out.replace(cta, " ")
    return collapse_ws(out)


class _RowAccum:
    """Per-row structural accumulator over one :is() query's matches."""

    def __init__(self) -> None:
        self.authors: list[str] = []
        self.ts: str | None = None
        self.ctas: list[str] = []
        self.emoji: list[str] = []
        self.media: list[dict] = []
        self.subtypes: set[str] = set()
        self.heading: str | None = None
        self.pre_plain: str | None = None
        self.tail: str | None = None
        self.you_marker = False
        self.link_texts: list[str] = []
        self.system_message = False

    def feed(self, match: dict) -> None:
        attrs = match.get("attrs") or {}
        tid = attrs.get("data-testid") or ""
        text = _text_of(match)
        if tid == "author":
            if text:
                self.authors.append(text)
        elif tid == "msg-meta":
            if text and self.ts is None:
                self.ts = text
        elif tid == "system_message":
            self.system_message = True
        elif tid == "system-notification-cta-text":
            if text:
                self.ctas.append(text)
        elif tid.startswith("subtype-"):
            self.subtypes.add(tid[len("subtype-"):])
        elif tid == "community-message-card-heading":
            if text and self.heading is None:
                self.heading = collapse_ws(text)
        elif tid == "image-thumb":
            self.media.append({"node": "image-thumb",
                               "aria_label": attrs.get("aria-label")})
        elif tid in ("tail-in", "tail-out"):
            self.tail = tid
        elif attrs.get("data-plain-text") is not None:
            alt = attrs.get("alt") or attrs.get("data-plain-text")
            if alt:
                self.emoji.append(alt)
        elif attrs.get("data-pre-plain-text") and self.pre_plain is None:
            self.pre_plain = attrs.get("data-pre-plain-text")
        elif attrs.get("role") == "link":
            if text:
                self.link_texts.append(text)
        elif not tid and attrs.get("aria-label"):
            if attrs.get("aria-label").strip() == "You:":
                self.you_marker = True


def _inject_emoji(body: str, alts: list[str]) -> str:
    """Replace successive double-space holes (the innerText rendering of
    emoji <img>s) with the alts, left to right; a filled hole keeps the
    surrounding word spacing (" 🙏 "), unmatched holes stay."""
    if not alts or "  " not in body:
        return body
    parts = body.split("  ")
    out = parts[0]
    for k in range(1, len(parts)):
        out += (" " + alts[k - 1] + " " if k - 1 < len(alts) else "  ") \
            + parts[k]
    return out


def _anchor_head(pane_text: str, head: str, search_from: int) -> int:
    """Position of a row's head in the pane stream, verified against the
    head's own prefix (the author name alone can appear inside a previous
    row's body — the first-line match alone would mis-anchor). -1 = not
    anchored (caller marks the walk not-ok → legacy fallback)."""
    if not head:
        return -1
    first = head.splitlines()[0].strip()
    if not first:
        return -1
    verify = head[:80]
    pos = pane_text.find(first, search_from)
    while pos >= 0 and pane_text[pos:pos + len(verify)] != verify:
        pos = pane_text.find(first, pos + 1)
    return pos


def collect_bubble_records(agent, session: str, tab: int,
                           pane_text: str | None = None, *,
                           limit: int = 200) -> dict:
    """Walk the open pane's message rows into structured records.

    ``pane_text`` is the caller's RAW (un-normalized) pane slice of the
    content text — body slicing anchors on it. When omitted, the full
    content text is fetched here (unsliced: caller beware).

    Returns the capture envelope::

        {"ok": bool, "reason": str|None, "chat_type": "group"|"direct"|None,
         "header_subtitle": str|None, "records": [...]}

    ``ok=False`` (no rows mounted, or any row head unlocatable in the
    stream) asks the caller to fall back to the legacy text parser.
    BridgeErrors from the agent propagate — the caller treats them like
    any other bridge failure.
    """
    r = agent.query(session, tab, ROW_SELECTOR, limit=limit,
                    attrs=list(ROW_ATTRS))
    row_matches = r.get("matches", [])
    if not row_matches:
        return {"ok": False, "reason": "no conv-msg rows mounted",
                "chat_type": None, "header_subtitle": None, "records": []}
    if pane_text is None:
        raw = agent.content(session, tab)
        pane_text = raw.get("text", "") if isinstance(raw, dict) else str(raw)

    sub = agent.query(session, tab, SUBTITLE_SELECTOR, limit=1,
                      attrs=["data-testid"])
    sub_matches = sub.get("matches") or []
    subtitle = _text_of(sub_matches[0]) if sub_matches else None
    chat_type = "group" if subtitle else "direct"

    records: list[dict] = []
    # Pass 1: structural accumulate + anchor every row head in the pane
    # stream (DOM order == stream order, so the scan is monotonic).
    search_from = 0
    accs: list[_RowAccum] = []
    heads: list[str] = []
    positions: list[int] = []
    for row in row_matches:
        attrs = row.get("attrs") or {}
        testid = attrs.get("data-testid") or ""
        wa_id = attrs.get("data-id") or (
            testid[len(CONV_MSG_PREFIX):] if testid.startswith(CONV_MSG_PREFIX)
            else None)
        head = (row.get("text") or "").strip()
        acc = _RowAccum()
        sr = agent.query(session, tab,
                         STRUCT_SELECTOR.format(wid=wa_id or testid),
                         limit=100, attrs=list(STRUCT_ATTRS))
        for m in sr.get("matches", []):
            acc.feed(m)
        accs.append(acc)
        heads.append(head)
        if acc.system_message or acc.subtypes:
            # system rows skip the stream (short structural bodies) but
            # still advance the monotonic scan past their own text
            anchored = _anchor_head(pane_text, head, search_from)
            if anchored < 0:
                return {"ok": False,
                        "reason": f"system row head not anchored: "
                                  f"{(head or '')[:60]!r}",
                        "chat_type": chat_type, "header_subtitle": subtitle,
                        "records": []}
            positions.append(anchored)
            search_from = anchored + 1
        else:
            anchored = _anchor_head(pane_text, head, search_from)
            if anchored < 0:
                return {"ok": False,
                        "reason": f"row head not anchored in pane text: "
                                  f"{(head or '')[:60]!r}",
                        "chat_type": chat_type, "header_subtitle": subtitle,
                        "records": []}
            positions.append(anchored)
            search_from = anchored + 1

    # Pass 2: build records; user bodies slice between consecutive row
    # anchors (the last runs to the compose marker or end of stream).
    for i, row in enumerate(row_matches):
        attrs = row.get("attrs") or {}
        testid = attrs.get("data-testid") or ""
        wa_id = attrs.get("data-id") or (
            testid[len(CONV_MSG_PREFIX):] if testid.startswith(CONV_MSG_PREFIX)
            else None)
        head = heads[i]
        acc = accs[i]
        is_system = bool(acc.system_message or acc.subtypes)
        if is_system:
            if acc.heading:
                body = collapse_ws(acc.heading)
            else:
                body = strip_cta(head, acc.ctas)
        else:
            start = positions[i]
            if i + 1 < len(positions):
                end = positions[i + 1]
            else:
                # last row: stop at the compose box (its placeholder line
                # and the footer menu chrome follow the pane rows)
                marker = pane_text.find(COMPOSE_MARKER, start + 1)
                end = marker if marker >= 0 else len(pane_text)
            body = pane_text[start:end].strip()
            body = _inject_emoji(body, acc.emoji)
            # strip author chrome + trailing ts line from the slice
            lines = body.splitlines()
            for al in acc.authors:
                if lines and lines[0].strip() == al:
                    lines.pop(0)
            if acc.ts and lines and lines[-1].strip() == acc.ts:
                lines.pop()
            body = "\n".join(lines).strip()

        author = acc.authors[0] if acc.authors else None
        author_phone = None
        if len(acc.authors) > 1 and _AUTHOR_PHONE_RE.match(acc.authors[1]):
            author_phone = acc.authors[1]
        direction = None
        if not is_system:
            if acc.you_marker or acc.tail == "tail-out":
                direction = "out"
            elif acc.tail == "tail-in" or author is not None:
                direction = "in"
        records.append({
            "wa_id": wa_id or None,
            "type": "system" if is_system else "user",
            "subtype": (sorted(acc.subtypes)[0] if acc.subtypes
                        else ("system_message" if acc.system_message
                              else None)),
            "direction": direction,
            "author": author,
            "author_phone": author_phone,
            "body": body,
            "emoji": acc.emoji,
            "ts_text": acc.ts,
            "sent_at_full": acc.pre_plain,
            "media": acc.media,
            "cta_texts": acc.ctas,
            "heading": acc.heading,
        })

    return {"ok": True, "reason": None, "chat_type": chat_type,
            "header_subtitle": subtitle, "records": records}
