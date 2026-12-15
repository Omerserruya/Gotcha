/** The integration bell (2026-12-15): one wording per kind, linked to the same fix as the Home card. */
import { describe, it, expect } from "vitest";
import { renderTemplate } from "../services/templates";

const ev = (data: Record<string, unknown>) => ({ id: "e", type: "integration.alert", tenantId: "T", data, metadata: {} }) as any;
describe("integration.alert template", () => {
  it("a title per kind, in both languages, naming the system", () => {
    expect(renderTemplate(ev({ slug: "airtable", displayName: "Airtable", kind: "quota" }), "en").title).toBe("Airtable: usage limit reached");
    expect(renderTemplate(ev({ slug: "airtable", displayName: "Airtable", kind: "auth" }), "he").title).toBe("Airtable: צריך לחבר מחדש");
    expect(renderTemplate(ev({ slug: "airtable", displayName: "Airtable", kind: "failing" }), "en").title).toBe("Airtable: calls are failing");
  });
  it("links to the system's fix page; the systems page only for an unknown slug", () => {
    expect(renderTemplate(ev({ slug: "airtable", kind: "quota" }), "en").link).toBe("/studio/capabilities?system=airtable");
    expect(renderTemplate(ev({ kind: "auth" }), "en").link).toBe("/settings/systems");
    expect(renderTemplate(ev({ slug: "bad slug/../x", kind: "auth" }), "en").link).toBe("/settings/systems");
  });
});
