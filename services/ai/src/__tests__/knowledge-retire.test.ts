import { describe, it, expect } from "vitest";
import { retirable } from "../lib/knowledge-retire";

describe("★ which documents a website rescan may retire (2026-12-15)", () => {
  const page = (extra: Record<string, unknown> = {}, status = "ready") => ({ status, sourceType: "text", metadata: { origin: "onboarding", sourceType: "url", sourceUrl: "https://x.example/a", ...extra } });
  it("an older scan's page document, untouched by a person: yes", () => expect(retirable(page())).toBeNull());
  it("never a person's document, an edited one, a topic summary, a synced one, or one already retired", () => {
    expect(retirable({ status: "ready", metadata: null })).toBe("not_generated");
    expect(retirable({ status: "ready", metadata: { title: "mine" } })).toBe("not_generated");
    expect(retirable(page({ manualEdit: true }))).toBe("edited_by_a_person");
    expect(retirable(page({ sourceType: "onboarding_scan" }))).toBe("not_a_page");
    expect(retirable(page({ syncChangeKey: "k" }))).toBe("synced");
    expect(retirable(page({}, "archived"))).toBe("already_retired");
  });
});
