/**
 * Every adapter answers to the name the dispatcher gives it (2026-11-30, prod, Teva: every Baldar call failed with
 * "baldar_404: unknown tool list_recent_deliveries"; Konimbo and Hyp the same). executeAdapterTool passes the BARE
 * tool name (splitToolName), and those adapters switched on "baldar.list_recent_deliveries". Their own tests called
 * execute() with the prefixed name, so nothing saw it. This holds EVERY registered adapter, for EVERY tool it
 * declares, to the dispatcher's split: whatever else fails (no credentials, no network), it is never "unknown tool".
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import "../services/connectors";
import "../services/connectors/baldar.adapter";
import "../services/connectors/konimbo.adapter";
import "../services/connectors/yaadpay.adapter";
import { listAdapters, splitToolName } from "../services/connectors/integration-framework";

const UNKNOWN = /unknown[_ ]?(?:\w+_)?tool|unknown tool/i;

beforeAll(() => { vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network blocked in this test"); })); });
afterAll(() => { vi.unstubAllGlobals(); });

describe("★ every adapter answers to the dispatcher's tool name", () => {
  it("splitToolName gives the slug and the bare name", () => {
    expect(splitToolName("baldar.list_recent_deliveries")).toEqual({ slug: "baldar", toolName: "list_recent_deliveries" });
    expect(splitToolName("nodot")).toBeNull();
  });
  const adapters = listAdapters();
  it("the registry has the adapters this guards", () => {
    const slugs = adapters.map((a) => a.slug);
    for (const s of ["baldar", "konimbo", "yaadpay", "woocommerce", "shopify"]) expect(slugs).toContain(s);
  });
  // A credential blob of the right shape for as many adapters as possible, so execute() reaches its tool switch.
  const CREDS = { serverUrl: "https://courier.example", customerCode: "270", masof: "0010345518", apiKey: "k", passP: "p", apiToken: "t", token: "t", accessToken: "t", storeUrl: "https://store.example", consumerKey: "ck", consumerSecret: "cs", shop: "x.myshopify.com" };
  const call = async (adapter: any, toolName: string) => {
    adapter.__fetch = vi.fn(async () => { throw new Error("network blocked in this test"); });
    try { await adapter.execute({ ctx: { tenantId: "t1", tenantIntegrationId: "ti1", conversationId: null }, toolName, args: {}, credentials: CREDS, config: { storeUrl: "https://store.example" } }); return ""; }
    catch (e: any) { return String(e?.message ?? e); }
  };
  // The adapters that broke must reach their switch here, so the check below is real for them.
  const MUST_REACH = new Set(["baldar", "konimbo", "yaadpay"]);
  for (const adapter of adapters) {
    it(`${adapter.slug}: every declared tool is known under the name the dispatcher passes`, async () => {
      const tools = adapter.tools();
      expect(tools.length).toBeGreaterThan(0);
      // A name no adapter has: proves execute() reached the point where it tells tools apart.
      const reaches = UNKNOWN.test(await call(adapter, "no_such_tool_xyz"));
      if (MUST_REACH.has(adapter.slug)) expect(reaches, `${adapter.slug} never reached its tool switch`).toBe(true);
      if (!reaches) return;
      for (const t of tools) {
        const split = splitToolName(t.name);
        expect(split, t.name).not.toBeNull();
        expect(split!.slug, t.name).toBe(adapter.slug);
        const message = await call(adapter, split!.toolName);
        expect(message, `${t.name} -> ${message}`).not.toMatch(UNKNOWN);
      }
    });
  }
});
