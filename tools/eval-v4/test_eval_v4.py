"""Self-test of the v4 path: python3 -m unittest tools/eval-v4/test_eval_v4.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))
import eval_v4 as E  # noqa: E402


def trace(**over):
    t = {
        "engine": "v4", "conversationId": "c1", "startedAt": "2026-12-19T10:00:00+02:00",
        "context": {"now": "2026-12-19T10:00:00+02:00", "openNow": True},
        "tools": [{"tool": "shopify.search_products", "ok": True, "results": 3, "error": None}],
        "output": {"reply": "יש, במידה M.", "status": "continue", "handoff_reason": None, "claims": [{"kind": "stock", "value": "M", "sourceId": "tool:1"}], "commitments": []},
        "policy": {"rule": "model"},
        "final": {"reply": "יש, במידה M.", "status": "continue", "handoffReason": None, "awaitingCustomer": True, "closeAfterMinutes": None},
        "outcome": "answered",
    }
    for k, v in over.items():
        if isinstance(v, dict) and isinstance(t.get(k), dict):
            t[k] = {**t[k], **v}
        else:
            t[k] = v
    return t


def rows(inbound="יש במידה M?", reply="יש, במידה M.", after=()):
    r = [
        {"t": "T", "c": "c1", "ch": "WHATSAPP", "at": "12-19 10:00", "d": "INBOUND", "src": "", "type": "text", "body": inbound},
        {"t": "T", "c": "c1", "ch": "WHATSAPP", "at": "12-19 10:00", "d": "OUTBOUND", "src": "ai_bot", "type": "text", "body": reply},
    ]
    return r + list(after)


def classes(rs, tr):
    turns = E.build_turns(rs, {"c1": [tr]} if tr is not None else {"c1": []})
    return sorted({f.cls for t in turns for f in E.check(t)})


class V4(unittest.TestCase):
    def test_clean_turn(self):
        self.assertEqual(classes(rows(), trace()), [])

    def test_policy_human_action_dropped(self):
        tr = trace(policy={"rule": "needs_human_action"})
        self.assertIn(1, classes(rows("תחזרו אליי בבקשה"), tr))

    def test_handoff_on_thanks(self):
        tr = trace(final={"status": "handoff", "handoffReason": "asked_for_person", "reply": "מעבירים לנציג"})
        self.assertIn(2, classes(rows("תודה", "מעבירים לנציג"), tr))

    def test_not_carried_after_timeout(self):
        tr = trace(tools=[{"tool": "woocommerce.list_products", "ok": False, "results": None, "error": "timeout"}], final={"reply": "לא מצאתי כזה"})
        self.assertIn(3, classes(rows("יש שימורים לכליות?", "לא מצאתי כזה"), tr))

    def test_negation_lost(self):
        tr = trace(output={"reply": "אפשר להזמין בלי לוגו, במידה M."}, final={"reply": "אפשר להזמין עם לוגו, במידה M."})
        self.assertIn(4, classes(rows("אפשר בלי לוגו?", "אפשר להזמין עם לוגו, במידה M."), tr))

    def test_now_not_israel(self):
        tr = trace(context={"now": "2026-12-19T08:00:00Z", "openNow": True})
        self.assertIn(5, classes(rows(), tr))

    def test_resolved_not_closed(self):
        tr = trace(final={"status": "resolved", "closeAfterMinutes": None, "awaitingCustomer": False})
        self.assertIn(6, classes(rows(), tr))

    def test_idle_after_thanks(self):
        tr = trace(final={"awaitingCustomer": False, "status": "resolved", "closeAfterMinutes": 5})
        after = [{"t": "T", "c": "c1", "ch": "WHATSAPP", "at": "12-19 10:15", "d": "OUTBOUND", "src": "idle_reminder", "type": "text", "body": "עדיין כאן?"}]
        self.assertIn(6, classes(rows("תודה רבה!", "בשמחה", after), tr))

    def test_double_reply(self):
        after = [{"t": "T", "c": "c1", "ch": "WHATSAPP", "at": "12-19 10:00", "d": "OUTBOUND", "src": "ai_bot", "type": "text", "body": "עוד משהו"}]
        self.assertIn(7, classes(rows(after=after), trace()))

    def test_unsourced_claim_and_commitment(self):
        tr = trace(output={"claims": [{"kind": "price", "value": "120", "sourceId": None}], "commitments": [{"kind": "callback", "text": "נחזור ב-15:00", "backedBy": None}]})
        self.assertIn(8, classes(rows(), tr))

    def test_no_trace(self):
        self.assertEqual(classes(rows(), None), [9])


if __name__ == "__main__":
    unittest.main()
