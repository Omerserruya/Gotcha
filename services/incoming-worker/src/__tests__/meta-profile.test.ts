/** ★ 2026-12-09: Messenger's PSID answers profile_pic (it has no "picture"); errors carry their Graph code, no id in logs. */
import { describe, it, expect, vi, beforeEach } from "vitest";
const H = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("axios", () => ({ default: { get: H.get } }));
vi.mock("@chatcenter/shared", () => ({ metaGraphBaseUrl: () => "https://graph.facebook.com/v21.0" }));
import { fetchMetaProfile } from "../services/meta-profile";

beforeEach(() => H.get.mockReset());

describe("★ fetchMetaProfile", () => {
  it("Messenger asks for profile_pic and returns it", async () => {
    H.get.mockResolvedValueOnce({ data: { first_name: "A", last_name: "B", profile_pic: "https://scontent.xx.fbcdn.net/p.jpg?oe=FFFFFFFF" } });
    const p = await fetchMetaProfile("123", "tok", "MESSENGER", "page1");
    expect(H.get.mock.calls[0][1].params.fields).toBe("first_name,last_name,name,profile_pic");
    expect(p).toMatchObject({ name: "A B", avatarUrl: "https://scontent.xx.fbcdn.net/p.jpg?oe=FFFFFFFF", errorCode: null });
  });
  it("Instagram unchanged", async () => {
    H.get.mockResolvedValueOnce({ data: { username: "shop", profile_pic: "https://x.cdninstagram.com/a.jpg" } });
    const p = await fetchMetaProfile("9", "tok", "INSTAGRAM");
    expect(H.get.mock.calls[0][1].params.fields).toBe("name,username,profile_pic");
    expect(p).toMatchObject({ name: "@shop", username: "shop", avatarUrl: "https://x.cdninstagram.com/a.jpg" });
  });
  it("a Graph error: its code, and the log line names no customer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    H.get.mockRejectedValueOnce({ response: { data: { error: { code: 613, message: "Calls limit" } } } });
    const p = await fetchMetaProfile("5551234567", "tok", "INSTAGRAM");
    expect(p.errorCode).toBe(613);
    expect(String(warn.mock.calls[0]?.join(" "))).not.toContain("5551234567");
    warn.mockRestore();
  });
});
