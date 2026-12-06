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

describe("★ a product search that times out falls back to the store's own held titles (2026-11-29, prod Amazonas)", () => {
  const env = (catalogueMatches?: any): any => ({
    tenantId: "T", conversationId: "C", aiAgentId: "A", lane: "replay", locale: "he", cardChannel: false, ctx: {}, skills: [],
    toolTimeoutMs: 50, turn: newTurnTools(), incoming: "איזה זוחלים יש במלאי", ...(catalogueMatches ? { catalogueMatches } : {}),
    deps: {
      evaluate: async () => ({ decision: "ALLOW" }),
      ground: async () => null,
      dispatch: async () => new Promise(() => {}),
    },
  });
  const call = [{ id: "c1", function: { name: "woocommerce.list_products", arguments: JSON.stringify({ query: "זוחלים", per_page: 20 }) } }] as any;
  it("★ the matching titles, with their pages, and a note that price and stock were not read", async () => {
    const out: any[] = await runToolRound(env((q: string) => (q.includes("זוחלים") ? [{ title: "גקו נמרי", url: "https://amazonas.co.il/product/gecko/" }, { title: "חרדון מזוקן", url: null }] : [])), call);
    const body = JSON.parse(out[0].content);
    expect(body).toMatchObject({ ok: false, reason: "timeout", catalogue: [{ name: "גקו נמרי", permalink: "https://amazonas.co.il/product/gecko/" }, { name: "חרדון מזוקן" }] });
    expect(body.note).toMatch(/NOT read: never state a price or that it is in stock/);
  });
  it("no held titles, or none that match: the slow-search note as before", async () => {
    for (const e of [env(), env(() => [])]) {
      const out: any[] = await runToolRound(e, call);
      const body = JSON.parse(out[0].content);
      expect(body.catalogue).toBeUndefined();
      expect(body.note).toMatch(/did not answer in time/);
    }
  });
});
