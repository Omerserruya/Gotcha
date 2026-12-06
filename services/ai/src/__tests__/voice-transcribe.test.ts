/**
 * Voice notes as text (2026-11-30, item 3): Deepgram nova-3 behind VOICE_TRANSCRIBE_VENDOR, the transcript stored on
 * the message, an empty one is no text, a stored one is never sent again.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";

const updates: any[] = [];
vi.mock("@chatcenter/shared", async (orig) => ({ ...((await orig()) as any), prisma: { message: { updateMany: vi.fn(async (a: any) => { updates.push(a); return { count: 1 }; }) } }, trackAIUsage: vi.fn(async () => undefined) }));
import { transcribeTurnAudio, isAudioRow, transcriptLine, voiceVendor } from "../services/voice-transcribe.service";
import { historyChatMessages } from "../services/conversation-history.service";

beforeAll(() => { process.env.CHANNEL_ENCRYPTION_KEY = process.env.CHANNEL_ENCRYPTION_KEY || "test-key-for-media-signatures-0123456789"; });
const ogg = Buffer.from("OggS fake audio");
const media = () => ({ ok: true, status: 200, headers: new Headers({ "content-type": "audio/ogg" }), arrayBuffer: async () => ogg.buffer.slice(ogg.byteOffset, ogg.byteOffset + ogg.length) }) as any;
const dg = (text: string) => ({ ok: true, status: 200, json: async () => ({ metadata: { duration: 7.5 }, results: { channels: [{ alternatives: [{ transcript: text }] }] } }) }) as any;
const ROW = { id: "v1", messageType: "audio", mediaUrl: "/api/uploads/0f8fad5b-d9cb-469f-a165-70867728950e.ogg", metadata: { media: { mimeType: "audio/ogg" } } };

describe("★ voice notes as text", () => {
  it("off by default; a vendor of the switch", () => {
    expect(voiceVendor({} as any)).toBe("off");
    expect(voiceVendor({ VOICE_TRANSCRIBE_VENDOR: "Deepgram" } as any)).toBe("deepgram");
    expect(isAudioRow({ id: "a", messageType: "voice" })).toBe(true);
    expect(isAudioRow({ id: "a", messageType: "image" })).toBe(false);
  });
  it("reads the note, asks Deepgram nova-3 in Hebrew, stores the transcript on the message", async () => {
    updates.length = 0;
    const f = vi.fn(async (url: string) => (/deepgram/.test(url) ? dg("שלום, איפה ההזמנה שלי?") : media()));
    const r = await transcribeTurnAudio("t1", [ROW], { fetch: f as any, vendor: "deepgram", key: "k", conversationUrl: "http://conv:4002" });
    expect(r.texts.get("v1")).toBe("שלום, איפה ההזמנה שלי?");
    const call = (f.mock.calls as any[]).find((c) => /deepgram/.test(c[0]));
    expect(call[0]).toMatch(/model=nova-3&language=he/);
    expect(call[1].headers.Authorization).toBe("Token k");
    expect(updates[0].where).toEqual({ id: "v1", tenantId: "t1" });
    expect(updates[0].data.metadata.transcript).toMatchObject({ text: "שלום, איפה ההזמנה שלי?", vendor: "deepgram", model: "nova-3", seconds: 7.5 });
    expect(updates[0].data.metadata.media).toEqual({ mimeType: "audio/ogg" });
  });
  it("a stored transcript is used as it is: no fetch, no vendor call", async () => {
    const f = vi.fn();
    const r = await transcribeTurnAudio("t1", [{ ...ROW, metadata: { transcript: { text: "כבר תומלל" } } }], { fetch: f as any, vendor: "deepgram", key: "k" });
    expect(r.texts.get("v1")).toBe("כבר תומלל");
    expect(f).not.toHaveBeenCalled();
  });
  it("an empty transcript is no text; off, no key and a failed read say why; a replay writes nothing", async () => {
    updates.length = 0;
    const f = vi.fn(async (url: string) => (/deepgram/.test(url) ? dg("") : media()));
    expect((await transcribeTurnAudio("t1", [ROW], { fetch: f as any, vendor: "deepgram", key: "k", persist: false })).texts.get("v1")).toBe("");
    expect(updates).toHaveLength(0);
    expect((await transcribeTurnAudio("t1", [ROW], { vendor: "off" })).failed).toEqual([{ id: "v1", reason: "off" }]);
    expect((await transcribeTurnAudio("t1", [ROW], { vendor: "deepgram", key: "" })).failed[0].reason).toBe("no_key");
    const down = vi.fn(async () => ({ ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) }));
    expect((await transcribeTurnAudio("t1", [ROW], { fetch: down as any, vendor: "deepgram", key: "k" })).failed[0]).toEqual({ id: "v1", reason: "status", detail: "404" });
  });
  it("the history reads a transcribed note as its text, marked as a transcript", () => {
    const [m] = historyChatMessages([{ direction: "INBOUND", body: "[Voice message]", messageType: "audio", metadata: { transcript: { text: "איפה ההזמנה?" } } } as any]);
    expect(m.content).toBe(transcriptLine("איפה ההזמנה?"));
    expect(historyChatMessages([{ direction: "INBOUND", body: "[Voice message]", messageType: "audio" } as any])[0].content).toMatch(/cannot see or hear/);
  });
});
