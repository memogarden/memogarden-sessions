"""bubble_records walk tests (whatsapp robustness slice, 2026-12-17).

The walk turns one open chat pane's DOM rows into structured records
(query + content verbs only, READ-ONLY). These tests replay canned
query responses shaped by the live probe (vocabulary of record:
root providers/whatsapp-importer/observations/
2026-12-17-community-rows-probe.md) — no browser, no daemon.

Pins: record field extraction (system flag/subtype, direction, author
block, ts, emoji alts, media, CTA chrome), body slicing from the pane
stream (the query verb's 300-char innerText cap makes row innerText
unusable for long bodies), chat_type from the header subline, and the
ok=False contract that asks the caller for a legacy fallback.
"""

import pytest

from memogarden_sessions import bubble_records as br
from memogarden_sessions.bubble_records import collect_bubble_records

W1 = "AAA111000000000000000001"
W2 = "AAA111000000000000000002"
W3 = "AAA111000000000000000003"
W4 = "AAA111000000000000000004"

PANE_TEXT = (
    "Yesterday\n"
    "Messages and calls are end-to-end encrypted. Only people in this chat can read, listen to, or share them. Learn more\n"
    "~Contact One\n"
    " added you to a group in the community: \n"
    "Redacted Subgroup 2027\n"
    "As a member, you can join groups in the community and get admin announcements.\n"
    "Your profile is visible to admins.\n"
    "Explore the community\n"
    "Contact One\n"
    "+65 9000 0001\n"
    + ("Long redacted paragraph line one of the school notice that keeps "
       "going well past the query verb's innerText cap so the body slice "
       "must come from the pane stream instead of the row text. " * 3) + "\n"
    "and a closing line after the long paragraph\n"
    "15:38\n"
    "Yes, still correct  No updates\n"
    "16:30\n"
    "Contact One\n"
    "+65 9000 0001\n"
    "16:31\n"
    "Type a message\n"
)


def m(tag="span", text="", **attrs):
    return {"tag": tag, "text": text, "attrs": attrs}


CANNED = {
    "rows": [
        {"tag": "div", "attrs": {"data-testid": f"conv-msg-{W1}",
                                 "data-id": W1},
         "text": "~Contact One\n added you to a group in the community: "
                 "\nRedacted Subgroup 2027\nAs a member, you can join "
                 "groups in the community and get admin announcements.\n"
                 "Your profile is visible to admins.\nExplore the community"},
        {"tag": "div", "attrs": {"data-testid": f"conv-msg-{W2}",
                                 "data-id": W2},
         "text": "Contact One\n+65 9000 0001\n" + PANE_TEXT[
             PANE_TEXT.index("Long redacted paragraph"):PANE_TEXT.index(
                 "Yes, still correct")].rstrip("\n")},
        {"tag": "div", "attrs": {"data-testid": f"conv-msg-{W3}",
                                 "data-id": W3},
         "text": "Yes, still correct  No updates\n16:30"},
        {"tag": "div", "attrs": {"data-testid": f"conv-msg-{W4}",
                                 "data-id": W4},
         "text": "Contact One\n+65 9000 0001\n16:31"},
    ],
    "struct": {
        W1: [
            m("div", "", **{"data-testid":
                            "subtype-sub_group_participant_add_rich"}),
            m("h3", "~Contact One\n added you to a group in the community: "
                    "\nRedacted Subgroup 2027",
              **{"data-testid": "community-message-card-heading"}),
            m("span", "Explore the community",
              **{"data-testid": "system-notification-cta-text"}),
            m("span", "~Contact One", **{"role": "link"}),
        ],
        W2: [
            m("span", "Contact One", **{"data-testid": "author",
                                        "aria-label": "Maybe Contact One"}),
            m("span", "+65 9000 0001", **{"data-testid": "author"}),
            m("div", "15:38", **{"data-testid": "msg-meta"}),
            m("img", "", alt="😊", **{"data-plain-text": "😊"}),
            m("span", "", **{"data-testid": "tail-in",
                             "data-icon": "tail-in"}),
            m("div", "", **{"data-pre-plain-text":
                            "[15:38, 16/12/2026] +65 9000 0001: "}),
        ],
        W3: [
            m("div", "16:30", **{"data-testid": "msg-meta"}),
            m("span", "", **{"data-testid": "tail-out",
                             "data-icon": "tail-out"}),
            m("span", "", **{"aria-label": "You:"}),
            m("span", "", **{"aria-label": " Read "}),
            m("img", "", alt="🙏", **{"data-plain-text": "🙏"}),
            m("div", "", **{"data-pre-plain-text":
                            "[16:30, 16/12/2026] JS Redacted: "}),
        ],
        W4: [
            m("span", "Contact One", **{"data-testid": "author"}),
            m("span", "+65 9000 0001", **{"data-testid": "author"}),
            m("div", "16:31", **{"data-testid": "msg-meta"}),
            m("div", "", **{"data-testid": "image-thumb",
                            "aria-label": "Open picture",
                            "role": "button"}),
        ],
    },
    "subtitle": "Contact A, ~ Contact Two, ~ Contact One, +65 9000 0002, You",
}


class FakeBridge:
    """Serves the canned responses keyed by selector shape."""

    _UNSET = object()

    def __init__(self, canned=CANNED, subtitle_text=_UNSET):
        self.fx = canned
        self.subtitle_text = (canned.get("subtitle")
                              if subtitle_text is self._UNSET
                              else subtitle_text)
        self.queries = []
        self.content_calls = 0

    def query(self, session, tab, selector, limit=50, attrs=None,
              html=False):
        self.queries.append(selector)
        if selector.startswith('div[data-testid^="conv-msg-"]') \
                and ":is(" not in selector:
            return {"matches": self.fx["rows"]}
        if selector == br.SUBTITLE_SELECTOR:
            if not self.subtitle_text:
                return {"matches": []}
            return {"matches": [m("span", self.subtitle_text,
                                  **{"data-testid": "chat-subtitle"})]}
        if ":is(" in selector and "conv-msg-" in selector:
            wid = selector.split("conv-msg-", 1)[1].split('"')[0]
            return {"matches": self.fx["struct"].get(wid, [])}
        raise AssertionError(f"unexpected selector {selector!r}")

    def content(self, session, tab):
        self.content_calls += 1
        return {"text": PANE_TEXT}


def test_record_fields_round_trip():
    env = collect_bubble_records(FakeBridge(), "wa", 1, pane_text=PANE_TEXT)
    assert env["ok"] is True
    assert env["chat_type"] == "group"
    assert env["header_subtitle"] == CANNED["subtitle"]
    recs = env["records"]
    assert [r["wa_id"] for r in recs] == [W1, W2, W3, W4]
    card, text, own, image = recs
    assert (card["type"], card["subtype"]) == \
        ("system", "sub_group_participant_add_rich")
    assert card["body"] == ("~Contact One added you to a group in the "
                            "community: Redacted Subgroup 2027")
    assert card["cta_texts"] == ["Explore the community"]
    assert (text["type"], text["direction"]) == ("user", "in")
    assert (text["author"], text["author_phone"]) == \
        ("Contact One", "+65 9000 0001")
    assert text["ts_text"] == "15:38"
    assert text["sent_at_full"] == "[15:38, 16/12/2026] +65 9000 0001: "
    assert (own["direction"], own["author"]) == ("out", None)
    assert own["emoji"] == ["🙏"]
    assert own["body"] == "Yes, still correct 🙏 No updates"
    assert (image["media"]) == [{"node": "image-thumb",
                                 "aria_label": "Open picture"}]
    assert image["body"] == ""  # author chrome + ts line stripped


def test_body_slices_from_pane_stream_past_the_300_cap():
    env = collect_bubble_records(FakeBridge(), "wa", 1, pane_text=PANE_TEXT)
    body = env["records"][1]["body"]
    assert len(body) > 300  # the row head itself is capped at 300
    assert body.startswith("Long redacted paragraph")
    assert body.endswith("and a closing line after the long paragraph")


def test_head_capped_at_300_still_slices():
    # the query verb truncates row innerText at 300 chars — the anchor is
    # the head's first lines, the body comes from the stream regardless
    canned = {
        "rows": [
            dict(CANNED["rows"][1], text=CANNED["rows"][1]["text"][:300]),
            CANNED["rows"][2],
            CANNED["rows"][3],
        ],
        "struct": {W2: CANNED["struct"][W2], W3: CANNED["struct"][W3],
                   W4: CANNED["struct"][W4]},
        "subtitle": CANNED["subtitle"],
    }
    env = collect_bubble_records(FakeBridge(canned), "wa", 1,
                                 pane_text=PANE_TEXT)
    assert env["ok"] is True
    body = env["records"][0]["body"]
    assert body.endswith("and a closing line after the long paragraph")


def test_direct_chat_no_subtitle():
    env = collect_bubble_records(FakeBridge(subtitle_text=None), "wa", 1,
                                 pane_text=PANE_TEXT)
    assert env["ok"] is True
    assert env["chat_type"] == "direct"
    assert env["header_subtitle"] is None


def test_no_rows_mounted_is_not_ok():
    agent = FakeBridge({"rows": [], "struct": {}, "subtitle": None})
    env = collect_bubble_records(agent, "wa", 1, pane_text=PANE_TEXT)
    assert env == {"ok": False, "reason": "no conv-msg rows mounted",
                   "chat_type": None, "header_subtitle": None,
                   "records": []}


def test_unanchorable_head_is_not_ok():
    # churn: the pane text moved between the settle read and the walk —
    # a row head that no longer anchors must NOT yield partial records
    env = collect_bubble_records(FakeBridge(), "wa", 1,
                                 pane_text="unrelated text\nType a message")
    assert env["ok"] is False
    assert "not anchored" in env["reason"]
    assert env["records"] == []


def test_content_fetched_when_pane_text_omitted():
    agent = FakeBridge()
    env = collect_bubble_records(agent, "wa", 1)
    assert agent.content_calls == 1
    assert env["ok"] is True


def test_verbs_are_query_only():
    # READ-ONLY contract: one rows query + one subtitle query + one
    # :is() query per row — never click/navigate/screenshot
    agent = FakeBridge()
    collect_bubble_records(agent, "wa", 1, pane_text=PANE_TEXT)
    assert agent.queries[0] == br.ROW_SELECTOR
    assert agent.queries[1] == br.SUBTITLE_SELECTOR
    struct_qs = [q for q in agent.queries if ":is(" in q]
    assert len(struct_qs) == 4
    assert all(q.startswith('div[data-testid="conv-msg-') for q in struct_qs)


def test_system_message_marker_is_a_subtype():
    canned = {
        "rows": [{"tag": "div", "attrs": {"data-testid": f"conv-msg-{W1}",
                                          "data-id": W1},
                  "text": "Messages and calls are end-to-end encrypted. "
                          "Only people in this chat can read, listen to, "
                          "or share them. Learn more"}],
        "struct": {W1: [
            m("span", "", **{"data-testid": "system_message"}),
            m("span", "Learn more",
              **{"data-testid": "system-notification-cta-text"}),
        ]},
        "subtitle": "Contact A, You",
    }
    env = collect_bubble_records(FakeBridge(canned), "wa", 1,
                                 pane_text=PANE_TEXT)
    rec = env["records"][0]
    assert rec["type"] == "system" and rec["subtype"] == "system_message"
    assert rec["body"].endswith("share them.")
    assert "Learn more" not in rec["body"]
