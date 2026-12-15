/** ★ Product cards on WhatsApp (2026-12-14): one cta_url per card, at most 3; refused, without the image, then as text. */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ posts: [] as any[], refuse: (_p: any) => false }));
vi.mock("axios", () => ({
  default: {
    post: vi.fn(async (_url: string, body: any) => {
      H.posts.push(body);
      if (H.refuse(body)) throw Object.assign(new Error("400"), { response: { data: { error: { code: 131009, message: "bad" } } } });
      return { data: { messages: [{ id: `wamid.${H.posts.length}` }] } };
    }),
  },
}));
import { whatsappCards, whatsappCtaUrl, whatsappCardText, MAX_WHATSAPP_CARDS } from "../channels/whatsapp-product-cards";
import { whatsAppOutboundAdapter as WhatsAppAdapter } from "../channels/whatsapp.adapter";

const card = (i: number, x: Record<string, unknown> = {}) => ({ title: `מכנסי נטה ${i}`, subtitle: "₪120 · במלאי", imageUrl: `https://shop.example/${i}.jpg`, url: `https://shop.example/p/${i}/`, button: "נטה נייבי 💙", ...x });
const creds = { accessToken: "tok" } as any;

beforeEach(() => { H.posts = []; H.refuse = () => false; vi.spyOn(console, "warn").mockImplementation(() => {}); });

describe("★ the WhatsApp card", () => {
  it("image header, bold title and the price line, one URL button of at most 20", () => {
    const [c] = whatsappCards([card(1, { button: "a very long button text here" })]);
    expect(whatsappCtaUrl(c)).toEqual({
      type: "cta_url",
      header: { type: "image", image: { link: "https://shop.example/1.jpg" } },
      body: { text: "*מכנסי נטה 1*\n₪120 · במלאי" },
      action: { name: "cta_url", parameters: { display_text: "a very long button t", url: "https://shop.example/p/1/" } },
    });
    expect(whatsappCtaUrl(c, false)).not.toHaveProperty("header");
    expect(whatsappCardText(c)).toBe("*מכנסי נטה 1*\n₪120 · במלאי\nhttps://shop.example/p/1/");
  });
  it("at most 3; a card with no https page or no title is dropped; no image means no header; no line means the title", () => {
    const out = whatsappCards([card(1, { url: "http://x/" }), card(2, { title: "" }), card(3, { imageUrl: null, button: null }), card(4), card(5), card(6)]);
    expect(MAX_WHATSAPP_CARDS).toBe(3);
    expect(out.map((c) => c.title)).toEqual(["מכנסי נטה 3", "מכנסי נטה 4", "מכנסי נטה 5"]);
    expect(whatsappCtaUrl(out[0])).not.toHaveProperty("header");
    expect(out[0].button).toBe("מכנסי נטה 3");
  });
});

describe("★ WhatsAppAdapter.sendProductCards", () => {
  it("one interactive cta_url message per card, to the person; the first id back", async () => {
    const id = await WhatsAppAdapter.sendProductCards!(creds, "pn1", "972500000000", [card(1), card(2), card(3), card(4)] as any);
    expect(id).toBe("wamid.1");
    expect(H.posts).toHaveLength(3);
    expect(H.posts[0]).toMatchObject({ messaging_product: "whatsapp", to: "972500000000", type: "interactive", interactive: { type: "cta_url" } });
  });
  it("a refused image goes again without it; a refused cta_url goes as text with the link; never a throw", async () => {
    H.refuse = (b) => b.type === "interactive" && !!b.interactive.header;
    await WhatsAppAdapter.sendProductCards!(creds, "pn1", "9725", [card(1)] as any);
    expect(H.posts.map((p) => (p.type === "text" ? "text" : p.interactive.header ? "img" : "noimg"))).toEqual(["img", "noimg"]);
    H.posts = [];
    H.refuse = (b) => b.type === "interactive";
    expect(await WhatsAppAdapter.sendProductCards!(creds, "pn1", "9725", [card(1)] as any)).toBe("wamid.3");
    expect(H.posts[2]).toMatchObject({ type: "text", text: { body: "*מכנסי נטה 1*\n₪120 · במלאי\nhttps://shop.example/p/1/", preview_url: true } });
    H.posts = [];
    H.refuse = () => true;
    expect(await WhatsAppAdapter.sendProductCards!(creds, "pn1", "9725", [card(1)] as any)).toBeNull();
  });
});
