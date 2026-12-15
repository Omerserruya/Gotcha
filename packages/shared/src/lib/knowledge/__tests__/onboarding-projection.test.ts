import { describe, it, expect } from "vitest";
import {
  buildEntry,
  checksumOf,
  dedupeKeyFor,
  normalizeContent,
  normalizeUrl,
  reconcile,
  SCAN_VERSION,
  type ExistingDoc,
  type ProjectedEntry,
} from "../onboarding-projection";
import {
  projectDiscoveryTopics,
  projectPages,
  projectReadinessAnswers,
  projectExternalSources,
} from "../discovery-to-knowledge";

const CTX = { language: "en", now: "2026-07-29T00:00:00.000Z" };

// A tenant whose scan actually found things, used across the suite.
const DISCOVERY = {
  websiteDomain: "acme.example.com",
  business: {
    industry: "Retail",
    summary: "Acme sells ergonomic office chairs direct to consumers.",
    valueProp: "Chairs delivered in 48 hours with a 10-year warranty.",
    businessModel: "Direct to consumer e-commerce",
    products: [{ name: "Aeron X", description: "Mesh task chair" }, "Standing desk"],
    services: ["Assembly at home"],
    pricingModel: "Fixed retail pricing with seasonal sales",
    personas: ["Remote workers", "Small offices"],
  },
  brand: {
    voice: "Warm and direct",
    tone: "Friendly",
    forbiddenWords: ["cheap", "guys"],
    languages: ["en", "he"],
  },
  knowledge: {
    policies: {
      shipping: "Free delivery over 300 NIS, 2 business days.",
      returns: "30 days, unused, original packaging.",
      refunds: "Refunded to the original payment method within 14 days.",
    },
    faq: [{ question: "Do you ship to Eilat?", answer: "Yes, within 4 business days." }],
  },
  communication: {
    channels: [
      { type: "whatsapp", identifier: "+972500000000", purpose: "support" },
      { type: "email", identifier: "hello@acme.example.com" },
    ],
  },
};

const PROFILE = {
  organizationName: "Acme Chairs",
  industry: "Retail",
  businessDescription: "Ergonomic seating",
  country: "Israel",
};

describe("normalizeUrl - deterministic identity", () => {
  it("collapses casing, www, trailing slash, scheme and fragment", () => {
    const canonical = "acme.example.com/products";
    for (const variant of [
      "https://acme.example.com/products",
      "http://acme.example.com/products",
      "https://www.Acme.example.com/products/",
      "https://acme.example.com/products#reviews",
      "acme.example.com/products",
    ]) {
      expect(normalizeUrl(variant)).toBe(canonical);
    }
  });

  it("strips tracking parameters but keeps meaningful ones, sorted", () => {
    expect(normalizeUrl("https://a.com/p?utm_source=fb&id=12&gclid=x")).toBe("a.com/p?id=12");
    expect(normalizeUrl("https://a.com/p?b=2&a=1")).toBe(normalizeUrl("https://a.com/p?a=1&b=2"));
  });

  it("treats a different query value as a different page", () => {
    expect(normalizeUrl("https://a.com/p?id=12")).not.toBe(normalizeUrl("https://a.com/p?id=13"));
  });

  it("rejects unusable and non-http input", () => {
    expect(normalizeUrl("")).toBeNull();
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("file:///etc/passwd")).toBeNull();
  });
});

describe("checksum - stable across incidental re-crawl differences", () => {
  it("ignores whitespace, CRLF and trailing newlines", () => {
    expect(checksumOf("Hello   world\r\n\r\n\r\nBye  ")).toBe(checksumOf("Hello world\n\nBye"));
  });

  it("changes when the meaning changes", () => {
    expect(checksumOf("30 day returns")).not.toBe(checksumOf("14 day returns"));
  });

  it("normalizeContent collapses runs but preserves paragraph breaks", () => {
    expect(normalizeContent("a\n\n\n\nb")).toBe("a\n\nb");
  });
});

describe("dedupeKeyFor", () => {
  it("maps URL variants of one page to one key", () => {
    const a = dedupeKeyFor({ sourceType: "url", topic: "website_pages", sourceUrl: "https://WWW.a.com/x/" });
    const b = dedupeKeyFor({ sourceType: "url", topic: "website_pages", sourceUrl: "http://a.com/x?utm_source=z" });
    expect(a).toBe(b);
  });

  it("does not collapse two unusable URLs into one shared key", () => {
    const a = dedupeKeyFor({ sourceType: "url", topic: "website_pages", sourceUrl: "javascript:a" });
    const b = dedupeKeyFor({ sourceType: "url", topic: "website_pages", sourceUrl: "javascript:b" });
    expect(a).not.toBe(b);
  });

  it("keys topic entries on the topic and files on their id", () => {
    expect(dedupeKeyFor({ sourceType: "onboarding_scan", topic: "faq" })).toBe("onboarding_scan:faq");
    expect(dedupeKeyFor({ sourceType: "file", topic: "website_pages", externalId: "doc-9" })).toBe("file:doc-9");
  });
});

describe("projectDiscoveryTopics - topic-based, never one mega-document", () => {
  const entries = projectDiscoveryTopics(DISCOVERY, PROFILE, CTX);

  it("produces several distinct topics", () => {
    const topics = entries.map((e) => e.topic);
    expect(topics).toContain("business_overview");
    expect(topics).toContain("products_services");
    expect(topics).toContain("shipping_returns");
    expect(topics).toContain("brand_voice");
    expect(new Set(topics).size).toBe(topics.length);
    expect(entries.length).toBeGreaterThan(3);
  });

  it("writes retrievable prose, not a JSON dump", () => {
    const overview = entries.find((e) => e.topic === "business_overview")!;
    expect(overview.content).toContain("Acme Chairs");
    expect(overview.content).toContain("ergonomic office chairs");
    expect(overview.content).not.toContain('{"');
    expect(overview.content).not.toContain("valueProp");
  });

  it("carries full provenance metadata on every entry", () => {
    for (const e of entries) {
      expect(e.metadata.origin).toBe("onboarding");
      expect(e.metadata.createdDuringOnboarding).toBe(true);
      expect(e.metadata.scanVersion).toBe(SCAN_VERSION);
      expect(e.metadata.language).toBe("en");
      expect(e.metadata.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(e.metadata.lastRefreshedAt).toBe(CTX.now);
      expect(e.metadata.dedupeKey).toBeTruthy();
    }
  });

  it("never carries a tenant id into the document metadata", () => {
    expect(JSON.stringify(entries)).not.toMatch(/tenantId/i);
  });

  it("skips a domain the scan found nothing for, instead of writing 'undefined'", () => {
    const sparse = projectDiscoveryTopics(
      { websiteDomain: "x.com", business: { summary: "We do a thing that is quite long indeed." } },
      {},
      CTX,
    );
    const topics = sparse.map((e) => e.topic);
    expect(topics).not.toContain("shipping_returns");
    expect(topics).not.toContain("faq");
    expect(JSON.stringify(sparse)).not.toContain("undefined");
  });

  it("localizes titles for Hebrew tenants", () => {
    const he = projectDiscoveryTopics(DISCOVERY, PROFILE, { ...CTX, language: "he" });
    const overview = he.find((e) => e.topic === "business_overview")!;
    expect(overview.title).toBe("סקירת העסק");
    expect(overview.metadata.language).toBe("he");
  });

  // ── Regressions found by running the projection against the REAL dev
  //    tenants, which clean fixtures never exercised. ──

  it("treats the discovery's 'unknown' sentinels as absent, not as content", () => {
    // The synthesis step fills every field it is asked for, so a country it
    // could not determine comes back as the literal string "unknown". Rendering
    // it produced "Country: unknown" in the knowledge base, which the employee
    // would then say to a customer.
    const withSentinels = projectDiscoveryTopics(
      {
        websiteDomain: "x.com",
        business: {
          summary: "A real summary long enough to be worth keeping around.",
          pricingModel: "unknown",
          products: ["unknown", "Real product"],
        },
      },
      { organizationName: "Acme", country: "unknown", industry: "N/A" },
      CTX,
    );
    const blob = JSON.stringify(withSentinels);
    expect(blob).not.toMatch(/unknown/i);
    expect(blob).not.toMatch(/"N\/A"/i);
    // The one real product survives.
    const products = withSentinels.find((e) => e.topic === "products_services");
    expect(products?.content).toContain("Real product");
  });

  it("drops an entry that is only headings once sentinels are stripped", () => {
    // Both live tenants produced a pricing entry consisting solely of
    // "## Pricing model\nunknown" - a near-empty chunk competing with real
    // knowledge at retrieval time. It must not be emitted at all.
    const out = projectDiscoveryTopics(
      { websiteDomain: "x.com", business: { pricingModel: "unknown" }, knowledge: { policies: { terms: "n/a" } } },
      {},
      CTX,
    );
    expect(out.find((e) => e.topic === "pricing_policies")).toBeUndefined();
  });

  it("localizes section headings inside the body, not just the title", () => {
    const he = projectDiscoveryTopics(DISCOVERY, PROFILE, { ...CTX, language: "he" });
    const overview = he.find((e) => e.topic === "business_overview")!;
    expect(overview.content).toContain("## מי אנחנו");
    expect(overview.content).not.toContain("## Who we are");
    expect(overview.content).toContain("שם: Acme Chairs");
    const brand = he.find((e) => e.topic === "brand_voice")!;
    expect(brand.content).toContain("## קול");
    expect(brand.content).toContain("## מילים אסורות");
  });

  it("keeps English bodies English", () => {
    const overview = entries.find((e) => e.topic === "business_overview")!;
    expect(overview.content).toContain("## Who we are");
    expect(overview.content).toContain("Name: Acme Chairs");
  });

  it("gives two different tenants with equally empty data no shared junk entry", () => {
    // The live run produced an identical checksum across two unrelated tenants
    // because both pricing entries were the same "unknown" stub.
    const a = projectDiscoveryTopics({ websiteDomain: "a.com", business: { pricingModel: "unknown" } }, {}, CTX);
    const b = projectDiscoveryTopics({ websiteDomain: "b.com", business: { pricingModel: "unknown" } }, {}, CTX);
    expect(a.filter((e) => e.topic === "pricing_policies")).toHaveLength(0);
    expect(b.filter((e) => e.topic === "pricing_policies")).toHaveLength(0);
  });

  it("is deterministic - the same input yields the same checksums", () => {
    const again = projectDiscoveryTopics(DISCOVERY, PROFILE, CTX);
    expect(again.map((e) => e.metadata.checksum)).toEqual(entries.map((e) => e.metadata.checksum));
  });
});

describe("projectReadinessAnswers / pages / external sources", () => {
  it("gives every readiness answer its own document", () => {
    const out = projectReadinessAnswers(
      [
        { question: "What are your opening hours?", answer: "Sun-Thu 9:00-17:00" },
        { question: "Do you offer gift wrapping?", answer: "Yes, 15 NIS" },
      ],
      CTX,
    );
    expect(out).toHaveLength(2);
    expect(new Set(out.map((e) => e.metadata.dedupeKey)).size).toBe(2);
    expect(out[0].content).toContain("Sun-Thu 9:00-17:00");
    expect(out[0].sourceType).toBe("readiness_answer");
  });

  it("drops blank answers rather than storing an empty entry", () => {
    expect(projectReadinessAnswers([{ question: "Q", answer: "   " }], CTX)).toHaveLength(0);
  });

  it("keeps each crawled page as its own source", () => {
    const out = projectPages(
      [
        { url: "https://a.com/shipping", title: "Shipping", content: "x".repeat(80) },
        { url: "https://a.com/tiny", content: "short" },
      ],
      CTX,
    );
    expect(out).toHaveLength(1);
    expect(out[0].sourceUrl).toBe("https://a.com/shipping");
    expect(out[0].metadata.normalizedUrl).toBe("a.com/shipping");
  });

  it("keys uploaded files and Drive documents on their external id", () => {
    const out = projectExternalSources(
      [
        { externalId: "f1", title: "Returns.pdf", content: "Return policy text", sourceType: "file" },
        { externalId: "d1", title: "Runbook", content: "Ops runbook", sourceType: "drive" },
      ],
      CTX,
    );
    expect(out.map((e) => e.metadata.dedupeKey)).toEqual(["file:f1", "drive:d1"]);
  });
});

// ─── Reconciliation: the anti-duplication contract ──────────

function asExisting(entries: ProjectedEntry[], idPrefix = "doc"): ExistingDoc[] {
  return entries.map((e, i) => ({
    id: `${idPrefix}-${i}`,
    title: e.title,
    metadata: { ...e.metadata },
  }));
}

describe("reconcile - a re-scan updates, it does not duplicate", () => {
  const first = projectDiscoveryTopics(DISCOVERY, PROFILE, CTX);

  it("creates everything on a first scan", () => {
    const plan = reconcile(first, []);
    expect(plan.summary.added).toBe(first.length);
    expect(plan.summary.updated + plan.summary.removed).toBe(0);
  });

  it("reports an identical re-scan as entirely unchanged - zero writes", () => {
    const existing = asExisting(first);
    const plan = reconcile(projectDiscoveryTopics(DISCOVERY, PROFILE, CTX), existing);
    expect(plan.summary).toMatchObject({ added: 0, updated: 0, preserved: 0, removed: 0 });
    expect(plan.summary.unchanged).toBe(first.length);
  });

  it("stays stable over three consecutive scans - the count never grows", () => {
    let existing = asExisting(first);
    for (let i = 0; i < 3; i++) {
      const plan = reconcile(projectDiscoveryTopics(DISCOVERY, PROFILE, CTX), existing);
      expect(plan.summary.added).toBe(0);
      existing = asExisting(first);
    }
  });

  it("updates only the topic whose content actually changed", () => {
    const changed = {
      ...DISCOVERY,
      knowledge: { ...DISCOVERY.knowledge, policies: { ...DISCOVERY.knowledge.policies, returns: "14 days only." } },
    };
    const plan = reconcile(projectDiscoveryTopics(changed, PROFILE, CTX), asExisting(first));
    expect(plan.summary.added).toBe(0);
    expect(plan.summary.updated).toBe(1);
    const updated = plan.items.find((i) => i.action === "update")!;
    expect(updated.entry!.topic).toBe("shipping_returns");
    expect(updated.reason).toBe("content_changed");
  });

  it("never overwrites an entry a human edited", () => {
    const existing = asExisting(first).map((d) =>
      d.title.includes("Brand") || (d.metadata as any).topic === "brand_voice"
        ? { ...d, metadata: { ...(d.metadata as any), manualEdit: true, checksum: "stale" } }
        : d,
    );
    const plan = reconcile(first, existing);
    const preserved = plan.items.filter((i) => i.action === "preserved");
    expect(preserved).toHaveLength(1);
    expect(preserved[0].reason).toBe("manual_edit");
    expect(plan.items.some((i) => i.action === "update" && i.entry!.topic === "brand_voice")).toBe(false);
  });

  it("refreshes when the projection version moves even if content matched", () => {
    const stale = asExisting(first).map((d) => ({
      ...d,
      metadata: { ...(d.metadata as any), scanVersion: SCAN_VERSION - 1 },
    }));
    const plan = reconcile(first, stale);
    expect(plan.summary.updated).toBe(first.length);
    expect(plan.items.every((i) => i.reason === "scan_version")).toBe(true);
  });

  it("leaves manually added knowledge completely alone", () => {
    const manual: ExistingDoc[] = [
      { id: "manual-1", title: "Hand written note", metadata: null },
      { id: "manual-2", title: "Pasted policy", metadata: { some: "other" } },
    ];
    const plan = reconcile(first, [...asExisting(first), ...manual], { removeMissing: true });
    const touchedIds = plan.items.map((i) => i.existingId).filter(Boolean);
    expect(touchedIds).not.toContain("manual-1");
    expect(touchedIds).not.toContain("manual-2");
  });

  it("reports pages that vanished, but only within the requested scope", () => {
    const pages = projectPages(
      [
        { url: "https://a.com/one", content: "x".repeat(80) },
        { url: "https://a.com/two", content: "y".repeat(80) },
      ],
      CTX,
    );
    const existing = [...asExisting(first, "topic"), ...asExisting(pages, "page")];
    // Second crawl finds only /one, and produced no topic summaries at all.
    const plan = reconcile(pages.slice(0, 1), existing, {
      removeMissing: true,
      removeScope: ["url"],
    });
    expect(plan.summary.removed).toBe(1);
    const removed = plan.items.find((i) => i.action === "remove")!;
    expect(removed.existingId).toBe("page-1");
    expect(removed.reason).toBe("no_longer_found");
    // The topic summaries are out of scope, so a failed synthesis step cannot
    // wipe last week's good summaries.
    expect(plan.items.filter((i) => i.action === "remove")).toHaveLength(1);
  });

  it("does not remove anything unless asked to", () => {
    const plan = reconcile([], asExisting(first));
    expect(plan.summary.removed).toBe(0);
  });

  it("collapses historical duplicates under one key onto a single survivor", () => {
    const dup = asExisting(first);
    const plan = reconcile(first, [...dup, { ...dup[0], id: "dupe-of-0" }], {});
    const removals = plan.items.filter((i) => i.action === "remove");
    expect(removals).toHaveLength(1);
    expect(removals[0].existingId).toBe("dupe-of-0");
    expect(removals[0].reason).toBe("duplicate");
  });
});

describe("reconcile - a person's edit survives the page going away and duplicate cleanup (K11, 2026-10-12)", () => {
  const first = projectDiscoveryTopics(DISCOVERY, PROFILE, CTX);
  const pages = projectPages(
    [
      { url: "https://a.com/one", content: "x".repeat(80) },
      { url: "https://a.com/two", content: "y".repeat(80) },
    ],
    CTX,
  );
  const edited = (d: ExistingDoc): ExistingDoc => ({ ...d, metadata: { ...(d.metadata as any), manualEdit: true } });

  it("★ an edited page no longer on the site is preserved, not removed", () => {
    const existing = asExisting(pages, "page").map((d) => (d.id === "page-1" ? edited(d) : d));
    const plan = reconcile(pages.slice(0, 1), existing, { removeMissing: true, removeScope: ["url"] });
    expect(plan.items.filter((i) => i.action === "remove")).toHaveLength(0);
    expect(plan.items.find((i) => i.existingId === "page-1")).toMatchObject({ action: "preserved", reason: "manual_edit" });
    expect(plan.summary).toMatchObject({ removed: 0, preserved: 1 });
  });

  it("an unedited page no longer on the site is still removed", () => {
    const existing = asExisting(pages, "page").map((d) => (d.id === "page-0" ? edited(d) : d));
    const plan = reconcile([], existing, { removeMissing: true, removeScope: ["url"] });
    expect(plan.items.filter((i) => i.action === "remove").map((i) => i.existingId)).toEqual(["page-1"]);
  });

  it("★ of two copies under one key, the edited one is kept and the other removed", () => {
    const dup = asExisting(first);
    const plan = reconcile(first, [dup[0], edited({ ...dup[0], id: "edited-copy" }), ...dup.slice(1)], {});
    const removals = plan.items.filter((i) => i.action === "remove");
    expect(removals.map((i) => i.existingId)).toEqual([dup[0].id]);
    // The kept copy is the edited one, so the scan preserves it.
    expect(plan.items.find((i) => i.existingId === "edited-copy")).toMatchObject({ action: "preserved", reason: "manual_edit" });
  });

  it("two edited copies: neither is removed", () => {
    const dup = asExisting(first);
    const plan = reconcile(first, [edited(dup[0]), edited({ ...dup[0], id: "edited-copy" }), ...dup.slice(1)], {});
    expect(plan.items.filter((i) => i.action === "remove")).toHaveLength(0);
    expect(plan.items.filter((i) => i.action === "preserved").map((i) => i.existingId).sort()).toEqual([dup[0].id, "edited-copy"].sort());
  });
});

describe("buildEntry", () => {
  it("round-trips content normalization into the checksum", () => {
    const a = buildEntry({ topic: "faq", title: "T", content: "a   b", sourceType: "onboarding_scan", language: "en", now: CTX.now });
    const b = buildEntry({ topic: "faq", title: "T", content: "a b", sourceType: "onboarding_scan", language: "en", now: CTX.now });
    expect(a.metadata.checksum).toBe(b.metadata.checksum);
    expect(a.content).toBe("a b");
  });
});

describe("★ a topic left out for having no facts retires its old document (2026-10-14)", () => {
  const doc = (id: string, topic: string, extra: any = {}) => ({
    id, title: topic, metadata: { origin: "onboarding", dedupeKey: `onboarding_scan:${topic}`, sourceType: "onboarding_scan", topic, checksum: "x", scanVersion: SCAN_VERSION, ...extra },
  });
  it("removed when listed in retireTopics; kept when only missing; an edited one is preserved", () => {
    const existing = [doc("d1", "pricing_policies"), doc("d2", "contact_hours", { manualEdit: true }), doc("d3", "faq")] as any;
    const plan = reconcile([], existing, { removeMissing: true, removeScope: ["url"], retireTopics: ["pricing_policies", "contact_hours"] });
    expect(plan.items.find((i) => i.existingId === "d1")).toMatchObject({ action: "remove", reason: "topic_skipped" });
    expect(plan.items.find((i) => i.existingId === "d2")).toMatchObject({ action: "preserved", reason: "manual_edit" });
    // A topic the model simply did not produce this time keeps last time's.
    expect(plan.items.find((i) => i.existingId === "d3")).toBeUndefined();
    expect(plan.summary.removed).toBe(1);
  });
});

describe("★ a page that only failed to answer keeps its document (2026-10-14)", () => {
  const page = (id: string, url: string) => ({
    id, title: url, metadata: { origin: "onboarding", dedupeKey: `url:${url}`, sourceType: "url", sourceUrl: url, topic: "faq", checksum: "x", scanVersion: SCAN_VERSION },
  });
  it("keepUrls: kept (matched normalized); a page not listed is still removed as gone", () => {
    const existing = [page("p1", "https://shop.example.com/shipping"), page("p2", "https://shop.example.com/old")] as any;
    const plan = reconcile([], existing, { removeMissing: true, removeScope: ["url"], keepUrls: ["https://SHOP.example.com/shipping/"] });
    expect(plan.items.find((i) => i.existingId === "p1")).toBeUndefined();
    expect(plan.items.find((i) => i.existingId === "p2")).toMatchObject({ action: "remove", reason: "no_longer_found" });
  });
});

describe("★ a document retired by the website rescan stays retired (2026-12-15)", () => {
  const page = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
    id, title: url, metadata: { origin: "onboarding", dedupeKey: `url:${url}`, sourceType: "url", sourceUrl: url, topic: "faq", checksum: "x", scanVersion: SCAN_VERSION, ...extra },
  });
  const retired = { retired: { at: "2026-12-15T00:00:00Z", reason: "superseded_by_website_scan" } };
  it("gone from the site: never removed (no hard delete)", () => {
    const plan = reconcile([], [page("p1", "https://shop.example.com/shipping", retired)] as any, { removeMissing: true, removeScope: ["url"] });
    expect(plan.items).toEqual([]);
  });
  it("still on the site: preserved, never refreshed back, never created again, never a removable duplicate", () => {
    const url = "https://shop.example.com/shipping";
    const entry = { metadata: { dedupeKey: `url:${url}`, checksum: "y", scanVersion: SCAN_VERSION } } as any;
    const plan = reconcile([entry], [page("p1", url, retired), page("p2", url, retired)] as any, { removeMissing: true, removeScope: ["url"] });
    expect(plan.items).toEqual([expect.objectContaining({ action: "preserved", existingId: "p1", reason: "retired" })]);
  });
});
