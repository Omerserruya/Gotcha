import { describe, it, expect } from "vitest";
import { v4Mode, v4CloseMinutes } from "../services/reply-engine/v4/flags";
import { turnClock, zoneOf, isoInZone } from "../services/reply-engine/v4/clock";
import { cuesOf, smallTalkOf, decideEdge, decideAfterModel } from "../services/reply-engine/v4/policy";
import { runGuards, guardsPass, type V4Source } from "../services/reply-engine/v4/guards";
import type { V4ModelOutput } from "../services/reply-engine/v4/contract";

const out = (o: Partial<V4ModelOutput> = {}): V4ModelOutput => ({
  reply: "", status: "continue", handoff_reason: null, handoff_details: null, owner_question: null, commitments: [], claims: [], awaiting_customer: false, ...o,
});
const eta = { openNow: true, nextOpeningIso: null };

describe("v4 switch", () => {
  it("is off unless the mode is shadow/on AND the tenant is listed", () => {
    expect(v4Mode("t1", {})).toBe("off");
    expect(v4Mode("t1", { ENGINE_V4: "shadow" })).toBe("off");
    expect(v4Mode("t1", { ENGINE_V4: "shadow", ENGINE_V4_TENANTS: "t2" })).toBe("off");
    expect(v4Mode("t1", { ENGINE_V4: "shadow", ENGINE_V4_TENANTS: "t2, t1" })).toBe("shadow");
    expect(v4Mode("t1", { ENGINE_V4: "on", ENGINE_V4_TENANTS: "*" })).toBe("off");
    expect(v4Mode("t1", { ENGINE_V4: "on", ENGINE_V4_TENANTS: "*", ENGINE_V4_ALLOW_ON: "1" })).toBe("on");
    expect(v4Mode("t1", { ENGINE_V4: "true", ENGINE_V4_TENANTS: "*" })).toBe("off");
    expect(v4Mode("t1", { ENGINE_V4: "off", ENGINE_V4_TENANTS: "*" })).toBe("off");
  });
  it("close minutes default 10, bounded", () => {
    expect(v4CloseMinutes({})).toBe(10);
    expect(v4CloseMinutes({ ENGINE_V4_CLOSE_MINUTES: "0" })).toBe(10);
    expect(v4CloseMinutes({ ENGINE_V4_CLOSE_MINUTES: "30" })).toBe(30);
  });
});

describe("v4 clock (Israel time, never UTC)", () => {
  const hours: any = { enabled: true, timezone: "UTC", schedule: {
    sunday: { enabled: true, open: "09:30", close: "19:00" }, monday: { enabled: true, open: "09:30", close: "19:00" }, tuesday: { enabled: true, open: "09:30", close: "19:00" },
    wednesday: { enabled: true, open: "09:30", close: "19:00" }, thursday: { enabled: true, open: "09:30", close: "19:00" }, friday: { enabled: true, open: "09:00", close: "13:00" }, saturday: { enabled: false } } };
  it("a saved UTC zone is read as Asia/Jerusalem", () => {
    expect(zoneOf(hours)).toBe("Asia/Jerusalem");
    expect(zoneOf({ timezone: "Europe/London" } as any)).toBe("Europe/London");
  });
  it("10:57 IL on a Thursday is open (the UTC bug said closed until 09:30)", () => {
    const c = turnClock(hours, new Date("2026-12-17T08:57:00Z"));
    expect(c.nowIso).toBe("2026-12-17T10:57:00+02:00");
    expect(c.openNow).toBe(true);
    expect(c.todayHours).toBe("09:30-19:00");
  });
  it("now always carries the offset, summer too", () => {
    expect(isoInZone(new Date("2026-07-01T09:00:00Z"), "Asia/Jerusalem")).toBe("2026-07-01T12:00:00+03:00");
    expect(turnClock(null, new Date("2026-12-17T08:57:00Z")).nowIso.endsWith("+02:00")).toBe(true);
  });
  it("Saturday is closed, the next opening is Sunday 09:30 IL", () => {
    const c = turnClock(hours, new Date("2026-12-19T10:00:00Z"));
    expect(c.openNow).toBe(false);
    expect(c.nextOpeningIso).toBe("2026-12-20T09:30:00+02:00");
  });
});

describe("v4 policy", () => {
  it("cues are the customer's words", () => {
    expect(cuesOf("ההזמנה הגיעה שבורה")).toContain("damage");
    expect(cuesOf("אפשר שתחזרו אליי?")).toContain("callback");
    expect(cuesOf("אני רוצה לדבר עם נציג")).toContain("asked_for_person");
    expect(cuesOf("הפסדתם אותי")).toContain("complaint");
    expect(cuesOf("כמה עולה המגבת?")).toEqual([]);
  });
  it("small talk", () => {
    expect(smallTalkOf("היי")).toBe("greeting");
    expect(smallTalkOf("תודה רבה!")).toBe("thanks");
    expect(smallTalkOf("❤️❤️")).toBe("emoji");
    expect(smallTalkOf("", { storyMention: true })).toBe("story_mention");
    expect(smallTalkOf("היי, יש לכם מגבות?")).toBeNull();
    expect(decideEdge({ incoming: "❤️", eta })?.action).toBe("react");
  });
  it("a needed human action is never dropped, even when the model answered", () => {
    const p = decideAfterModel({ edge: null, cues: ["damage"], output: out({ reply: "מצטערים!", status: "resolved" }), answeredFromSource: false, channel: "WHATSAPP", noStaff: false, eta });
    expect(p).toMatchObject({ rule: "needs_human_action", action: "handoff", handoffReason: "damage", overrodeModel: true });
  });
  it("the model's own human-action reason wins over a sourced answer", () => {
    const p = decideAfterModel({ edge: null, cues: ["refund"], output: out({ status: "handoff", handoff_reason: "refund" }), answeredFromSource: true, channel: "WHATSAPP", noStaff: false, eta });
    expect(p.handoffReason).toBe("refund");
    expect(p.overrodeModel).toBe(false);
  });
  it("a refund POLICY question answered from a doc is not a hand-over", () => {
    const p = decideAfterModel({ edge: null, cues: ["refund"], output: out({ reply: "אפשר להחזיר תוך 14 יום" }), answeredFromSource: true, channel: "WHATSAPP", noStaff: false, eta });
    expect(p.action).toBe("answer");
  });
  it("small talk never hands over", () => {
    const edge = decideEdge({ incoming: "תודה", eta });
    const p = decideAfterModel({ edge, cues: [], output: out({ status: "handoff", handoff_reason: null }), answeredFromSource: false, channel: "INSTAGRAM", noStaff: false, eta });
    expect(p.action).toBe("answer");
    expect(p.overrodeModel).toBe(true);
  });
  it("a hand-over with no valid reason is a missing fact (owner question)", () => {
    const p = decideAfterModel({ edge: null, cues: [], output: out({ status: "handoff" }), answeredFromSource: false, channel: "WHATSAPP", noStaff: false, eta });
    expect(p).toMatchObject({ rule: "missing_fact", action: "owner_question", handoffReason: null });
  });
  it("web chat with no staff", () => {
    const p = decideAfterModel({ edge: null, cues: ["asked_for_person"], output: out(), answeredFromSource: false, channel: "WEBCHAT", noStaff: true, eta });
    expect(p).toMatchObject({ rule: "webchat_no_staff", handoffReason: "no_staff_webchat" });
  });
});

describe("v4 guards", () => {
  const src = (entries: V4Source[]) => new Map(entries.map((e) => [e.id, e]));
  const base = { customerTexts: ["היי, כמה עולה?"], never: [] as string[], handoff: false, ownerQuestion: false };
  it("a sourced price passes; an unsourced one fails", () => {
    const sources = src([{ id: "tool:1", kind: "tool", text: '{"products":[{"title":"מגבת","price":"49"}]}', ok: true, search: true, results: 1 }]);
    expect(guardsPass(runGuards({ ...base, sources, output: out({ reply: "המגבת עולה 49 ₪", claims: [{ kind: "price", value: "49 ₪", sourceId: "tool:1" }] }) }))).toBe(true);
    const g = runGuards({ ...base, sources, output: out({ reply: "המגבת עולה 59 ₪", claims: [{ kind: "price", value: "59 ₪", sourceId: "tool:1" }] }) });
    expect(g[0].reasons.join()).toMatch(/price:not_in_source/);
    expect(guardsPass(runGuards({ ...base, sources, output: out({ reply: "עולה 49 ₪" }) }))).toBe(false);
  });
  it("\"not carried\" needs a search that returned", () => {
    const failed = src([{ id: "tool:1", kind: "tool", text: "timeout", ok: false, search: true, results: null }]);
    const g = runGuards({ ...base, sources: failed, output: out({ reply: "אין לנו מסכות שנורקל", claims: [{ kind: "not_carried", value: "אין לנו מסכות שנורקל", sourceId: "tool:1" }] }) });
    expect(guardsPass(g)).toBe(false);
    const noClaim = runGuards({ ...base, sources: failed, output: out({ reply: "לא מופיע אצלנו" }) });
    expect(noClaim[0].reasons).toContain("not_carried:undeclared");
  });
  it("\"not carried\" holds on a miss or an empty search, never on a hit", () => {
    const claim = { kind: "not_carried" as const, value: "אין לנו מגבות חוף", sourceId: "tool:1" };
    const miss = src([{ id: "tool:1", kind: "tool", text: "PRODUCT_1: כובע", ok: true, search: true, results: 8, searchState: "miss" }]);
    expect(guardsPass(runGuards({ ...base, sources: miss, output: out({ reply: "אין לנו מגבות חוף", claims: [claim] }) }))).toBe(true);
    const hit = src([{ id: "tool:1", kind: "tool", text: "PRODUCT_1: מגבת חוף", ok: true, search: true, results: 1, searchState: "hit" }]);
    expect(runGuards({ ...base, sources: hit, output: out({ reply: "אין לנו מגבות חוף", claims: [claim] }) })[0].reasons.join()).toMatch(/not_carried:search_hit/);
  });
  it("a claim of any kind but other needs a source", () => {
    const g = runGuards({ ...base, sources: src([]), output: out({ reply: "אפשר להחזיר תוך 14 יום", claims: [{ kind: "policy", value: "14 יום", sourceId: null }] }) });
    expect(g[0].pass).toBe(false);
  });
  it("a promise needs backing", () => {
    const g = runGuards({ ...base, sources: src([]), output: out({ reply: "נחזור אלייך מחר", commitments: [{ kind: "callback", text: "נחזור אלייך מחר", dueAt: null, backedBy: null }] }) });
    expect(g[1].pass).toBe(false);
    const ok = runGuards({ ...base, handoff: true, sources: src([]), output: out({ reply: "נחזור אלייך מחר", commitments: [{ kind: "callback", text: "נחזור אלייך מחר", dueAt: null, backedBy: "handoff" }] }) });
    expect(ok[1].pass).toBe(true);
    expect(runGuards({ ...base, sources: src([]), output: out({ reply: "שמרתי לך אחת" }) })[1].reasons).toContain("commitment:undeclared");
  });
  it("blocked topics and privacy", () => {
    expect(runGuards({ ...base, never: ["משלוח חינם"], sources: src([]), output: out({ reply: "יש משלוח חינם!" }) })[2].pass).toBe(false);
    expect(runGuards({ ...base, sources: src([]), output: out({ reply: "תתקשרי ל 050-1234567" }) })[3].reasons).toContain("privacy:phone");
    expect(runGuards({ ...base, customerTexts: ["המספר שלי 050-1234567"], sources: src([]), output: out({ reply: "נחזור ל 050-1234567" }) })[3].pass).toBe(true);
    expect(runGuards({ ...base, sources: src([]), output: out({ reply: "see owner_question" }) })[3].reasons).toContain("privacy:internal");
  });
});
