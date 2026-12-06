/** The HUMAN_AGENT tag on the wire (2026-12-01, Meta App Review): Messenger and Instagram send bodies. */
import { describe, it, expect, vi, beforeEach } from "vitest";
const posts = vi.hoisted(() => [] as any[]);
vi.mock("axios", () => ({ default: { post: vi.fn(async (url: string, body: any) => { posts.push({ url, body }); return { data: { message_id: "mid.1" } }; }), get: vi.fn() } }));
import { messengerOutboundAdapter as MessengerAdapter } from "../channels/messenger.adapter";
import { instagramOutboundAdapter as InstagramAdapter } from "../channels/instagram.adapter";

const creds = { accessToken: "tok" } as any;
beforeEach(() => { posts.length = 0; });

describe("★ the Human Agent tag on Messenger and Instagram sends", () => {
  it("Messenger text: MESSAGE_TAG + HUMAN_AGENT when tagged, RESPONSE otherwise", async () => {
    await (MessengerAdapter as any).sendTextMessage(creds, "page", "psid", "hi", undefined, undefined, { tag: "HUMAN_AGENT" });
    await (MessengerAdapter as any).sendTextMessage(creds, "page", "psid", "hi");
    expect(posts[0].body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT", message: { text: "hi" } });
    expect(posts[1].body.messaging_type).toBe("RESPONSE");
    expect(posts[1].body.tag).toBeUndefined();
  });
  it("Instagram text and media: tagged when asked, untouched otherwise", async () => {
    await (InstagramAdapter as any).sendTextMessage(creds, "ig", "igsid", "hi", undefined, undefined, { tag: "HUMAN_AGENT" });
    await (InstagramAdapter as any).sendMediaMessage(creds, "ig", "igsid", "https://x/y.png", "image", undefined, undefined, { tag: "HUMAN_AGENT" });
    await (InstagramAdapter as any).sendTextMessage(creds, "ig", "igsid", "hi");
    expect(posts[0].body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT" });
    expect(posts[1].body).toMatchObject({ messaging_type: "MESSAGE_TAG", tag: "HUMAN_AGENT", message: { attachment: { type: "image" } } });
    expect(posts[2].body.messaging_type).toBeUndefined();
    expect(posts[2].body.tag).toBeUndefined();
  });
});
