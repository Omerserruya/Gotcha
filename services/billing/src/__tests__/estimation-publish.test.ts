/**
 * publishEstimation: what the console route and scripts/publish-estimation.ts both call. A new active version for
 * the scope, the previous one switched off, and nothing written when a ratio is not positive.
 */
import { describe, it, expect } from "vitest";
import { publishEstimation } from "../services/estimation-publish.service";

function fakeDb(rows: any[]) {
  return {
    publicEstimationConfig: {
      findFirst: async ({ where }: any) =>
        rows.filter((r) => r.scope === where.scope && r.planId === where.planId && r.volumeOptionId === where.volumeOptionId && r.active)
          .sort((a, b) => b.version - a.version)[0] ?? null,
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data),
      create: async ({ data }: any) => { const r = { id: `e${rows.length + 1}`, active: true, ...data }; rows.push(r); return r; },
    },
  } as any;
}

describe("publishEstimation", () => {
  it("adds the next GLOBAL version and switches the previous one off", async () => {
    const rows = [{ id: "e1", scope: "GLOBAL", planId: null, volumeOptionId: null, version: 1, active: true, chatCreditsPerEstimatedConversation: "8.0000" }];
    const r = await publishEstimation({ chatCreditsPerEstimatedConversation: 5, voiceCreditsPerEstimatedCall: 20, internalNote: "n" }, "supervisor", fakeDb(rows));
    expect(r).toMatchObject({ ok: true, config: { version: 2, scope: "GLOBAL" }, previousVersion: 1, ratios: { chatRatio: 5, voiceRatio: 20, businessDays: 25 } });
    expect(rows[0].active).toBe(false);
    expect(rows[1]).toMatchObject({ active: true, version: 2, chatCreditsPerEstimatedConversation: "5.0000", businessDaysPerMonth: 25, publishedBy: "supervisor", internalNote: "n" });
  });

  it("leaves another scope's row alone", async () => {
    const rows = [{ id: "e1", scope: "PLAN", planId: "p4", volumeOptionId: null, version: 3, active: true }];
    const r = await publishEstimation({ chatCreditsPerEstimatedConversation: 5, voiceCreditsPerEstimatedCall: 20 }, null, fakeDb(rows));
    expect(r).toMatchObject({ ok: true, config: { version: 1 }, previousVersion: null });
    expect(rows[0].active).toBe(true);
  });

  it.each([[0, 20, 25], [5, -1, 25], [5, 20, 0], ["x", 20, 25]])("refuses chat %s, voice %s, days %s and writes nothing", async (c, v, d) => {
    const rows: any[] = [];
    expect(await publishEstimation({ chatCreditsPerEstimatedConversation: c, voiceCreditsPerEstimatedCall: v, businessDaysPerMonth: d }, null, fakeDb(rows))).toEqual({ ok: false, error: "ratios_must_be_positive" });
    expect(rows).toHaveLength(0);
  });
});
