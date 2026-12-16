import { describe, it, expect } from "vitest";
import { whatsAppInboundAdapter } from "../channels/whatsapp.adapter";
import { messengerInboundAdapter } from "../channels/messenger.adapter";
import { instagramInboundAdapter } from "../channels/instagram.adapter";

/**
 * What survives the trip from a customer's phone into a Message row.
 *
 * Every field here is one the inbox cannot recover later. WhatsApp expires
 * media a few days after it is sent and the media id is the only handle on it,
 * so an id we fail to extract is a file gone for good - not a rendering bug
 * that can be fixed by reloading.
 */

function waPayload(msg: any) {
  return {
    object: "whatsapp_business_account",
    entry: [{
      id: "WABA_1",
      changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: "PN_1" },
          contacts: [{ profile: { name: "Dana" } }],
          messages: [{ from: "972541111111", id: "wamid.1", timestamp: "1760000000", ...msg }],
        },
      }],
    }],
  };
}

const wa = (msg: any) => whatsAppInboundAdapter.extractMessages(waPayload(msg))[0].content;

describe("WhatsApp inbound media", () => {
  it("carries the media id for a voice note", () => {
    // The regression that made voice notes unrecoverable: `audio` returned no
    // mediaUrl at all, so there was nothing to download with.
    const c = wa({ type: "audio", audio: { id: "MEDIA_A", mime_type: "audio/ogg; codecs=opus", voice: true } });

    expect(c.mediaUrl).toBe("MEDIA_A");
    expect(c.voice).toBe(true);
    expect(c.mimeType).toBe("audio/ogg; codecs=opus");
    expect(c.text).toBe("[Voice message]");
  });

  it("distinguishes an attached audio file from a voice note", () => {
    const c = wa({ type: "audio", audio: { id: "MEDIA_B", mime_type: "audio/mpeg" } });

    expect(c.mediaUrl).toBe("MEDIA_B");
    expect(c.voice).toBe(false);
    expect(c.text).toBe("[Audio message]");
  });

  it("keeps the sender's filename on a document", () => {
    // Stored media gets a UUID name, so this is the only thing that can label
    // the download. Without it the agent is offered "9f3c....pdf".
    const c = wa({
      type: "document",
      document: { id: "MEDIA_C", filename: "Invoice 2026-08.pdf", mime_type: "application/pdf" },
    });

    expect(c.mediaUrl).toBe("MEDIA_C");
    expect(c.fileName).toBe("Invoice 2026-08.pdf");
    expect(c.mimeType).toBe("application/pdf");
    // The filename beats the literal "[Document]" as the body.
    expect(c.caption).toBe("Invoice 2026-08.pdf");
  });

  it("prefers a real caption over the filename", () => {
    const c = wa({
      type: "document",
      document: { id: "MEDIA_D", filename: "scan.pdf", caption: "here is the signed copy" },
    });

    expect(c.caption).toBe("here is the signed copy");
    expect(c.fileName).toBe("scan.pdf");
  });

  it("keeps a sticker as a sticker, with its media id and mime (2026-10-09)", () => {
    const c = wa({ type: "sticker", sticker: { id: "MEDIA_E", mime_type: "image/webp" } });

    expect(c.type).toBe("sticker");
    expect(c.mediaUrl).toBe("MEDIA_E");
    expect(c.mimeType).toBe("image/webp");
    expect(c.caption).toBe("[Sticker]");
  });

  it("still carries images and video with their mime", () => {
    expect(wa({ type: "image", image: { id: "M1", mime_type: "image/jpeg" } })).toMatchObject({
      type: "image", mediaUrl: "M1", mimeType: "image/jpeg",
    });
    expect(wa({ type: "video", video: { id: "M2", mime_type: "video/mp4" } })).toMatchObject({
      type: "video", mediaUrl: "M2", mimeType: "video/mp4",
    });
  });
});

describe("Messenger inbound media", () => {
  const mm = (attachment: any) =>
    messengerInboundAdapter.extractMessages({
      object: "page",
      entry: [{ messaging: [{ sender: { id: "psid" }, timestamp: 1760000000000, message: { mid: "m1", attachments: [attachment] } }] }],
    })[0].content;

  it("keeps the filename on a file attachment", () => {
    const c = mm({ type: "file", name: "quote.pdf", payload: { url: "https://cdn/x.pdf" } });

    expect(c).toMatchObject({ type: "document", mediaUrl: "https://cdn/x.pdf", fileName: "quote.pdf", caption: "quote.pdf" });
  });

  it("marks audio as a voice note", () => {
    expect(mm({ type: "audio", payload: { url: "https://cdn/a.mp4" } })).toMatchObject({
      type: "audio", mediaUrl: "https://cdn/a.mp4", voice: true,
    });
  });
});

describe("Instagram inbound media", () => {
  const ig = (attachment: any) =>
    instagramInboundAdapter.extractMessages({
      object: "instagram",
      entry: [{ messaging: [{ sender: { id: "igsid" }, timestamp: 1760000000000, message: { mid: "m1", attachments: [attachment] } }] }],
    })[0].content;

  it("marks audio as a voice note", () => {
    expect(ig({ type: "audio", payload: { url: "https://cdn/a.m4a" } })).toMatchObject({
      type: "audio", mediaUrl: "https://cdn/a.m4a", voice: true,
    });
  });

  it("★ a shared reel carries its caption, inside the placeholder (prod One Of A Kind: \"[ig_reel attachment]\", asked about twice)", () => {
    expect(ig({ type: "ig_reel", payload: { reel_video_id: "r1", title: "שמלת  ערב [חדשה] \"ורודה\"", url: "https://cdn/r.mp4" } })).toMatchObject({ type: "text", text: '[Shared reel: "שמלת ערב חדשה ורודה"]' });
    expect(ig({ type: "ig_reel", payload: { reel_video_id: "r1" } })).toMatchObject({ type: "text", text: "[Shared reel]" });
    expect(ig({ type: "share", payload: { url: "https://x" } })).toMatchObject({ type: "text", text: "[Shared post]" });
  });

  it("★ a shared post sent as ig_post (Meta's shape now, 2026-12-15 dev) is a shared post with its media id and link", () => {
    expect(ig({ type: "ig_post", payload: { ig_post_media_id: "18124787942605769", url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" } })).toMatchObject({
      type: "text", text: "[Shared post]", igContext: { kind: "post_share", mediaId: "18124787942605769", url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" },
    });
  });
  it("keeps a story mention's link (it used to be dropped, leaving only \"[Story mention]\")", () => {
    expect(ig({ type: "story_mention", payload: { url: "https://lookaside.fbsbx.com/story/1" } })).toMatchObject({
      type: "text", text: "[Story mention]", storyMention: { url: "https://lookaside.fbsbx.com/story/1" },
    });
    expect(ig({ type: "story_mention", payload: {} })).toMatchObject({ storyMention: { url: null } });
  });

  it("handles a file attachment rather than printing it as text", () => {
    expect(ig({ type: "file", name: "brief.pdf", payload: { url: "https://cdn/b.pdf" } })).toMatchObject({
      type: "document", mediaUrl: "https://cdn/b.pdf", fileName: "brief.pdf",
    });
  });
});

describe("every attachment of a Meta DM, not only the first (B0.2, 2026-12-14)", () => {
  const igAll = (message: any) =>
    instagramInboundAdapter.extractMessages({
      object: "instagram",
      entry: [{ messaging: [{ sender: { id: "igsid" }, timestamp: 1760000000000, message: { mid: "m1", ...message } }] }],
    });
  const mmAll = (message: any) =>
    messengerInboundAdapter.extractMessages({
      object: "page",
      entry: [{ messaging: [{ sender: { id: "psid" }, timestamp: 1760000000000, message: { mid: "m1", ...message } }] }],
    });

  it("★ two photos sent together are two rows; the first keeps the mid, the second is mid#2", () => {
    const rows = igAll({ attachments: [{ type: "image", payload: { url: "https://cdn/1.jpg" } }, { type: "image", payload: { url: "https://cdn/2.jpg" } }] });
    expect(rows.map((r) => r.externalMessageId)).toEqual(["m1", "m1#2"]);
    expect(rows.map((r) => r.content.mediaUrl)).toEqual(["https://cdn/1.jpg", "https://cdn/2.jpg"]);
    expect(rows.every((r) => r.content.type === "image" && r.senderId === "igsid")).toBe(true);
  });

  it("a text with a photo keeps the text first, then the photo", () => {
    const rows = igAll({ text: "do you have this in M?", attachments: [{ type: "image", payload: { url: "https://cdn/1.jpg" } }] });
    expect(rows.map((r) => [r.externalMessageId, r.content.type])).toEqual([["m1", "text"], ["m1#2", "image"]]);
    expect(rows[0].content.text).toBe("do you have this in M?");
  });

  it("a link preview riding on a text is not a second message", () => {
    expect(mmAll({ text: "look https://x.co", attachments: [{ type: "fallback", payload: { url: "https://x.co" } }] })).toHaveLength(1);
    expect(igAll({ text: "look", attachments: [{ type: "share", payload: { url: "https://x" } }] })).toHaveLength(1);
  });

  it("a voice note stays one audio row, typed audio (the inbox shows its transcript only for audio)", () => {
    const rows = igAll({ attachments: [{ type: "audio", payload: { url: "https://cdn/a.mp4" } }] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ externalMessageId: "m1", content: { type: "audio", voice: true } });
  });

  it("Messenger splits the same way", () => {
    const rows = mmAll({ attachments: [{ type: "image", payload: { url: "https://cdn/1.jpg" } }, { type: "file", name: "a.pdf", payload: { url: "https://cdn/a.pdf" } }] });
    expect(rows.map((r) => [r.externalMessageId, r.content.type])).toEqual([["m1", "image"], ["m1#2", "document"]]);
  });

  it("caps one message at 10 rows", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ type: "image", payload: { url: `https://cdn/${i}.jpg` } }));
    expect(igAll({ attachments: many })).toHaveLength(10);
  });
});

describe("what an Instagram DM refers to (igContext, B1.1, 2026-12-14)", () => {
  const ig = (message: any) =>
    instagramInboundAdapter.extractMessages({
      object: "instagram",
      entry: [{ messaging: [{ sender: { id: "igsid" }, timestamp: 1760000000000, message: { mid: "m1", ...message } }] }],
    });

  it("★ a reply to the brand's story carries the story's id and link", () => {
    const [row] = ig({ text: "יש את זה בשחור?", reply_to: { story: { id: "st1", url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=st1" } } });
    expect(row.content).toEqual({ type: "text", text: "יש את זה בשחור?", igContext: { kind: "story_reply", mediaId: "st1", url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=st1" } });
  });

  it("a quoted DM (reply_to.mid) is not a story reply", () => {
    const [row] = ig({ text: "כן", reply_to: { mid: "m0" } });
    expect(row.content.igContext).toBeUndefined();
    expect(row.replyToExternalId).toBe("m0");
  });

  it("a shared post: its link, and its caption inside the placeholder", () => {
    const [row] = ig({ attachments: [{ type: "share", payload: { url: "https://lookaside.fbsbx.com/p/1", title: "קולקציה  [חדשה]" } }] });
    expect(row.content).toEqual({ type: "text", text: '[Shared post: "קולקציה חדשה"]', igContext: { kind: "post_share", url: "https://lookaside.fbsbx.com/p/1", caption: "קולקציה חדשה" } });
  });

  it("a shared reel: its video id, link and caption", () => {
    const [row] = ig({ attachments: [{ type: "ig_reel", payload: { reel_video_id: "r1", title: "שמלה", url: "https://scontent.cdninstagram.com/r.mp4" } }] });
    expect(row.content.igContext).toEqual({ kind: "reel_share", mediaId: "r1", url: "https://scontent.cdninstagram.com/r.mp4", caption: "שמלה" });
  });

  it("a story mention keeps storyMention for the automations, and gets igContext", () => {
    const [row] = ig({ attachments: [{ type: "story_mention", payload: { url: "https://lookaside.fbsbx.com/story/1" } }] });
    expect(row.content).toMatchObject({ storyMention: { url: "https://lookaside.fbsbx.com/story/1" }, igContext: { kind: "story_mention", url: "https://lookaside.fbsbx.com/story/1" } });
  });

  it("a link that is not https is not kept", () => {
    const [row] = ig({ attachments: [{ type: "share", payload: { url: "javascript:alert(1)" } }] });
    expect(row.content.igContext).toEqual({ kind: "post_share" });
  });
});
