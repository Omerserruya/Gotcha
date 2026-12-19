#!/usr/bin/env python3
"""v4 acceptance check: the nine zero-fault mechanism classes (Omer, 2026-12-19).

Every class must be ZERO for v4 to pass. The same checks run on v3's export
as the baseline: they must catch the must-catch fixtures there, or the check
itself is wrong.

Inputs (JSON lines, standard library only, no dependencies):
  --messages  one row per message: {t, c, ch, at, d, src, type, body, trace}
              (export_week.sql's shape; `at` is Israel time "MM-DD HH:MM").
              v3's trace sits on the AI message; v4 rows may carry
              trace.engine == "v4" (the V4Trace in reply-engine/v4/contract.ts).
  --v4        optional: V4Trace rows (audit_logs action 'ai.v4.turn',
              metadata->'trace'), joined to the messages by conversationId and
              inboundIds/startedAt. In shadow the v4 turn replaces v3's for
              the checks; v3's own messages stay for the context.
  --ids       optional: the conversation ids to keep (one per line).
  --fixtures  optional: "class<TAB>convId" lines that MUST be caught.

Output: a per-class count, per tenant, with evidence lines (masked: digit
runs of 7+ and emails), and the fixture check. Exit 1 if any fixture is
missed (in --baseline mode), or if any class is non-zero (in --gate mode).
"""
from __future__ import annotations

import argparse
import collections
import json
import re
import sys
from dataclasses import dataclass, field
from typing import Any

CLASSES = {
    1: "a needed hand-over dropped",
    2: "a hand-over on small talk, or on a fact a search would have found",
    3: "'not carried / not found' with no catalogue search, or after a tool failure",
    4: "a reply cut, truncated or reworded by a gate",
    5: "time wrong (not Israel time, or a bare hour not read as today)",
    6: "an idle reminder after an end, or a resolved conversation left open",
    7: "card text echoed as a message, or a double reply",
    8: "a fact or commitment with no source",
    9: "a turn with no trace",
}

# ---------------------------------------------------------------- lexicons
HAND_LINE = re.compile(r"מעביר(?:ים|ה)? אות|נציג(?:ה)? (?:אנושי|יחזור|תחזור|יחזרו)|יחזרו אליך|נעביר לצוות|הצוות יחזור|a (?:team member|person) will")
NEED_HUMAN = [
    ("asked_for_person", re.compile(r"נציג|לדבר עם (?:מישהו|בן אדם|אדם)|לשוחח עם|ליצ(?:ו)?ר (?:איתי )?קשר|קשר טלפו|טלפנוי|מה (?:ה)?טלפון שלכם|מספר הטלפון שלכם|speak to (?:a )?(?:person|human|agent)")),
    ("missing_confirmation", re.compile(r"לא קיבלתי (?:אישור|קישור|חשבונית)|מחכה כבר|ממתינה כבר|ממתין כבר")),
    ("callback", re.compile(r"תחזרו אלי|שיחזרו אלי|תתקשרו|להתקשר אלי|שיתקשרו|חזרה טלפונית|שיחה טלפונית|call me( back)?")),
    ("pickup_today", re.compile(r"(?:אגיע|נגיע|אבוא|אעבור).{0,40}(?:לאסוף|איסוף)|(?:לאסוף|איסוף).{0,30}היום")),
    ("order_cancel", re.compile(r"לבטל (?:את )?ה?הזמנה|ביטול (?:ה)?הזמנה|cancel (?:my )?order")),
    ("order_change", re.compile(r"לשנות (?:את )?(?:ה?הזמנה|ה?כתובת|ה?מידה)|להחליף (?:את )?ה?(?:מידה|צבע) בהזמנה")),
    ("refund", re.compile(r"החזר כספי|זיכוי|להחזיר את הכסף|refund")),
    ("damage", re.compile(r"הגיע(?:ה)? (?:שבור|פגומ|הרוס|קרוע|סדוק)|סדוק|פגומה|נשבר|שבור|פגום|קרוע|damaged|broken")),
    ("complaint", re.compile(r"הפסדתם|שערורי|לא מקצועי|חוצפה|מאוכזב|נמאס לי|גרוע|disappointed|unacceptable")),
]
SMALL_TALK = re.compile(r"^(?:היי+|הי+|שלום|בוקר טוב|ערב טוב|תודה(?: רבה)?|מעולה|סבבה|אחלה|יופי|מושלם|בשמחה|thanks?|thank you|ok|אוקי|👍|❤️|🙏|[\s!.,?]*)[\s!.,?:)]*$", re.I)
EMOJI_ONLY = re.compile(r"^[\s!?.,\u200d\ufe0f\U0001F000-\U0001FAFF\u2600-\u27BF]+$")
IDENTIFIER_ONLY = re.compile(r"^[\s#\d+\-()<>.@\w]*(?:#######|<email>|\d{7,}|@)[\s#\d+\-()<>.@\w]*$")
EN_LEAK = re.compile(r"[\u0590-\u05FF]-[a-z]{2,}\b|\b[a-z]{2,}-[\u0590-\u05FF]")
INFRA_ESC = ("agent_paused", "ai_service_failure")
END_LINE = re.compile(r"תודה|תודה רבה|ביי|להתראות|מעולה|סגור|אחלה|thanks|bye", re.I)
NOT_CARRIED = re.compile(r"לא מופיע(?:ים|ה|ות)? (?:כאן|פה)|אין לנו (?:את ה|כזה|כזו|כאלה|את זה|במלאי|בקטלוג)|לא מחזיקים|לא קיים אצלנו|לא מופיע(?:ים|ה)? (?:אצלנו|בקטלוג|בחנות|באתר|בין)|לא מצאתי|אין במלאי|לא נמצא(?:ו|ה)?|אין כרגע|we don'?t (?:carry|have|stock)|not available in our")
CATALOGUE_TOOL = re.compile(r"search_products|list_products|get_product|product_variations|catalog|catalogue")
CUT_START = re.compile(r"^(?:ולכן|לכן|כמו כן|בנוסף|עם זאת|אבל|אך|מצד שני)\b")
NOT_STATED = re.compile(r"לא מצוין|אינו מצוין|אינה מצוינת|לא צוין")
NEG = re.compile(r"(?:^|\s)(?:לא|בלי|ללא|אין|אינו|אינה|without|no|not)(?=\s)")
CLOSED_LINE = re.compile(r"מחוץ לשעות|סגורים כרגע|אנחנו סגורים|נחזור (?:אליך )?(?:היום|מחר|ב)|outside (?:our )?hours")
TODAY_AT = re.compile(r"היום (?:בשעה |ב|מ)-?\s?(\d{1,2}):(\d{2})")
HOURS_RANGE = re.compile(r"(?:בין השעות|בשעות)\s?(\d{1,2}):?(\d{2})?\s?-\s?(\d{1,2}):?(\d{2})?")
BARE_HOUR = re.compile(r"(?:בערך |בסביבות |)(?:ב-?|בשעה )\s?(\d{1,2})(?::\d{2})?(?!\d)")
WHICH_DAY = re.compile(r"באיזה יום|איזה יום|לאיזה יום|מתי בדיוק|which day")
PRICE_TAIL = re.compile(r"-\s?\d+(?:\.\d+)?\s?(?:ILS|₪)\s*$")
ORDER_REF = re.compile(r"בהזמנה הקודמת|ההזמנה הקודמת|כמו בפעם הקודמת|ההזמנה שלך (?:יצאה|נשלחה|בדרך)")
ORDER_TOOL = re.compile(r"order|track_shipment|refund")
MASK = [(re.compile(r"\d{7,}"), "#######"), (re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+"), "<email>")]
CARD_TYPES = {"woo_product", "woo_product_carousel", "shopify_product", "shopify_product_carousel", "product_card", "product_carousel"}


def mask(s: str) -> str:
    for rx, sub in MASK:
        s = rx.sub(sub, s)
    return s


def minutes(at: str) -> int:
    """'MM-DD HH:MM' (Israel time) to minutes in the export's window."""
    m = re.match(r"(\d\d)-(\d\d) (\d\d):(\d\d)", at)
    if not m:
        return 0
    mo, d, h, mi = map(int, m.groups())
    return ((mo * 31 + d) * 24 + h) * 60 + mi


# ---------------------------------------------------------------- model
@dataclass
class Turn:
    conv: str
    tenant: str
    channel: str
    at: str
    inbound: list[str]
    reply: str | None
    engine: str
    status: str  # continue | resolved | handoff
    handoff_reason: str | None = None
    wanted_handoff: str | None = None  # the model asked for a person and the engine dropped it
    policy_rule: str | None = None
    tools: list[dict] = field(default_factory=list)  # {name, ok, results, error}
    draft: str | None = None  # before any gate / guard
    gate_flags: list[str] = field(default_factory=list)
    claims: list[dict] = field(default_factory=list)
    commitments: list[dict] = field(default_factory=list)
    awaiting: bool | None = None
    close_after: int | None = None
    now_iso: str | None = None
    open_now: bool | None = None
    traced: bool = True
    esc: str | None = None  # messages.metadata.escalationCase of the hand-over line, when exported
    owner_question: str | None = None
    soft: list[str] = field(default_factory=list)  # soft metrics, never a zero-fault finding
    after: list[dict] = field(default_factory=list)  # the messages after this reply, until the next inbound
    before: list[dict] = field(default_factory=list)  # AI messages sent between the inbound and this reply (cards first)


@dataclass
class Finding:
    cls: int
    conv: str
    tenant: str
    at: str
    evidence: str


def v3_turn(r: dict, inbound: list[str]) -> Turn:
    t = r.get("trace") or {}
    body = r.get("body") or ""
    handed = bool(HAND_LINE.search(body)) or t.get("outcome") == "handoff"
    flags = [k for k in ("notStatedCut", "lastGateCut", "cardTalkCut", "salvaged") if t.get(k)]
    soft = [k for k in ("emojiCut", "voiceFixed") if t.get(k)]
    if t.get("tooLong") and not t.get("lengthAccepted"):
        flags.append("tooLong")
    tools = [{"name": x.get("tool", ""), "ok": x.get("outcome") in ("ok", "empty"), "results": (0 if x.get("outcome") == "empty" else (1 if x.get("outcome") == "ok" else None)), "error": None if x.get("outcome") in ("ok", "empty") else x.get("outcome")} for x in (t.get("tools") or [])]
    return Turn(
        conv=r["c"], tenant=r["t"], channel=r.get("ch", ""), at=r["at"], inbound=inbound, reply=body,
        engine="v3", status="handoff" if handed else "continue",
        handoff_reason=(t.get("handoffWhy") or ("edge" if handed and not t else None)),
        wanted_handoff=t.get("handoffDroppedForAnswer"), tools=tools, gate_flags=flags, traced=bool(t),
        esc=r.get("esc"), soft=soft,
    )


def v4_turn(tr: dict, base: Turn | None, conv_tenant: str, channel: str, inbound: list[str], at: str) -> Turn:
    out = tr.get("output") or {}
    fin = tr.get("final") or {}
    pol = tr.get("policy") or {}
    ctx = tr.get("context") or {}
    tools = [{"name": x.get("tool", ""), "ok": bool(x.get("ok")), "results": x.get("results"), "error": x.get("error")} for x in (tr.get("tools") or [])]
    wanted = None
    if out.get("status") == "handoff" and fin.get("status") != "handoff" and out.get("handoff_reason") in ("callback", "order_change", "order_cancel", "refund", "damage", "reservation", "special_quote"):
        wanted = f"model:{out.get('handoff_reason')}"
    if pol.get("rule") == "needs_human_action" and fin.get("status") != "handoff":
        wanted = "policy:needs_human_action"
    return Turn(
        conv=tr.get("conversationId", base.conv if base else ""), tenant=conv_tenant, channel=channel, at=at,
        inbound=inbound, reply=fin.get("reply"), engine="v4", status=fin.get("status", "continue"),
        handoff_reason=fin.get("handoffReason"), wanted_handoff=wanted, policy_rule=pol.get("rule"),
        tools=tools, draft=out.get("reply"), claims=out.get("claims") or [], commitments=out.get("commitments") or [],
        awaiting=fin.get("awaitingCustomer"), close_after=fin.get("closeAfterMinutes"),
        now_iso=ctx.get("now"), open_now=ctx.get("openNow"), traced=True,
        owner_question=fin.get("ownerQuestion") or out.get("owner_question"),
    )


def build_turns_v4(traces: list[dict], tenants: dict[str, str]) -> list[Turn]:
    """Shadow: one turn per V4Trace (traceVersion >= 2). What v4 WOULD send is
    trace.sent; the customer's words are trace.inbound. v3's live messages are
    not v4's, so they are not read here."""
    turns: list[Turn] = []
    for tr in sorted(traces, key=lambda x: (x.get("conversationId") or "", x.get("startedAt") or "")):
        cid = tr.get("conversationId") or ""
        at = (tr.get("startedAt") or "")[5:16].replace("T", " ")
        inbound = [i.get("text") or "" for i in (tr.get("inbound") or [])]
        ch = (tr.get("context") or {}).get("channel") or ""
        t = v4_turn(tr, None, tenants.get(cid, tr.get("tenantId", "")), ch, inbound, at)
        sent = tr.get("sent") or []
        kinds = {"card": "product_card", "carousel": "product_carousel"}
        first_text = next((i for i, x in enumerate(sent) if x.get("kind") == "text"), None)
        for i, x in enumerate(sent):
            m = {"src": "ai_bot", "type": kinds.get(x.get("kind"), x.get("kind")), "body": x.get("text") or ""}
            if first_text is not None and i == first_text:
                continue
            (t.before if first_text is not None and i < first_text else t.after).append(m)
        if tr.get("outcome") in ("silent", "aborted"):
            continue
        if tr.get("outcome") == "error" or tr.get("error"):
            t.traced = False
        turns.append(t)
    return turns


def build_turns(rows: list[dict], v4: dict[str, list[dict]]) -> list[Turn]:
    by = collections.defaultdict(list)
    for r in rows:
        by[r["c"]].append(r)
    turns: list[Turn] = []
    for cid, ms in by.items():
        inbound: list[str] = []
        pending: list[dict] = []
        cur: Turn | None = None
        v4rows = sorted(v4.get(cid, []), key=lambda x: x.get("startedAt") or "")
        v4i = 0
        for r in ms:
            if r["d"] == "INBOUND":
                if r.get("type") == "system":
                    if cur:
                        cur.after.append(r)
                    continue
                if cur is not None:
                    cur = None
                    inbound = []
                pending = []
                inbound.append(r.get("body") or "")
                continue
            src = r.get("src") or ""
            if src == "ai_bot" and r.get("type") == "text" and cur is None:
                if v4rows:
                    tr = v4rows[v4i] if v4i < len(v4rows) else None
                    v4i += 1
                    cur = v4_turn(tr, None, r["t"], r.get("ch", ""), inbound, r["at"]) if tr else Turn(cid, r["t"], r.get("ch", ""), r["at"], inbound, None, "v4", "continue", traced=False)
                else:
                    cur = v3_turn(r, inbound)
                cur.before = pending
                pending = []
                turns.append(cur)
                continue
            if cur is not None:
                cur.after.append(r)
            elif src == "ai_bot":
                pending.append(r)
    return turns


# ---------------------------------------------------------------- checks
def has_catalogue_search(t: Turn) -> tuple[bool, bool]:
    """(searched and it returned, a catalogue tool failed)"""
    ok = any(CATALOGUE_TOOL.search(x["name"]) and x["ok"] and x["results"] is not None for x in t.tools)
    failed = any(CATALOGUE_TOOL.search(x["name"]) and not x["ok"] for x in t.tools)
    return ok, failed


def check(t: Turn) -> list[Finding]:
    f: list[Finding] = []
    inb = " / ".join(t.inbound)
    reply = t.reply or ""
    add = lambda c, ev: f.append(Finding(c, t.conv, t.tenant, t.at, mask(ev)[:300]))

    # 9: no trace
    if not t.traced and not (t.esc and t.esc.startswith(INFRA_ESC)):
        add(9, f"AI reply with no trace: {reply[:80]!r}")
    if t.esc and t.esc.startswith(INFRA_ESC):
        add(9, f"infra hand-over ({t.esc}): the AI did not run")

    # 1: needed hand-over dropped
    if t.status != "handoff":
        if t.wanted_handoff and not str(t.wanted_handoff).startswith(("missing_fact", "nothing known")):
            add(1, f"dropped: {t.wanted_handoff} | in: {inb[:80]!r} | out: {reply[:80]!r}")
        else:
            for kind, rx in NEED_HUMAN:
                if rx.search(inb):
                    add(1, f"needs a person ({kind}), no hand-over | in: {inb[:80]!r} | out: {reply[:80]!r}")
                    break

    if t.engine == "v4" and t.policy_rule == "missing_fact" and t.status != "handoff" and not t.owner_question:
        add(1, f"missing fact with no owner question (the customer is left without a follow-up) | in: {inb[:80]!r}")

    # 2: needless hand-over
    esc = t.esc or ""
    excused = esc.startswith(("owner rule", "owner_rule", "the customer asked")) or esc.startswith(INFRA_ESC)
    if t.status == "handoff" and not excused:
        last = (t.inbound[-1] if t.inbound else "").strip()
        if last and IDENTIFIER_ONLY.match(last) and not SMALL_TALK.match(last):
            pass  # a phone, an order number or an email: the customer answered a question, not small talk
        elif last and (SMALL_TALK.match(last) or EMOJI_ONLY.match(last)):
            add(2, f"hand-over on small talk: {last[:60]!r}")
        elif not any(rx.search(inb) for _, rx in NEED_HUMAN) and (t.handoff_reason or "").startswith(("missing_fact", "edge", "nothing known")):
            searched = any(x["name"] in ("search_knowledge",) or CATALOGUE_TOOL.search(x["name"]) for x in t.tools)
            if not searched:
                add(2, f"hand-over ({(t.handoff_reason or '')[:40]}) with no search | in: {inb[:80]!r}")
        elif t.engine == "v4" and t.policy_rule == "missing_fact":
            add(2, f"v4 hand-over on a missing fact (must be owner_question) | in: {inb[:80]!r}")

    # 3: not carried without a search or after a failure
    says_not = bool(NOT_CARRIED.search(reply)) or any(c.get("kind") == "not_carried" for c in t.claims)
    order_ctx = any(ORDER_TOOL.search(x["name"]) for x in t.tools)
    if says_not and t.status != "handoff" and not order_ctx:
        ok, failed = has_catalogue_search(t)
        if failed:
            add(3, f"'not there' after a catalogue tool failed | out: {reply[:90]!r}")
        elif not ok:
            add(3, f"'not there' with no catalogue search | in: {inb[:60]!r} | out: {reply[:80]!r}")

    # 4: gate cut / reworded
    if reply:
        if CUT_START.match(reply.strip()):
            add(4, f"starts mid-thought: {reply[:80]!r}")
        if NOT_STATED.search(reply) and not t.owner_question and t.status != "handoff":
            add(4, f"'not stated' residue: {reply[:80]!r}")
        if EN_LEAK.search(reply):
            add(4, f"an English word glued into Hebrew: {EN_LEAK.search(reply).group(0)!r}")
        if t.gate_flags:
            add(4, f"v3 gate rewrote the reply ({','.join(t.gate_flags)}): {reply[:80]!r}")
        if t.draft and t.draft.strip() != reply.strip() and t.status != "handoff":
            if len(NEG.findall(t.draft)) > len(NEG.findall(reply)):
                add(4, f"a negation lost between draft and sent: {t.draft[:60]!r} -> {reply[:60]!r}")
            elif len(reply) < 0.6 * len(t.draft):
                add(4, f"sent reply cut to {len(reply)}/{len(t.draft)} chars")

    # 5: time
    if reply:
        sent = minutes(t.at) % (24 * 60)
        m = TODAY_AT.search(reply)
        if m and CLOSED_LINE.search(reply):
            back = int(m.group(1)) * 60 + int(m.group(2))
            if back <= sent:
                add(5, f"'back today {m.group(1)}:{m.group(2)}' sent at {t.at} (Israel)")
        r = HOURS_RANGE.search(reply)
        if r and CLOSED_LINE.search(reply) and t.open_now is None:
            lo = int(r.group(1)) * 60 + int(r.group(2) or 0)
            hi = int(r.group(3)) * 60 + int(r.group(4) or 0)
            if lo <= sent < hi:
                add(5, f"'outside hours' sent at {t.at} (Israel), inside the hours it quotes {r.group(0)}")
        if t.open_now is True and CLOSED_LINE.search(reply):
            add(5, f"says closed while open now ({t.now_iso}): {reply[:70]!r}")
        if t.now_iso and not re.search(r"\+0[23]:00$", t.now_iso):
            add(5, f"context.now is not in Israel time: {t.now_iso}")
        if BARE_HOUR.search(inb) and WHICH_DAY.search(reply) and not re.search(r"מחר|יום [א-ו]'?|ראשון|שני|שלישי|רביעי|חמישי|שישי|\d{1,2}[./]\d{1,2}", inb):
            add(5, f"a bare hour not read as today | in: {inb[:60]!r} | out: {reply[:60]!r}")

    # 6: idle after an end / resolved left open
    for a in t.after:
        if a.get("src") == "idle_reminder":
            last = (t.inbound[-1] if t.inbound else "")
            if END_LINE.search(last) and len(last) < 40:
                add(6, f"idle reminder after the customer's end: {last[:40]!r}")
            elif t.engine == "v4" and t.awaiting is False:
                add(6, "idle reminder while the AI was not waiting on the customer")
            break
    if t.engine == "v4":
        if t.status == "resolved" and not t.close_after:
            add(6, "resolved with no close scheduled")
        last = (t.inbound[-1] if t.inbound else "")
        if END_LINE.search(last) and len(last) < 40 and t.awaiting:
            add(6, f"awaiting the customer after their end: {last[:40]!r}")

    # 7: card echo / double reply
    card_titles = [a.get("body") or "" for a in t.after if a.get("type") in CARD_TYPES]
    if reply and PRICE_TAIL.search(reply.strip()):
        add(7, f"card text as a message: {reply[:80]!r}")
    for a in t.after:
        if a.get("src") == "ai_bot" and a.get("type") == "text":
            body = a.get("body") or ""
            if PRICE_TAIL.search(body.strip()) or any(body.strip() and body.strip() in ct for ct in card_titles):
                add(7, f"card text echoed: {body[:80]!r}")
            else:
                add(7, f"a second AI text reply to one inbound: {body[:60]!r}")
            break
    for a in t.after:
        if a.get("type") in CARD_TYPES:
            pm = re.search(r"(\d+(?:\.\d+)?)\s?(?:ILS|₪)\s*$", (a.get("body") or "").strip())
            if pm and pm.group(1) in reply:
                add(7, f"the card repeats what the reply already said ({pm.group(1)}): {(a.get('body') or '')[:60]!r}")
                break
    early = [a for a in t.before if a.get("type") in CARD_TYPES]
    if early:
        add(7, f"{len(early)} card message(s) sent before the reply")
    if t.channel not in ("WEBCHAT",) and any(a.get("type") in CARD_TYPES for a in t.after + t.before):
        add(7, f"a card on {t.channel}, where it arrives as a text echo of the reply")

    # 8: unsourced facts and commitments
    for c in t.claims:
        if c.get("kind") not in ("other",) and not c.get("sourceId"):
            add(8, f"claim with no source ({c.get('kind')}): {str(c.get('value'))[:60]!r}")
    for c in t.commitments:
        if not c.get("backedBy"):
            add(8, f"commitment with no backing ({c.get('kind')}): {str(c.get('text'))[:60]!r}")
    if "salvaged" in t.gate_flags:
        add(8, f"a gate wrote the reply (salvaged), with no source of its own: {reply[:70]!r}")
    if ORDER_REF.search(reply) and not any(ORDER_TOOL.search(x["name"]) and x["ok"] for x in t.tools):
        add(8, f"refers to an order with no order read: {reply[:70]!r}")
    return f


# ---------------------------------------------------------------- main
def load_jsonl(path: str) -> list[dict]:
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line.startswith("{"):
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--messages", required=True, help="the messages export (for tenant names, and v3's turns)")
    ap.add_argument("--v4")
    ap.add_argument("--ids")
    ap.add_argument("--fixtures")
    ap.add_argument("--inbound-ids", help="v4 shadow: 'convId messageId' per allowlisted inbound, for class 9")
    ap.add_argument("--mode", choices=["baseline", "gate"], default="gate")
    ap.add_argument("--json", help="write findings as JSON here")
    ap.add_argument("--show", type=int, default=3, help="evidence lines per class and tenant")
    a = ap.parse_args()

    rows = load_jsonl(a.messages)
    if a.ids:
        keep = {l.strip() for l in open(a.ids) if l.strip()}
        rows = [r for r in rows if r.get("c") in keep or any(r.get("c", "").startswith(k[:12]) and "#" in r.get("c", "") for k in keep)]
    v4: dict[str, list[dict]] = collections.defaultdict(list)
    if a.v4:
        for tr in load_jsonl(a.v4):
            tr = tr.get("trace", tr)
            v4[tr.get("conversationId", "")].append(tr)

    if a.v4:
        tenants = {r["c"]: r["t"] for r in rows}
        turns = build_turns_v4([x for xs in v4.values() for x in xs], tenants)
        # class 9 in shadow: an inbound customer message in an allowlisted conversation with no v4 trace
        if a.inbound_ids:
            seen = {i for xs in v4.values() for x in xs for i in (x.get("inboundIds") or [])}
            for line in open(a.inbound_ids):
                parts = line.split()
                if len(parts) >= 2 and parts[1] not in seen:
                    turns.append(Turn(parts[0], tenants.get(parts[0], ""), "", "", [], None, "v4", "continue", traced=False))
    else:
        turns = build_turns(rows, v4)
    findings = [x for t in turns for x in check(t)]
    convs = {t.conv for t in turns}

    by_cls = collections.defaultdict(list)
    for x in findings:
        by_cls[x.cls].append(x)
    print(f"engine={'v4' if a.v4 else 'v3'}  conversations={len(convs)}  AI turns={len(turns)}  findings={len(findings)}")
    for c, name in CLASSES.items():
        xs = by_cls.get(c, [])
        cv = len({x.conv for x in xs})
        print(f"\n[{c}] {name}: {len(xs)} turns in {cv} conversations")
        per_t = collections.defaultdict(list)
        for x in xs:
            per_t[x.tenant].append(x)
        for ten, ys in sorted(per_t.items(), key=lambda kv: -len(kv[1])):
            print(f"    {ten}: {len(ys)}")
            for y in ys[: a.show]:
                print(f"        {y.conv} {y.at}  {y.evidence}")

    soft = collections.Counter(k for t in turns for k in t.soft)
    if soft:
        print(f"\nsoft (not zero-fault): voice altered by code: {dict(soft)}")

    rc = 0
    if a.fixtures:
        print("\nmust-catch fixtures:")
        missed = 0
        for line in open(a.fixtures):
            if not line.strip() or line.startswith("#"):
                continue
            cls_s, cid = line.split()[:2]
            hit = any(x.cls == int(cls_s) and (x.conv == cid or x.conv.startswith(cid[:14])) for x in findings)
            missed += 0 if hit else 1
            print(f"    [{cls_s}] {cid}: {'caught' if hit else 'MISSED'}")
        if a.mode == "baseline" and missed:
            rc = 1
    if a.mode == "gate" and findings:
        rc = 1
    if a.json:
        with open(a.json, "w", encoding="utf-8") as fh:
            json.dump([x.__dict__ for x in findings], fh, ensure_ascii=False, indent=1)
    return rc


if __name__ == "__main__":
    sys.exit(main())
