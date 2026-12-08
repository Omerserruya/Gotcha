/** The identity-link log lines never print the customer's phone or email whole (2026-12-08). */
import { describe, it, expect, vi } from "vitest";
vi.mock("@chatcenter/shared", () => ({ prisma: {}, getInternalServiceKey: () => "k", resolveContactByChannelId: vi.fn(), autoLinkByIdentifier: vi.fn() }));
import { maskIdentifier } from "../services/identity-link.service";

describe("★ maskIdentifier", () => {
  it("a phone: the last 3 digits; an email: first letter and domain", () => {
    expect(maskIdentifier({ type: "phone", value: "+972 50-123-4567" })).toBe("***567");
    expect(maskIdentifier({ type: "email", value: "dana.levi@example.com" })).toBe("d***@example.com");
    expect(maskIdentifier({ type: "email", value: "nonsense" })).toBe("***");
    expect(maskIdentifier({ type: "phone", value: "12" })).toBe("***");
  });
});
