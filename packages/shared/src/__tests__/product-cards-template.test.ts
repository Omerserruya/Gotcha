/**
 * ★ Product cards on Instagram and Messenger (2026-12-14): one generic template carousel, Meta's limits.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ posts: [] as Array<{ url: string; body: any }>, fail: false }));
vi.mock("axios", () => ({ default: { post: vi.fn(async (url: string, body: any) => { H.posts.push({ url, body }); if (H.fail) throw Object.assign(new Error("400"), { response: { data: { error: { code: 100 } } } }); return { data: { message_id: "mid.1" } }; }), get: vi.fn() } }));
import { productCardsPayload, cutTo, MAX_PRODUCT_CARDS } from "../channels/product-cards-template";
import { messengerOutboundAdapter as MessengerAdapter } from "../channels/messenger.adapter";
import { instagramOutboundAdapter as InstagramAdapter } from "../channels/instagram.adapter";

beforeEach(() => { H.posts = []; H.fail = false; });
const creds: any = { accessToken: "tok" };
const card = (i: number, extra: Record<string, unknown> = {}) => ({ title: `Product ${i}`, subtitle: "₪120 · במלאי", imageUrl: `https://shop.example/p${i}.jpg`, url: `https://shop.example/product/p${i}/`, button: `Line ${i}`, ...extra });

describe("★ productCardsPayload", () => {
  it("one element per card: title, subtitle, image, the page as default action and its one link button", () => {
    expect(productCardsPayload([card(1)])).toEqual({
      template_type: "generic",
      elements: [{
        title: "Product 1", subtitle: "₪120 · במלאי", image_url: "https://shop.example/p1.jpg",
        default_action: { type: "web_url", url: "https://shop.example/product/p1/" },
        buttons: [{ type: "web_url", url: "https://shop.example/product/p1/", title: "Line 1" }],
      }],
    });
  });
  it("at most 10 cards", () => {
    const p: any = productCardsPayload(Array.from({ length: 13 }, (_, i) => card(i)));
    expect(p.elements).toHaveLength(MAX_PRODUCT_CARDS);
    expect(p.elements[9].title).toBe("Product 9");
  });
  it("the button is never longer than 20; with no line it is the title cut to 20", () => {
    const p: any = productCardsPayload([
      card(1, { button: "מכנסי נטה נייבי 💙 במידה גדולה במיוחד" }),
      card(2, { title: "סווטשירט קלאוד צווארון גבוה אפור מלאנז'", button: null }),
    ]);
    expect(Array.from(p.elements[0].buttons[0].title).length).toBeLessThanOrEqual(20);
    expect(p.elements[1].buttons[0].title).toBe(cutTo("סווטשירט קלאוד צווארון גבוה אפור מלאנז'", 20));
    expect(Array.from(p.elements[1].buttons[0].title).length).toBeLessThanOrEqual(20);
  });
  it("title and subtitle cut to 80; an emoji is never split", () => {
    const p: any = productCardsPayload([card(1, { title: "א".repeat(100), subtitle: "ב".repeat(79) + "💙💙" })]);
    expect(Array.from(p.elements[0].title)).toHaveLength(80);
    expect(Array.from(p.elements[0].subtitle)).toHaveLength(80);
    expect(p.elements[0].subtitle.endsWith("💙")).toBe(true);
  });
  it("a card with no https page or no title is dropped; an http image is left out; none left gives null", () => {
    const p: any = productCardsPayload([card(1, { url: "http://shop.example/x" }), card(2, { title: "  " }), card(3, { imageUrl: "http://x/y.jpg", subtitle: null })]);
    expect(p.elements.map((e: any) => e.title)).toEqual(["Product 3"]);
    expect(p.elements[0]).not.toHaveProperty("image_url");
    expect(p.elements[0]).not.toHaveProperty("subtitle");
    expect(productCardsPayload([card(1, { url: "javascript:alert(1)" })])).toBeNull();
    expect(productCardsPayload([])).toBeNull();
  });
});

describe("★ sendProductCards", () => {
  it("Instagram and Messenger post the carousel to the person; Messenger as a RESPONSE", async () => {
    expect(await (InstagramAdapter as any).sendProductCards({ ...creds, igLogin: true }, "ig1", "igsid1", [card(1), card(2)])).toBe("mid.1");
    expect(await (MessengerAdapter as any).sendProductCards(creds, "page1", "psid1", [card(1)])).toBe("mid.1");
    expect(H.posts[0].body.recipient).toEqual({ id: "igsid1" });
    expect(H.posts[0].body.message.attachment.payload.elements).toHaveLength(2);
    expect(H.posts[1].body.messaging_type).toBe("RESPONSE");
    expect(H.posts[1].body.message.attachment.type).toBe("template");
  });
  it("nothing to send: no call, null", async () => {
    expect(await (InstagramAdapter as any).sendProductCards(creds, "ig1", "igsid1", [card(1, { url: "" })])).toBeNull();
    expect(H.posts).toHaveLength(0);
  });
  it("Meta refuses: null, never a throw", async () => {
    H.fail = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await (MessengerAdapter as any).sendProductCards(creds, "page1", "psid1", [card(1)])).toBeNull();
    spy.mockRestore();
  });
});
