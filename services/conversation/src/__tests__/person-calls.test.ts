/**
 * A person's calls reach their customer card (2026-12-14): no call has a contact of its own, so the person's phones
 * find the VOICE conversations ("+9725..." on the call, "9725..." on WhatsApp, "05..." in a phone column).
 */
import { describe, it, expect } from "vitest";
import { callNumberForms, personCallClauses } from "../lib/person-calls";

describe("callNumberForms", () => {
  it("gives E.164 with and without + for every way a number is stored", () => {
    const both = ["+972501234567", "972501234567"];
    expect(callNumberForms("+972501234567")).toEqual(both);
    expect(callNumberForms("972501234567")).toEqual(both);
    expect(callNumberForms("050-123-4567")).toEqual(both);
    expect(callNumberForms("+1 555 555 0123").length).toBe(2);
  });
  it("is empty for what is not a phone", () => {
    expect(callNumberForms("")).toEqual([]);
    expect(callNumberForms(null)).toEqual([]);
    expect(callNumberForms("17841234567890123")).toEqual([]);
    expect(callNumberForms("igsid_abc")).toEqual([]);
  });
});

describe("personCallClauses", () => {
  it("one VOICE clause from a WhatsApp id and a phone column, deduped", () => {
    const c = personCallClauses([
      { channel: "WHATSAPP", externalId: "972501234567", phone: null },
      { channel: "WEBCHAT", externalId: "sess_x", phone: "0501234567" },
    ]);
    expect(c).toEqual([{ channel: "VOICE", customerExternalId: { in: ["+972501234567", "972501234567"] } }]);
  });
  it("never reads a non-phone channel's id as a phone", () => {
    expect(personCallClauses([{ channel: "INSTAGRAM", externalId: "17841400000000", phone: null }])).toEqual([]);
    expect(personCallClauses([{ channel: "WEBCHAT", externalId: "0501234567", phone: null }])).toEqual([]);
  });
  it("nothing when the person has no phone", () => {
    expect(personCallClauses([{ channel: "EMAIL", externalId: "x@example.com" }])).toEqual([]);
    expect(personCallClauses([])).toEqual([]);
  });
});
