/**
 * ★ URL buttons on each channel, as Meta takes them (2026-12-01, Omer A7): WhatsApp one cta_url button alone;
 * Messenger and Instagram a button template, web_url and postback mixed, the postback's payload the button id.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ posts: [] as Array<{ url: string; body: any }> }));
vi.mock("axios", () => ({ default: { post: vi.fn(async (url: string, body: any) => { H.posts.push({ url, body }); return { data: { messages: [{ id: "wamid.1" }], message_id: "mid.1" } }; }), get: vi.fn() } }));
import { whatsAppOutboundAdapter as WhatsAppAdapter } from "../channels/whatsapp.adapter";
import { messengerOutboundAdapter as MessengerAdapter } from "../channels/messenger.adapter";
import { instagramOutboundAdapter as InstagramAdapter } from "../channels/instagram.adapter";

beforeEach(() => { H.posts = []; });
const creds: any = { accessToken: "tok" };

describe("★ link buttons", () => {
  it("WhatsApp: one URL button as an interactive cta_url", async () => {
    expect(await (WhatsAppAdapter as any).sendButtonsWithLinks(creds, "pn1", "9725", "The catalogue", [{ id: "u", type: "url", title: "Open the catalogue now please", url: "https://drive.google.com/x" }])).toBe("wamid.1");
    expect(H.posts[0].body.interactive).toEqual({ type: "cta_url", body: { text: "The catalogue" }, action: { name: "cta_url", parameters: { display_text: "Open the catalogue n", url: "https://drive.google.com/x" } } });
  });
  it("WhatsApp: a reply button beside it, or two links, is refused before any call", async () => {
    await expect((WhatsAppAdapter as any).sendButtonsWithLinks(creds, "pn1", "9725", "x", [{ id: "u", type: "url", title: "A", url: "https://a" }, { id: "r", type: "reply", title: "B" }])).rejects.toThrow(/whatsapp_invalid_buttons/);
    expect(H.posts).toHaveLength(0);
  });
  it("Messenger and Instagram: a button template, web_url and postback (payload = the button id)", async () => {
    const buttons = [{ id: "u", type: "url", title: "Open", url: "https://drive.google.com/x" }, { id: "call", type: "reply", title: "Call me" }];
    await (MessengerAdapter as any).sendButtonsWithLinks(creds, "page1", "psid1", "The catalogue", buttons);
    await (InstagramAdapter as any).sendButtonsWithLinks({ ...creds, igLogin: true }, "ig1", "igsid1", "The catalogue", buttons);
    for (const p of H.posts) {
      expect(p.body.message.attachment).toEqual({ type: "template", payload: { template_type: "button", text: "The catalogue", buttons: [{ type: "web_url", url: "https://drive.google.com/x", title: "Open" }, { type: "postback", title: "Call me", payload: "call" }] } });
    }
    expect(H.posts[0].body.messaging_type).toBe("RESPONSE");
  });
});

describe("★ Instagram's private reply with real buttons (2026-12-01, probed on prod: Meta takes a generic template there)", () => {
  it("recipient comment_id, a generic template, postback (payload = id) and web_url buttons, three at most", async () => {
    const r = await (InstagramAdapter as any).sendPrivateReplyTemplate(creds, "ig", "cm1", { title: "רוצה את המדריך?" }, [
      { type: "postback", id: "b1", title: "שלחי לי !" }, { type: "web_url", url: "https://guide.example/x", title: "למדריך" },
      { type: "postback", id: "b2", title: "two" }, { type: "postback", id: "b3", title: "three" },
    ]);
    expect(r).toEqual({ messageId: "mid.1", recipientPsid: null });
    expect(H.posts[0].body.recipient).toEqual({ comment_id: "cm1" });
    const el = H.posts[0].body.message.attachment.payload;
    expect(el.template_type).toBe("generic");
    expect(el.elements[0].title).toBe("רוצה את המדריך?");
    expect(el.elements[0].buttons).toEqual([
      { type: "postback", title: "שלחי לי !", payload: "b1" }, { type: "web_url", url: "https://guide.example/x", title: "למדריך" }, { type: "postback", title: "two", payload: "b2" },
    ]);
  });
});

describe("★ a longer private reply: the button template (text up to 640)", () => {
  it("template_type button, the text and the buttons", async () => {
    const text = "ת".repeat(300);
    await (InstagramAdapter as any).sendPrivateReplyTemplate(creds, "ig", "cm2", { text }, [{ type: "postback", id: "b1", title: "שלחי לי !" }]);
    const p = H.posts[0].body.message.attachment.payload;
    expect(H.posts[0].body.recipient).toEqual({ comment_id: "cm2" });
    expect(p).toEqual({ template_type: "button", text, buttons: [{ type: "postback", title: "שלחי לי !", payload: "b1" }] });
  });
});
