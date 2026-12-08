/** Support gap 5 (2026-12-08): every message leaves with deletedAt and reactions; a deleted one with no body or media. */
import { describe, it, expect } from "vitest";
import { presentMessageMedia, presentRelayedMessage } from "../lib/message-media";

describe("★ deletedAt and reactions on every message", () => {
  it("a plain message: deletedAt null, reactions []", () => {
    const m = presentMessageMedia({ id: "m1", conversationId: "c1", body: "hi", mediaUrl: null, metadata: null } as any) as any;
    expect(m.deletedAt).toBeNull();
    expect(m.reactions).toEqual([]);
    expect(m.body).toBe("hi");
  });
  it("★ a deleted message: no body, no media, no file name; the time it was deleted", () => {
    const m = presentMessageMedia({ id: "m1", conversationId: "c1", body: "secret", mediaUrl: "https://lookaside.fbsbx.com/x", fileName: "a.pdf", metadata: { deletedAt: "2026-12-08T14:00:00.000Z" } } as any) as any;
    expect(m).toMatchObject({ deletedAt: "2026-12-08T14:00:00.000Z", body: "", mediaUrl: null, fileName: null });
  });
  it("★ reactions from metadata", () => {
    const m = presentMessageMedia({ id: "m1", conversationId: "c1", body: "hi", metadata: { reactions: [{ emoji: "👍", direction: "INBOUND", at: "2026-12-08T14:00:00.000Z" }] } } as any) as any;
    expect(m.reactions).toEqual([{ emoji: "👍", direction: "INBOUND", at: "2026-12-08T14:00:00.000Z" }]);
  });
  it("a relayed message:new carries them too", () => {
    const data: any = { message: { id: "m1", conversationId: "c1", body: "hi", metadata: {} } };
    presentRelayedMessage(data);
    expect(data.message).toMatchObject({ deletedAt: null, reactions: [] });
  });
  it("★ a reply quoting a message deleted since: the quote has no text, media or file name, and says when", () => {
    const m = presentMessageMedia({ id: "m2", conversationId: "c1", body: "answer", metadata: {}, replyTo: { id: "m1", body: "secret", direction: "INBOUND", mediaUrl: "https://lookaside.fbsbx.com/x", fileName: "a.pdf", metadata: { deletedAt: "2026-12-08T14:00:00.000Z" } } } as any) as any;
    expect(m.replyTo).toEqual({ id: "m1", body: "", direction: "INBOUND", mediaUrl: null, fileName: null, deletedAt: "2026-12-08T14:00:00.000Z" });
    expect(m.body).toBe("answer");
  });
  it("a quote not deleted: as before, deletedAt null, no metadata out", () => {
    const m = presentMessageMedia({ id: "m2", conversationId: "c1", body: "answer", replyTo: { id: "m1", body: "hi", direction: "INBOUND", metadata: { source: "x" } } } as any) as any;
    expect(m.replyTo).toEqual({ id: "m1", body: "hi", direction: "INBOUND", deletedAt: null });
  });
});
