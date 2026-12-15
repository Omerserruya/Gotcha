/**
 * Onboarding extraction keeps only what the pages say (2026-10-23).
 *
 * The model is mocked: these pin what we KEEP from whatever it returns -
 * terms as numbers or null, sources only from pages we gave it, no invented
 * defaults, no wide dashes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ reply: "{}" as string | ((p: any) => string | Error), calls: [] as any[] }));
vi.mock("../services/ai.service", () => ({
  getDefaultModel: () => "test-model",
  getOnboardingScanModel: () => "scan-model",
  generateResponse: async (p: any) => {
    H.calls.push(p);
    const r = typeof H.reply === "function" ? H.reply(p) : H.reply;
    if (r instanceof Error) throw r;
    return { content: r };
  },
}));

import {
  extractOnboarding, normalisePolicies, normaliseFaq, normaliseProfile, normaliseBrand, normaliseGuides, withoutControlChars,
  splitText, pageParts, batchesOf, mergePolicies, mergeFaq, mergeProfiles, mergeBrands, mergeGuides,
  PART_CHARS, BATCH_CHARS, MAX_BATCHES,
} from "../services/onboarding-extract.service";

const PAGES = [{ url: "https://shop.example/policies/refund-policy", text: "Returns within 30 days." }];

beforeEach(() => { H.reply = "{}"; H.calls = []; });

describe("policies", () => {
  it("terms are numbers or null, never a typical value; unknown kinds become 'other'", () => {
    const out = normalisePolicies({
      policies: [
        { kind: "returns", summary: "30 days, unworn.", terms: { windowDays: 30, exchange: { allowed: true, how: "Via the form" } }, sourceUrl: PAGES[0]!.url },
        { kind: "magic", summary: "Something", terms: { windowDays: "14" } },
        { kind: "shipping", summary: "", terms: {} },
      ],
    }, PAGES);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ kind: "returns", terms: { windowDays: 30, exchange: { allowed: true, how: "Via the form" }, shipping: null, refund: null, warranty: null }, sourceUrl: PAGES[0]!.url });
    // "14" as a string is not a stated number of days.
    expect(out[1]).toMatchObject({ kind: "other", terms: { windowDays: null } });
  });

  it("a source the model made up is dropped", () => {
    const out = normalisePolicies({ policies: [{ kind: "returns", summary: "x", terms: {}, sourceUrl: "https://elsewhere.example/p" }] }, PAGES);
    expect(out[0]!.sourceUrl).toBeNull();
  });
});

describe("faq", () => {
  it("drops empty and repeated questions and caps at 40", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ q: `Q${i}`, a: "A", sourceUrl: PAGES[0]!.url }));
    const out = normaliseFaq({ faq: [{ q: "Same?", a: "1" }, { q: "same?", a: "2" }, { q: "", a: "x" }, ...many] }, PAGES);
    expect(out[0]).toEqual({ q: "Same?", a: "1", sourceUrl: null });
    expect(out.filter((f) => f.q.toLowerCase() === "same?")).toHaveLength(1);
    expect(out).toHaveLength(40);
  });
});

describe("control characters (a NUL failed a dev scan: Postgres refuses it)", () => {
  const NUL = String.fromCharCode(0);
  it("never reach an answer, a summary or a list; tab and newline stay", () => {
    expect(normaliseFaq({ faq: [{ q: `Ship${NUL}?`, a: `Yes${NUL}\tin 3\ndays` }] }, PAGES)[0]).toMatchObject({ q: "Ship?", a: "Yes\tin 3\ndays" });
    expect(normalisePolicies({ policies: [{ kind: "returns", summary: `30${NUL} days`, terms: {} }] }, PAGES)[0].summary).toBe("30 days");
    expect(normaliseProfile({ profile: {}, contact: { emails: [`a@b.c${NUL}`, NUL] } }).contact.emails).toEqual(["a@b.c"]);
    expect(withoutControlChars(`a${String.fromCharCode(7)}b${String.fromCharCode(127)}c`)).toBe("abc");
  });
});

describe("profile and brand", () => {
  it("a currency must look like one", () => {
    expect(normaliseProfile({ currency: "ILS" }).currency).toBe("ILS");
    expect(normaliseProfile({ currency: "shekels" }).currency).toBeNull();
  });
  it("brand lists are clamped and every field is present", () => {
    const b = normaliseBrand({ brand: { voice: "warm", vocabulary: Array.from({ length: 30 }, (_, i) => `w${i}`) }, employeeName: "Maya" });
    expect(b.brand.vocabulary).toHaveLength(12);
    expect(b.brand.tone).toBeNull();
    expect(b.employeeName).toBe("Maya");
  });
});

describe("the call", () => {
  it("one JSON-mode call per kind, metered by its own type; wide dashes never come back", async () => {
    const EM = String.fromCharCode(0x2014);
    const EN = String.fromCharCode(0x2013);
    H.reply = JSON.stringify({ faq: [{ q: `Hours${EM}when?`, a: `Sun${EN}Thu`, sourceUrl: PAGES[0]!.url }] });
    const r: any = await extractOnboarding({ tenantId: "T", kind: "faq", locale: "he", pages: PAGES });
    expect(H.calls[0]).toMatchObject({ tenantId: "T", responseFormat: { type: "json_object" }, metadata: { type: "onboarding_extract_faq" } });
    expect(H.calls[0].messages[0].content).toContain("Hebrew");
    expect(JSON.stringify(r)).not.toContain(EM);
    expect(JSON.stringify(r)).not.toContain(EN);
    expect(r.faq[0].sourceUrl).toBe(PAGES[0]!.url);
  });

  it("no pages, no call; unparseable output is null, not a guess", async () => {
    expect(await extractOnboarding({ tenantId: "T", kind: "policies", pages: [] })).toBeNull();
    expect(H.calls).toHaveLength(0);
    H.reply = "not json";
    expect(await extractOnboarding({ tenantId: "T", kind: "policies", pages: PAGES })).toBeNull();
  });
});

// ── 2026-12-15: the scan's tier reads every relevant page, in batches, never cut off ──

/** The pages one call read, from the prompt it was sent. */
const urlsIn = (call: any): string[] => [...String(call.messages[1].content).matchAll(/# PAGE: (\S+)/g)].map((m) => m[1]!);
const para = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} paragraph ${i} ${"x".repeat(180)}`).join("\n\n");

describe("the scan's tier", () => {
  it("every extraction call runs on ONBOARDING_SCAN_MODEL's model", async () => {
    H.reply = JSON.stringify({ policies: [] });
    await extractOnboarding({ tenantId: "T", kind: "policies", pages: PAGES });
    expect(H.calls[0].model).toBe("scan-model");
  });
});

describe("a long page is cut into parts, never cut off", () => {
  it("parts end at a paragraph break, stay under the cap, and together hold every word", () => {
    const text = para("p", 300); // ~56k characters
    const parts = splitText(text);
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(PART_CHARS);
    for (const part of parts.slice(0, -1)) expect(part.endsWith("x")).toBe(true);
    expect(parts.join("\n\n")).toBe(text);
  });
  it("a text with no breaks at all is still cut, and nothing is lost", () => {
    const text = "y".repeat(PART_CHARS * 2 + 5);
    const parts = splitText(text);
    expect(parts.map((p) => p.length)).toEqual([PART_CHARS, PART_CHARS, 5]);
  });
  it("each part knows its page and its place", () => {
    const parts = pageParts([{ url: "https://s.example/size", title: "Sizes", text: para("s", 300) }]);
    expect(parts.every((p) => p.url === "https://s.example/size" && p.of === parts.length)).toBe(true);
    expect(parts.map((p) => p.part)).toEqual(parts.map((_, i) => i + 1));
  });
  it("parts are packed into calls under the batch cap, in page order", () => {
    const parts = pageParts(Array.from({ length: 10 }, (_, i) => ({ url: `https://s.example/p${i}`, text: "z".repeat(15_000) })));
    const batches = batchesOf(parts);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) expect(b.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(BATCH_CHARS);
    expect(batches.flat().map((p) => p.url)).toEqual(parts.map((p) => p.url));
  });
});

describe("a kind over one call: batches, then one merged result", () => {
  const POLICY_PAGES = Array.from({ length: 8 }, (_, i) => ({ url: `https://s.example/policies/p${i}`, text: `${para(`policy${i}`, 120)}\nEND-OF-${i}` }));

  it("every page's every word reaches a call; the calls are counted on the usage rows", async () => {
    H.reply = JSON.stringify({ policies: [] });
    const r: any = await extractOnboarding({ tenantId: "T", kind: "policies", pages: POLICY_PAGES });
    expect(H.calls.length).toBeGreaterThan(1);
    const sent = H.calls.map((c) => c.messages[1].content).join("\n");
    for (let i = 0; i < 8; i++) expect(sent).toContain(`END-OF-${i}`);
    expect(H.calls.every((c) => c.metadata.type === "onboarding_extract_policies" && c.metadata.batches === H.calls.length)).toBe(true);
    expect(r.batches).toEqual({ total: H.calls.length, failed: 0 });
  });

  it("a source is kept only when THAT call read the page", async () => {
    H.reply = (call: any) => {
      const own = urlsIn(call)[0]!;
      const other = POLICY_PAGES.map((p) => p.url).find((u) => !urlsIn(call).includes(u))!;
      return JSON.stringify({ faq: [{ q: `From ${own}?`, a: "yes", sourceUrl: own }, { q: `Borrowed ${own}?`, a: "no", sourceUrl: other }] });
    };
    const r: any = await extractOnboarding({ tenantId: "T", kind: "faq", pages: POLICY_PAGES });
    expect(r.faq.filter((f: any) => f.q.startsWith("From")).every((f: any) => f.sourceUrl)).toBe(true);
    expect(r.faq.filter((f: any) => f.q.startsWith("Borrowed")).every((f: any) => f.sourceUrl === null)).toBe(true);
  });

  it("one call failing keeps the others' results and says so; all failing is nothing", async () => {
    let n = 0;
    H.reply = (call: any) => (n++ === 0 ? new Error("provider 500") : JSON.stringify({ faq: [{ q: `Q${n}?`, a: "A", sourceUrl: urlsIn(call)[0] }] }));
    const r: any = await extractOnboarding({ tenantId: "T", kind: "faq", pages: POLICY_PAGES });
    expect(r.batches.failed).toBe(1);
    expect(r.faq.length).toBe(r.batches.total - 1);
    H.reply = () => new Error("down");
    expect(await extractOnboarding({ tenantId: "T", kind: "faq", pages: POLICY_PAGES })).toBeNull();
  });

  it("the calls are bounded per kind, and the bound is logged", async () => {
    H.reply = JSON.stringify({ faq: [] });
    const huge = Array.from({ length: 60 }, (_, i) => ({ url: `https://s.example/h${i}`, text: "w ".repeat(25_000) }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await extractOnboarding({ tenantId: "T", kind: "faq", pages: huge });
    expect(H.calls).toHaveLength(MAX_BATCHES);
    expect(warn.mock.calls.some((c) => String(c[0]).includes(`reading the first ${MAX_BATCHES}`))).toBe(true);
    warn.mockRestore();
  });
});

describe("merging", () => {
  const terms = (t: any = {}) => ({ windowDays: null, exchange: null, shipping: null, refund: null, warranty: null, ...t });
  it("policies: one per kind, terms filled from a later batch, distinct summaries kept", () => {
    const out = mergePolicies([
      [{ kind: "returns", summary: "14 days.", terms: terms({ windowDays: 14 }), sourceUrl: null }],
      [{ kind: "returns", summary: "Refund to card.", terms: terms({ refund: { method: "card", days: null } }), sourceUrl: "https://s/r" },
       { kind: "shipping", summary: "3 days.", terms: terms(), sourceUrl: null }],
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ kind: "returns", summary: "14 days.\nRefund to card.", sourceUrl: "https://s/r", terms: { windowDays: 14, refund: { method: "card" } } });
  });
  it("a value one batch states is never overwritten by another's", () => {
    const out = mergePolicies([[{ kind: "returns", summary: "a", terms: terms({ windowDays: 14 }), sourceUrl: null }], [{ kind: "returns", summary: "a", terms: terms({ windowDays: 30 }), sourceUrl: null }]]);
    expect(out[0]!.terms.windowDays).toBe(14);
    expect(out[0]!.summary).toBe("a");
  });
  it("faq: one per question across batches, capped", () => {
    expect(mergeFaq([[{ q: "Ship?", a: "1", sourceUrl: null }], [{ q: "ship?", a: "2", sourceUrl: null }, { q: "Pay?", a: "3", sourceUrl: null }]]).map((f) => f.a)).toEqual(["1", "3"]);
    expect(mergeFaq([Array.from({ length: 10 }, (_, i) => ({ q: `Q${i}`, a: "A", sourceUrl: null }))], 4)).toHaveLength(4);
  });
  it("profile and brand: first stated value wins, lists join without repeats", () => {
    const p = mergeProfiles([normaliseProfile({ profile: { name: "Shop" }, contact: { emails: ["a@s.co"] } }), normaliseProfile({ profile: { name: "Other", industry: "Fashion" }, contact: { emails: ["A@s.co", "b@s.co"], hours: "9-5" }, currency: "ILS" })]);
    expect(p.profile).toMatchObject({ name: "Shop", industry: "Fashion" });
    expect(p.contact).toMatchObject({ emails: ["a@s.co", "b@s.co"], hours: "9-5" });
    expect(p.currency).toBe("ILS");
    const b = mergeBrands([normaliseBrand({ brand: { voice: "warm", vocabulary: ["x"] } }), normaliseBrand({ brand: { voice: "cold", tone: "calm", vocabulary: ["y", "x"] }, employeeName: "Noa" })]);
    expect(b.brand).toMatchObject({ voice: "warm", tone: "calm", vocabulary: ["x", "y"] });
    expect(b.employeeName).toBe("Noa");
  });
});

describe("guides (the pages the scan used to store whole)", () => {
  const SIZE = { url: "https://s.example/size-guide", text: "OS: 36-40. OS+: 42-46." };
  it("a guide is a page's facts: none from a page not read, none without facts", () => {
    const out = normaliseGuides({ guides: [
      { title: "Sizes", facts: ["OS fits 36-40", "OS+ fits 42-46"], sourceUrl: SIZE.url },
      { title: "Made up", facts: ["x"], sourceUrl: "https://s.example/nowhere" },
      { title: "Empty", facts: [], sourceUrl: SIZE.url },
    ] }, [SIZE]);
    expect(out).toEqual([{ title: "Sizes", facts: ["OS fits 36-40", "OS+ fits 42-46"], sourceUrl: SIZE.url }]);
  });
  it("the parts of one page come back as one guide", () => {
    const out = mergeGuides([[{ title: "Sizes", facts: ["a", "b"], sourceUrl: SIZE.url }], [{ title: null, facts: ["b", "c"], sourceUrl: SIZE.url }]]);
    expect(out).toEqual([{ title: "Sizes", facts: ["a", "b", "c"], sourceUrl: SIZE.url }]);
  });
  it("the call: its own usage type and the guides prompt", async () => {
    H.reply = JSON.stringify({ guides: [{ title: "Sizes", facts: ["OS fits 36-40"], sourceUrl: SIZE.url }] });
    const r: any = await extractOnboarding({ tenantId: "T", kind: "guides", locale: "he", pages: [SIZE] });
    expect(H.calls[0].metadata).toEqual({ type: "onboarding_extract_guides" });
    expect(H.calls[0].messages[0].content).toContain("table row is one line");
    expect(r).toMatchObject({ kind: "guides", guides: [{ facts: ["OS fits 36-40"] }], batches: { total: 1, failed: 0 } });
  });
});
