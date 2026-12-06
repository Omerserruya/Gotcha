/**
 * The durable commerce store (migration 20261124150000_commerce_measurement): rows as the report reads them, an
 * order once even when two writers race, one token per conversation, a token never crosses tenants, and the store
 * is used only once its tables exist.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
const shared = vi.hoisted(() => ({ probes: 0 }));
vi.mock("@chatcenter/shared", () => ({ prisma: { $queryRawUnsafe: async () => { shared.probes++; return [{ ok: false }]; } } }));
import { tablesCommerceStore, newLinkToken } from "../services/commerce-measure/tables-store";
import { commerceStore, detectCommerceTables, setCommerceStoreForTests, unstoredCommerceStore } from "../services/commerce-measure/store";
import { TOKEN } from "../services/commerce-measure/links";

class P2002 extends Error { code = "P2002"; }

function fakeDb() {
  const events: any[] = [];
  const tokens: any[] = [];
  return {
    events, tokens,
    commerceEvent: {
      // A write that throws on a repeat makes Prisma log the error: the store must skip duplicates instead.
      create: async () => { throw new Error("create logs a unique violation; use createMany skipDuplicates"); },
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const d of data) {
          if (events.some((e) => e.tenantId === d.tenantId && e.dedupeKey === d.dedupeKey)) { if (!skipDuplicates) throw new P2002("unique"); continue; }
          events.push({ ...d, unitPrice: d.unitPrice == null ? null : { toString: () => String(d.unitPrice) } });
          count++;
        }
        return { count };
      },
      findUnique: async ({ where }: any) => events.find((e) => e.tenantId === where.tenantId_dedupeKey.tenantId && e.dedupeKey === where.tenantId_dedupeKey.dedupeKey) ?? null,
      findMany: async ({ where }: any) => events.filter((e) => e.tenantId === where.tenantId && e.at >= where.at.gte && e.at <= where.at.lte),
    },
    commerceLinkToken: {
      create: async () => { throw new Error("create logs a unique violation; use createMany skipDuplicates"); },
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const d of data) {
          if (tokens.some((t) => t.token === d.token || t.conversationId === d.conversationId)) { if (!skipDuplicates) throw new P2002("unique"); continue; }
          tokens.push(d);
          count++;
        }
        return { count };
      },
      findUnique: async ({ where }: any) => tokens.find((t) => (where.token ? t.token === where.token : t.conversationId === where.conversationId)) ?? null,
    },
  };
}

afterEach(() => setCommerceStoreForTests(null));
const at = new Date("2026-11-24T10:00:00Z");

describe("★ the tables store", () => {
  it("an add with its line value; a failure with its code; read back as numbers", async () => {
    const db = fakeDb();
    const s = tablesCommerceStore(db);
    expect(await s.recordAddToCart({ tenantId: "t1", conversationId: "c1", channel: "WEBCHAT", source: "widget_card", storePlatform: "woocommerce", productId: "5", variantId: "5", quantity: 3, unitPrice: 33.3, currency: "ILS", at, dedupeKey: "cart:a" })).toBe("recorded");
    expect(await s.recordAddToCartFailed({ tenantId: "t1", conversationId: "c1", channel: "WEBCHAT", source: "widget_card", storePlatform: "woocommerce", code: "out_of_stock", at, dedupeKey: "cart-failed:b" })).toBe("recorded");
    expect(db.events[0]).toMatchObject({ kind: "add_to_cart", lineValue: 99.9, quantity: 3 });
    const rows = await s.rows("t1", new Date(at.getTime() - 1), new Date(at.getTime() + 1));
    expect(rows.map((r) => [r.kind, r.unitPrice, r.failCode])).toEqual([["add_to_cart", 33.3, null], ["add_to_cart_failed", null, "out_of_stock"]]);
    expect(await s.rows("t2", new Date(0), new Date(at.getTime() + 1))).toEqual([]);
  });
  it("★ an order once: the second writer gets duplicate; the same order id in another store counts", async () => {
    const db = fakeDb();
    const s = tablesCommerceStore(db);
    const o = { tenantId: "t1", storePlatform: "woocommerce" as const, orderId: "5512", total: 249, currency: "ILS", matchedBy: "contact" as const, conversationId: "c1", channel: "WHATSAPP", at };
    expect(await Promise.all([s.recordAttributedOrder(o), s.recordAttributedOrder(o)])).toEqual(["recorded", "duplicate"]);
    expect(await s.hasOrder("t1", "woocommerce", "5512")).toBe(true);
    expect(await s.hasOrder("t1", "shopify", "5512")).toBe(false);
    expect(await s.recordAttributedOrder({ ...o, storePlatform: "shopify" })).toBe("recorded");
    expect(db.events.map((e) => e.dedupeKey)).toEqual(["order:woocommerce:5512", "order:shopify:5512"]);
  });
  it("★ one token per conversation, reused; a race reads the winner's; another tenant gets nothing", async () => {
    const db = fakeDb();
    let k = 0;
    const s = tablesCommerceStore(db, () => `Tok${String(++k).padStart(7, "0")}`);
    const [a, b] = await Promise.all([s.linkToken("t1", "c1", "WHATSAPP"), s.linkToken("t1", "c1", "WHATSAPP")]);
    expect(a).toBe(b);
    expect(db.tokens).toHaveLength(1);
    expect(await s.linkToken("t1", "c1", "WHATSAPP")).toBe(a);
    expect(await s.conversationForToken("t1", a!)).toEqual({ conversationId: "c1", channel: "WHATSAPP" });
    expect(await s.conversationForToken("t2", a!)).toBeNull();
    expect(await s.linkToken("t2", "c1", "WHATSAPP")).toBeNull();
  });
  it("a taken token is minted again", async () => {
    const db = fakeDb();
    const mints = ["SameSame00", "SameSame00", "Different0"];
    const s = tablesCommerceStore(db, () => mints.shift()!);
    expect(await s.linkToken("t1", "c1", "WHATSAPP")).toBe("SameSame00");
    expect(await s.linkToken("t1", "c2", "WHATSAPP")).toBe("Different0");
  });
  it("tokens: 10 base62 characters, the shape the reader accepts", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) { const t = newLinkToken(); expect(t).toMatch(TOKEN); seen.add(t); }
    expect(seen.size).toBe(200);
  });
});

describe("★ the tables are used only once they exist", () => {
  it("no tables: not durable; tables: durable; switched off by env: not durable", async () => {
    setCommerceStoreForTests(null);
    expect(await detectCommerceTables({ $queryRawUnsafe: async () => [{ ok: false }] }, {})).toBe(false);
    expect(commerceStore()).toBe(unstoredCommerceStore);
    expect(await detectCommerceTables({ $queryRawUnsafe: async () => [{ ok: true }] }, {})).toBe(true);
    expect(commerceStore().durable).toBe(true);
    expect(await detectCommerceTables({ $queryRawUnsafe: async () => [{ ok: true }] }, { COMMERCE_MEASURE_STORE: "off" })).toBe(false);
    expect(commerceStore()).toBe(unstoredCommerceStore);
    expect(await detectCommerceTables({ $queryRawUnsafe: async () => { throw new Error("db down"); } }, {})).toBe(false);
  });
});

describe("★ the tables are looked for at start", () => {
  it("ai's startup looks once, so the first reply already has its token", () => {
    const src = readFileSync(join(__dirname, "..", "index.ts"), "utf8");
    expect(src).toMatch(/^void detectCommerceTables\(\)\.catch\(/m);
  });
  it("a look at start counts as the look: the first reply does not look again", async () => {
    setCommerceStoreForTests(null);
    shared.probes = 0;
    // As at start, long after the last look.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60 * 60_000);
    try {
      expect(await detectCommerceTables()).toBe(false);
      expect(shared.probes).toBe(1);
      commerceStore();
      await vi.advanceTimersByTimeAsync(0);
      expect(shared.probes).toBe(1);
      vi.setSystemTime(Date.now() + 11 * 60_000);
      commerceStore();
      await vi.advanceTimersByTimeAsync(0);
      expect(shared.probes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
