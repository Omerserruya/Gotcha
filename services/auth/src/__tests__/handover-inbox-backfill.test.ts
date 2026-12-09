/** The one-off "inbox" save for unsaved Website accounts (Omer, 2026-12-09). */
import { describe, it, expect } from "vitest";
import { planBackfill, withInbox } from "../scripts/handover-inbox-backfill";

const row = (id: string, tenantId: string, allow?: boolean) => ({ id, tenantId, credentials: allow === undefined ? {} : { behaviour: { allowHumanHandoff: allow } } });
describe("★ handover-inbox-backfill", () => {
  it("plans only unsaved accounts, per tenant, counting those the screen shows as none", () => {
    const plan = planBackfill([row("w1", "A", false), row("w2", "A", true), row("w3", "A", false), row("w4", "B")], { A: { w3: { mode: "none", message: null } } });
    expect(plan).toEqual([
      { tenantId: "A", unsaved: ["w1", "w2"], shownAsNone: 1 },
      { tenantId: "B", unsaved: ["w4"], shownAsNone: expect.any(Number) },
    ]);
  });
  it("adds inbox beside the saved ones; never replaces a mode saved meanwhile; re-run adds nothing", () => {
    const cur = { x: { mode: "message" as const, message: "hi" }, w2: { mode: "none" as const, message: null } };
    const r = withInbox(cur, ["w1", "w2"]);
    expect(r.added).toBe(1);
    expect(r.next).toEqual({ ...cur, w1: { mode: "inbox", message: null } });
    expect(withInbox(r.next, ["w1", "w2"]).added).toBe(0);
  });
});
