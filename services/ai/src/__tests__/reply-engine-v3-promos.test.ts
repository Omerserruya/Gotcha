/**
 * The deal prefetch's pure parts (2026-11-30, Omer: promotions read live on a deal ask): the cue, the shaping of what
 * was read into the model's sources (a private code never included), and the check of a reply against them.
 */
import { describe, it, expect } from "vitest";
import { promoAsk, redeemAsk, promoBlocks, wooRule, shopifyRule, promoNotInSources, bannerLines } from "../services/reply-engine/v3/promos";
import { verifyTurn, statesUndeclared } from "../services/reply-engine/v3/verify";

const src = (entries: Record<string, string>) => new Map(Object.entries(entries).map(([id, text]) => [id, { id, kind: "knowledge" as const, text }]));
const BANNERS = "Banners and announcement bars shown on shop.example, as the site wrote them, read on 2026-11-30:\n- 3+1 על כל הגרביים\n- קוד SUMMER25 ל-25% הנחה בקנייה מעל 200\n- 40% על פריטים נבחרים";

describe("the deal cue", () => {
  it.each([
    "יש מבצעים עכשיו?", "יש הנחה?", "מה קוד קופון לרכישה", "יש 3+1?", "המחיר בלי מע\"מ?", "is there a sale on?", "any deals today?",
    "יש הטבה למצטרפים?", "האם יש 25% הנחה?", "Black Friday?",
  ])("cues a deal ask: %s", (t) => expect(promoAsk(t)).toBe(true));
  it.each(["כמה עולה המשטח?", "איפה ההזמנה שלי?", "היי", "what are your opening hours"])("no deal: %s", (t) => expect(promoAsk(t)).toBe(false));
  it("where a code goes is a redeem ask; a code ask is not", () => {
    expect(redeemAsk("איפה מזינים את הקופון?")).toBe(true);
    expect(redeemAsk("where do I enter the code?")).toBe(true);
    expect(redeemAsk("מה קוד קופון לרכישה")).toBe(false);
  });
});

describe("the shaping: never a private code", () => {
  const now = Date.parse("2026-11-30T10:00:00Z");
  const coupons = [
    { id: 1, code: "SUMMER25", amount: "25", discount_type: "percent", minimum_amount: "200", status: "publish", usage_limit: null, usage_count: 3 },
    { id: 2, code: "DANA20", amount: "20", discount_type: "percent", status: "publish", usage_limit: null, usage_count: 9 },
    { id: 3, code: "credit575", amount: "549", discount_type: "fixed_cart", status: "publish", usage_limit: 1, usage_count: 0 },
    { id: 4, code: "VIPONLY40", amount: "40", discount_type: "percent", status: "publish", email_restrictions: ["a@b.c"] },
    { id: 5, code: "SECRET40", amount: "40", discount_type: "percent", status: "publish" },
    { id: 6, code: "OLD10", amount: "10", discount_type: "percent", status: "publish", date_expires_gmt: "2026-01-01T00:00:00" },
  ].map((c) => wooRule(c, now)!);
  it("a code the site shows is written; a live rule a banner advertises is its rule only; private and personal codes never", () => {
    const out = promoBlocks({ banners: BANNERS, rules: coupons, widget: [] });
    const all = out.blocks.map((b) => b.text).join("\n");
    expect(all).toContain("SUMMER25 (shown on the site): 25% off, on orders from 200");
    expect(all).toContain("A code discount whose code is not published (never give or guess a code for it): 40% off");
    for (const secret of ["DANA20", "credit575", "VIPONLY40", "SECRET40", "OLD10"]) expect(all.replace(BANNERS, "")).not.toContain(secret);
    expect(out.blocks.map((b) => b.id)).toEqual(["B1", "PR1"]);
    expect(out.banners).toBe(3);
  });
  it("no banners: no store code at all (none is shown), and a widget code is not repeated", () => {
    const out = promoBlocks({ banners: "", rules: coupons, widget: [{ code: "SUMMER25", amount: "25", discountType: "percent", expiresAt: null, minimumAmount: null }] });
    expect(out.blocks).toEqual([]);
    expect(out.rules).toBe(0);
  });
  it("Shopify: an automatic discount is given with no code; a customer-targeted code never", () => {
    const rules = [
      shopifyRule({ title: "Buy 3 get 1", summary: "Buy 3 items, get 1 free", status: "ACTIVE", kind: "bxgy" }, true)!,
      shopifyRule({ code: "MYSELF", value: "-15.0", value_type: "percentage", status: "active", prerequisite_customer_ids: [42] }, false)!,
    ];
    const out = promoBlocks({ banners: "- MYSELF 15%", rules, widget: [] });
    const all = out.blocks.find((b) => b.id === "PR1")!.text;
    expect(all).toContain("Automatic (no code needed): Buy 3 items, get 1 free");
    expect(all).not.toContain("MYSELF");
  });
  it("the banner lines are the document's own \"- \" lines; the none-shown document has none", () => {
    expect(bannerLines(BANNERS)).toHaveLength(3);
    expect(bannerLines("No banner or announcement bar was shown on x.co when it was read on 2026-11-30.")).toEqual([]);
  });
});

describe("the check: a deal or a way to redeem no source holds", () => {
  it("★ a coupon field with no code promotion found is invented (the bot's \"coupon field in the cart\")", () => {
    const s = src({ S1: "a coupon code is entered in the \"קוד קופון\" field in the cart or on the checkout page, then applied.", K1: "החלפה תוך 14 יום." });
    expect(promoNotInSources("אפשר להזין את הקוד בשדה הקופון בעגלה.", s, "יש מבצע?")).toBeTruthy();
    // She asked where a code goes (she holds one): the platform's fact answers it.
    expect(promoNotInSources("מזינים את הקוד בשדה הקופון בעגלה.", s, "איפה מזינים את הקופון?")).toBeNull();
  });
  it("a code promotion read this turn and the platform's fact: the way to redeem it stands", () => {
    const s = src({ D1: "WELCOME10: 10% off", S1: "a coupon code is entered in the \"קוד קופון\" field in the cart or on the checkout page, then applied." });
    expect(promoNotInSources("יש קוד WELCOME10 ל-10% הנחה, מזינים אותו בקופה.", s)).toBeNull();
  });
  it("★ a percentage no source states (40% for a 37% sale) fails; the sale's own prices give 37%", () => {
    const s = new Map([["SALE1", { id: "SALE1", kind: "product" as const, text: JSON.stringify({ name: "משטח", regular_price: "100", sale_price: "63", on_sale: true }) }]]);
    expect(promoNotInSources("המשטח במבצע של 40% הנחה.", s)).toBe("40%");
    expect(promoNotInSources("המשטח במבצע של 37% הנחה.", s)).toBeNull();
    // A percentage that is no deal is not judged.
    expect(promoNotInSources("המגבת 100% כותנה.", s)).toBeNull();
  });
  it("an N+M deal, a price without VAT and a code are only as a source states them; the bot's own earlier reply is no source", () => {
    expect(promoNotInSources("יש 3+1 על כל הגרביים!", src({ B1: BANNERS }))).toBeNull();
    expect(promoNotInSources("יש 1+1 על כל החנות!", src({ B1: BANNERS }))).toBe("1+1");
    expect(promoNotInSources("כל המחירים באתר ללא מע\"מ.", src({ B1: BANNERS }))).toBeTruthy();
    expect(promoNotInSources("כל המחירים באתר ללא מע\"מ.", src({ K1: "המחירים באתר ללא מע\"מ (אילת)." }))).toBeNull();
    expect(promoNotInSources("אפשר להשתמש בקוד SECRET40.", src({ B1: BANNERS }))).toBe("SECRET40");
    expect(promoNotInSources("יש 1+1 על כל החנות!", src({ previous_reply: "יש 1+1 על כל החנות!" }))).toBe("1+1");
  });
  it("in verifyTurn it is a fact reason (not style), and salvage finds its sentence", () => {
    const v = verifyTurn({ reply: "יש לנו 1+1 על הכל.", claims: [], sources: src({ K1: "החלפה תוך 14 יום." }), handoff: false });
    expect(v.ok).toBe(false);
    const reason = String(v.failed[0].reason);
    expect(reason).toMatch(/^the reply states a promotion no source of this turn gives \("1\+1"\)/);
    expect(statesUndeclared(reason, "יש לנו 1+1 על הכל.")).toBe(true);
    expect(statesUndeclared(reason, "שמחה לעזור.")).toBe(false);
  });
});
