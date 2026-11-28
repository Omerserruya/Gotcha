/**
 * A list the model asks for is capped at 20 (2026-11-28, prod, Amazonas: list_products {query:"זוחלים", in_stock,
 * per_page:100} twice past the engine's 3 s bound).
 */
import { describe, it, expect } from "vitest";
import { capModelListArgs, MODEL_LIST_MAX, runToolRound, newTurnTools } from "../services/reply-engine/tools";

describe("★ the model's list calls are capped", () => {
  it("per_page / first / limit above the cap come down to it; below it, and other tools, are as asked", () => {
    expect(MODEL_LIST_MAX).toBe(20);
    expect(capModelListArgs("woocommerce.list_products", { query: "זוחלים", in_stock: true, per_page: 100 })).toEqual({ query: "זוחלים", in_stock: true, per_page: 20 });
    expect(capModelListArgs("shopify.search_products", { query: "x", first: 50 })).toEqual({ query: "x", first: 20 });
    expect(capModelListArgs("woocommerce.list_products", { per_page: 6 })).toEqual({ per_page: 6 });
    expect(capModelListArgs("woocommerce.list_customer_orders", { per_page: 100 })).toEqual({ per_page: 100 });
  });
  it("★ through the runner: the store is asked for 20", async () => {
    const dispatched: any[] = [];
    const env: any = {
      tenantId: "T", conversationId: "C", aiAgentId: "A", lane: "replay", locale: "he", cardChannel: false, ctx: {}, skills: [],
      toolTimeoutMs: 1000, turn: newTurnTools(),
      deps: {
        evaluate: async () => ({ decision: "ALLOW" }),
        ground: async () => null,
        dispatch: async (call: any) => { dispatched.push(JSON.parse(call.function.arguments)); return { toolCallId: call.id, content: JSON.stringify({ ok: true, result: [] }) }; },
      },
    };
    await runToolRound(env, [{ id: "c1", function: { name: "woocommerce.list_products", arguments: JSON.stringify({ query: "זוחלים", in_stock: true, per_page: 100 }) } }] as any);
    expect(dispatched[0]).toMatchObject({ per_page: 20 });
  });
});
