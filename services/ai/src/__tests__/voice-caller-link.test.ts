/** The post-call worker puts the caller on a card through the conversation service (2026-12-14); never fails the call. */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", async (importOriginal) => ({ ...(await importOriginal<any>()), getInternalServiceKey: () => "k-test" }));
import { linkCallerContact } from "../workers/voice-postcall/advance-worker";

describe("★ linkCallerContact", () => {
  it("posts the conversation to the conversation service with the internal key and the tenant; returns the contact", async () => {
    const calls: any[] = [];
    const f = vi.fn(async (url: string, init: any) => { calls.push([url, init]); return new Response(JSON.stringify({ data: { contactId: "k1", created: true, linkedSessions: 1 } }), { status: 200 }); });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await linkCallerContact("t1", "c1", f as any)).toEqual({ contactId: "k1", created: true });
    expect(calls[0][0]).toMatch(/\/internal\/voice\/caller-contact$/);
    expect(calls[0][1].headers).toMatchObject({ "X-Internal-Key": "k-test", "x-tenant-id": "t1" });
    expect(JSON.parse(calls[0][1].body)).toEqual({ conversationId: "c1" });
  });
  it("an HTTP error, no contact, or a throw: null, never a throw", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await linkCallerContact("t1", "c1", (async () => new Response("x", { status: 500 })) as any)).toBeNull();
    expect(await linkCallerContact("t1", "c1", (async () => new Response(JSON.stringify({ data: null }), { status: 200 })) as any)).toBeNull();
    expect(await linkCallerContact("t1", "c1", (async () => { throw new Error("down"); }) as any)).toBeNull();
  });
});
