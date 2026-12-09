/**
 * Glassix import (2026-12-06): every test runs against the mock Glassix server (a real HTTP server) and an in-memory
 * store. No database, no real Glassix.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.mock("@chatcenter/shared", async () => {
  const actual = await vi.importActual<any>("@chatcenter/shared");
  return {
    normalizePhone: actual.normalizePhone,
    historicalImportStage: actual.historicalImportStage,
    historicalImportPercent: actual.historicalImportPercent,
    prisma: {},
    encryptCredentials: (o: any) => `enc:${Buffer.from(JSON.stringify(o)).toString("base64")}`,
    decryptCredentials: (s: string) => JSON.parse(Buffer.from(s.slice(4), "base64").toString("utf8")),
    getInternalServiceKey: () => "k",
  };
});

import { startGlassixMock, mockTicket, mockGuid, type MockGlassix } from "../services/glassix/__mocks__/glassix-server";
import { GlassixClient, GlassixError, glassixDate, retryAfterMs } from "../services/glassix/client";
import { customerOf, itemsOf, nearestPaletteColor, monthWindows, htmlToText, extFor, messageTypeFor, TAG_PALETTE, ownerEmail, channelFor, splitWindow } from "../services/glassix/mapping";
import { page as ticketPage } from "../services/glassix/client";
import { runGlassixFetch, initialState, copyProgress, type GlassixStore, type GlassixState, type GlassixDeps, type GlassixStepResult } from "../services/glassix/import";
import { readConnectInput, readMonthsBack, glassixView, connectErrorOf } from "../services/glassix/service";

// ─── In-memory store ─────────────────────────────────────────

class MemStore implements GlassixStore {
  imports = new Map<string, { status: string; state: GlassixState; sourceProgress: number; importedMessages: number; completed: boolean }>();
  contacts: Array<{ id: string; tenantId: string; channel: string; externalId: string; displayName: string | null; phone: string | null; email: string | null; source: string }> = [];
  conversations: Array<{ id: string; tenantId: string; importId: string; key: string; channel: string; status: string }> = [];
  messages: Array<Record<string, any>> = [];
  notes: Array<Record<string, any>> = [];
  tags: Array<{ id: string; tenantId: string; name: string; nameKey: string; color: string }> = [];
  convTags = new Set<string>();
  customers = new Map<string, Record<string, any>>();
  users = [{ id: "u-dana", email: "dana@acme.test" }];
  saves = 0;
  private n = 0;
  private id(p: string) { return `${p}-${++this.n}`; }

  seed(importId: string, state: GlassixState) {
    this.imports.set(importId, { status: "SOURCE_SYNCING", state: structuredClone(state), sourceProgress: 0, importedMessages: 0, completed: false });
  }
  async loadState(_t: string, importId: string) {
    const r = this.imports.get(importId);
    return r ? { status: r.status, state: structuredClone(r.state) } : null;
  }
  async saveState(importId: string, state: GlassixState, patch?: { sourceProgress?: number; addMessages?: number }) {
    const r = this.imports.get(importId)!;
    this.saves += 1;
    r.state = structuredClone(state);
    if (patch?.sourceProgress != null) r.sourceProgress = patch.sourceProgress;
    if (patch?.addMessages) r.importedMessages += patch.addMessages;
  }
  async tenantUsers() { return this.users; }
  async ensureTag(tenantId: string, name: string, color: string) {
    const nameKey = name.toLowerCase();
    const f = this.tags.find((t) => t.tenantId === tenantId && t.nameKey === nameKey);
    if (f) return { id: f.id, created: false };
    const t = { id: this.id("tag"), tenantId, name, nameKey, color };
    this.tags.push(t);
    return { id: t.id, created: true };
  }
  async resolveContact(tenantId: string, c: any) {
    const f = this.contacts.find((x) => x.tenantId === tenantId && x.channel === c.channel && x.externalId === c.key);
    if (f) return { id: f.id, created: false };
    const row = { id: this.id("contact"), tenantId, channel: c.channel, externalId: c.key, displayName: c.name, phone: c.phone, email: c.email, source: "glassix_import" };
    this.contacts.push(row);
    return { id: row.id, created: true };
  }
  async resolveConversation(tenantId: string, importId: string, c: any) {
    const f = this.conversations.find((x) => x.importId === importId && x.key === c.key);
    if (f) return { id: f.id, created: false };
    const row = { id: this.id("conv"), tenantId, importId, key: c.key, channel: c.channel, status: "CLOSED" };
    this.conversations.push(row);
    return { id: row.id, created: true };
  }
  async messageExists(tenantId: string, ext: string) { return this.messages.some((m) => m.tenantId === tenantId && m.externalMessageId === ext); }
  async createMessage(m: any) {
    if (await this.messageExists(m.tenantId, m.externalMessageId)) return false;
    this.messages.push(m);
    return true;
  }
  async noteExists(tenantId: string, ext: string) { return this.notes.some((n) => n.tenantId === tenantId && n.externalNoteId === ext); }
  async createNote(n: any) { this.notes.push(n); }
  async tagConversation(_t: string, conversationId: string, tagId: string) { this.convTags.add(`${conversationId}|${tagId}`); }
  async upsertHistoricalCustomer(i: any) {
    this.customers.set(`${i.importId}|${i.customer.key}`, { contactId: i.contactId, conversationId: i.conversationId, name: i.customer.name });
  }
  async completeSource(importId: string, state: GlassixState) {
    const r = this.imports.get(importId)!;
    r.status = "SOURCE_COMPLETE";
    r.sourceProgress = 100;
    r.completed = true;
    r.state = structuredClone(state);
  }
}

// ─── Fixtures ────────────────────────────────────────────────

const NOW = Date.parse("2026-12-06T12:00:00Z");
const day = (d: number, h = 10) => new Date(NOW - d * 86_400_000 + h * 3_600_000 - 10 * 3_600_000).toISOString();

let mock: MockGlassix;
let store: MemStore;
let stored: Array<{ bytes: Buffer; ext: string }>;

function deps(extra: Partial<GlassixDeps> = {}): GlassixDeps {
  return {
    store,
    decrypt: (s: string) => JSON.parse(Buffer.from(s.slice(4), "base64").toString("utf8")),
    storeAttachment: async (bytes, ext) => { stored.push({ bytes, ext }); return `/api/uploads/00000000-0000-4000-8000-${String(stored.length).padStart(12, "0")}${ext}`; },
    now: () => Date.now(),
    tokens: new Map(),
    ...extra,
  };
}

function newImport(importId = "imp-1", monthsBack = 6): GlassixState {
  const s = initialState({
    workspace: "acme",
    credentials: `enc:${Buffer.from(JSON.stringify({ apiKey: "key-1", apiSecret: "secret-1", userName: "owner@acme.test" })).toString("base64")}`,
    monthsBack,
    now: new Date(NOW),
  });
  store.seed(importId, s);
  return s;
}

/** Runs batches until the copy completes (or a failure), the way the queue would. */
async function runToEnd(importId = "imp-1", d: GlassixDeps = deps(), max = 200): Promise<GlassixStepResult[]> {
  const out: GlassixStepResult[] = [];
  for (let i = 0; i < max; i++) {
    const r = await runGlassixFetch({ tenantId: "t1", importId }, d);
    out.push(r);
    if ("failed" in r || r.done) return out;
  }
  throw new Error("did not finish");
}

function standardTickets() {
  mock.state.files["a.pdf"] = { body: Buffer.from("%PDF-1.4 invoice"), contentType: "application/pdf" };
  mock.state.files["p.jpg"] = { body: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), contentType: "image/jpeg" };
  mock.state.users = [{ UserName: "dana@acme.test", fullName: "Dana Agent", type: "AGENT" }, { UserName: "ron@acme.test", fullName: "Ron Notyet", type: "AGENT" }];
  mock.state.tags = [{ name: "VIP", color: "#ff0000" }, { name: "Old", color: "#00ff00", isDeleted: true }];
  mock.state.cannedReplies = [{ title: "Hi", text: "Hello" }, { title: "Bye", text: "Bye" }];
  mock.state.tickets = [
    mockTicket({
      id: 101, open: day(3), owner: "dana@acme.test", tags: ["VIP", "Returns"],
      customer: { identifier: "972501234567", name: "Noa" },
      transactions: [
        { id: 1, at: day(3, 11), from: "client", text: "Where is my order?" },
        { id: 2, at: day(3, 12), from: "agent", html: "<p>On its way</p><br>Tomorrow" },
        { id: 3, at: day(3, 13), from: "agent", type: "Note", text: "Customer is VIP" },
        { id: 4, at: day(3, 14), from: "client", attachments: [{ uri: `${mock.url}/files/p.jpg`, type: "Image", originalFileName: "photo.jpg" }] },
      ],
    }),
    mockTicket({
      id: 102, open: day(40), protocol: "Mail",
      customer: { identifier: "Buyer@Example.COM", name: "Buyer" },
      transactions: [
        { id: 5, at: day(40, 11), from: "client", text: "Invoice please", attachments: [{ uri: `${mock.url}/files/a.pdf`, type: "Document", originalFileName: "invoice.pdf" }] },
        { id: 6, at: day(40, 12), from: "agent", text: "Sent" },
      ],
    }),
    // The same WhatsApp customer again, a month later: one historical conversation per customer.
    mockTicket({
      id: 103, open: day(70), customer: { identifier: "+972 50-123-4567", name: "Noa" },
      transactions: [{ id: 7, at: day(70, 11), from: "client", text: "Hi again" }],
    }),
    // Older than six months: outside the window.
    mockTicket({ id: 104, open: day(250), customer: { identifier: "972509999999" }, transactions: [{ id: 8, at: day(250, 11), from: "client", text: "ancient" }] }),
  ];
}

beforeEach(async () => {
  mock = await startGlassixMock();
  process.env.GLASSIX_API_BASE = mock.apiBase;
  store = new MemStore();
  stored = [];
});
afterEach(async () => {
  await mock.close();
  delete process.env.GLASSIX_API_BASE;
});

// ─── Mapping ─────────────────────────────────────────────────

describe("mapping", () => {
  it("a WhatsApp customer is keyed by digits, an email customer by the lowercased address, others by Glassix id", () => {
    const wa = customerOf(mockTicket({ id: 1, open: day(1), customer: { identifier: "+972 50-123-4567", name: "Noa" }, transactions: [] }))!;
    expect(wa).toEqual({ key: "972501234567", channel: "WHATSAPP", name: "Noa", phone: "+972501234567", email: null });
    const mail = customerOf(mockTicket({ id: 2, open: day(1), protocol: "Mail", customer: { identifier: "A@B.COM" }, transactions: [] }))!;
    expect(mail).toMatchObject({ key: "a@b.com", channel: "EMAIL", email: "a@b.com" });
    const web = customerOf(mockTicket({ id: 3, open: day(1), protocol: "WebWidget", customer: { identifier: "visitor", contactId: "c9" }, transactions: [] }))!;
    expect(web).toMatchObject({ key: "glassix:c9", channel: "WEBCHAT" });
    expect(customerOf({ participants: [] })).toBeNull();
  });
  it("transactions: direction from the participant, notes kept apart, events skipped, html read as text", () => {
    const items = itemsOf(mockTicket({
      id: 1, open: day(1), customer: { identifier: "972501234567" },
      transactions: [
        { id: 1, at: day(1, 11), from: "client", text: "hi" },
        { id: 2, at: day(1, 12), from: "agent", html: "<b>hello</b><br>there" },
        { id: 3, at: day(1, 13), from: "agent", type: "Note", text: "internal" },
        { id: 4, at: day(1, 14), from: "agent", type: "TicketClosed" },
      ],
    }));
    expect(items.map((i) => [i.kind, i.direction, i.text])).toEqual([
      ["message", "INBOUND", "hi"],
      ["message", "OUTBOUND", "hello\nthere"],
      ["note", "OUTBOUND", "internal"],
    ]);
    expect(items[1]!.authorEmail).toBe("dana@acme.test");
    expect(htmlToText("<script>x()</script>a &amp; b")).toBe("a & b");
  });
  it("colours map to the nearest palette colour; month windows cover the range newest first", () => {
    expect(nearestPaletteColor("#ff0000")).toBe("#DC2626");
    expect(nearestPaletteColor("nonsense")).toBe(TAG_PALETTE[0]);
    const w = monthWindows(new Date("2026-06-06T00:00:00Z"), new Date("2026-12-06T00:00:00Z"));
    expect(w[0]!.until).toBe("2026-12-06T00:00:00.000Z");
    expect(w[w.length - 1]!.since).toBe("2026-06-06T00:00:00.000Z");
    expect(w).toHaveLength(6);
    expect(glassixDate(new Date("2026-03-04T05:06:07.890Z"))).toBe("04/03/2026 05:06:07:89");
    expect(extFor("Invoice.PDF", "")).toBe(".pdf");
    expect(extFor(null, "image/png")).toBe(".png");
    expect(messageTypeFor("audio/ogg", null)).toBe("audio");
  });
});

// ─── Client ──────────────────────────────────────────────────

describe("client against the mock", () => {
  const creds = () => ({ workspace: "acme", apiKey: "key-1", apiSecret: "secret-1", userName: "owner@acme.test" });
  it("a wrong key is auth_failed; Tier 0 is no_api; an unknown workspace is workspace_not_found", async () => {
    await expect(new GlassixClient({ ...creds(), apiSecret: "nope" }).authenticate()).rejects.toMatchObject({ code: "auth_failed" });
    await expect(new GlassixClient({ ...creds(), workspace: "other" }).authenticate()).rejects.toMatchObject({ code: "workspace_not_found" });
    mock.state.tier0 = true;
    await expect(new GlassixClient(creds()).authenticate()).rejects.toMatchObject({ code: "no_api" });
    expect(() => new GlassixClient({ ...creds(), workspace: "evil.com/x" })).toThrow(GlassixError);
  });
  it("429 carries Retry-After; a token that dies mid-run is renewed once", async () => {
    const c = new GlassixClient(creds());
    mock.state.force429["users/allusers"] = 1;
    mock.state.retryAfterSeconds = "7";
    await expect(c.users()).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 7000 });
    const old = c.currentToken()!.value;
    mock.state.users = [{ UserName: "a@b.c" }];
    // A token issued, then refused: the client asks for a new one and retries.
    const c2 = new GlassixClient(creds(), { token: { value: "stale", expiresAt: Date.now() + 60_000 } });
    expect(await c2.users()).toHaveLength(1);
    expect(c2.currentToken()!.value).not.toBe("stale");
    expect(old).toMatch(/^tok-/);
    expect(retryAfterMs(null)).toBe(60_000);
  });
  it("never follows a page link to another host, and never sends the token with an attachment", async () => {
    const c = new GlassixClient(creds());
    await expect(c.nextTickets("https://evil.example/steal")).rejects.toMatchObject({ code: "bad_response" });
    mock.state.files["f.txt"] = { body: Buffer.from("x"), contentType: "text/plain" };
    await c.authenticate();
    const got = await c.download(`${mock.url}/files/f.txt`, 10);
    expect("bytes" in got && got.bytes.toString()).toBe("x");
    expect(await c.download(`${mock.url}/files/f.txt`, 0)).toEqual({ skipped: "too_large" });
    expect(await c.download("http://plain.example/file", 10)).toEqual({ skipped: "bad_link" });
    expect(mock.state.fileAuth).toEqual([]);
  });
});

// ─── The copy ────────────────────────────────────────────────

describe("runGlassixFetch", () => {
  it("copies conversations, messages, attachments, notes, contacts, tags and the owner, then completes", async () => {
    standardTickets();
    newImport();
    const results = await runToEnd();
    expect(results[results.length - 1]).toEqual({ done: true });
    const row = store.imports.get("imp-1")!;
    expect(row.completed).toBe(true);
    expect(row.sourceProgress).toBe(100);

    // Two customers (Noa's two tickets share one conversation), the out-of-range ticket never fetched.
    expect(store.conversations.map((c) => [c.key, c.channel, c.status])).toEqual(expect.arrayContaining([
      ["972501234567", "WHATSAPP", "CLOSED"],
      ["buyer@example.com", "EMAIL", "CLOSED"],
    ]));
    expect(store.conversations).toHaveLength(2);
    expect(mock.state.log.some((l) => l.endsWith("/tickets/get/104"))).toBe(false);

    const noa = store.conversations.find((c) => c.key === "972501234567")!;
    const noaMsgs = store.messages.filter((m) => m.conversationId === noa.id);
    expect(noaMsgs.map((m) => [m.direction, m.messageType, m.body])).toEqual(expect.arrayContaining([
      ["INBOUND", "text", "Where is my order?"],
      ["OUTBOUND", "text", "On its way\n\nTomorrow"],
      ["INBOUND", "image", "photo.jpg"],
      ["INBOUND", "text", "Hi again"],
    ]));
    const out = noaMsgs.find((m) => m.direction === "OUTBOUND")!;
    expect(out.senderName).toBe("Dana Agent");
    expect(out.metadata).toMatchObject({ source: "glassix_import", glassixTicketId: "101", handledByUserId: "u-dana", authorUserId: "u-dana" });
    expect(out.externalMessageId).toBe(`glassix:101:${mockGuid(2)}`);
    expect(noaMsgs.find((m) => m.messageType === "image")!.mediaUrl).toMatch(/^\/api\/uploads\/.+\.jpg$/);

    const buyerAtt = store.messages.find((m) => m.messageType === "document")!;
    expect(buyerAtt).toMatchObject({ fileName: "invoice.pdf", externalMessageId: `glassix:102:${mockGuid(5)}:a0` });
    expect(stored.map((s) => s.ext).sort()).toEqual([".jpg", ".pdf"]);
    expect(stored.find((s) => s.ext === ".pdf")!.bytes.toString()).toBe("%PDF-1.4 invoice");

    // The note: a team-only customer note, never a message.
    expect(store.notes).toEqual([expect.objectContaining({ body: "Customer is VIP", authorName: "Dana Agent", authorUserId: "u-dana", externalNoteId: `101:${mockGuid(3)}` })]);
    expect(store.messages.some((m) => m.body === "Customer is VIP")).toBe(false);

    // Contacts created with their phone and email; tags from gettags (deleted ones skipped) plus ticket-only tags.
    expect(store.contacts.map((c) => [c.channel, c.externalId, c.phone, c.email])).toEqual(expect.arrayContaining([
      ["WHATSAPP", "972501234567", "+972501234567", null],
      ["EMAIL", "buyer@example.com", null, "buyer@example.com"],
    ]));
    expect(store.tags.map((t) => [t.name, t.color]).sort()).toEqual([["Returns", TAG_PALETTE[0]], ["VIP", "#DC2626"]]);
    expect([...store.convTags].filter((k) => k.startsWith(noa.id))).toHaveLength(2);
    expect(store.customers.size).toBe(2);

    const s = row.state.summary!;
    expect(s).toMatchObject({ tickets: 3, conversations: 2, notes: 1, attachments: 2, attachmentsFailed: 0, contactsCreated: 2, contactsMatched: 1, tags: 2, cannedReplies: { count: 2, imported: false } });
    expect(s.messages).toBe(row.importedMessages);
    expect(s.users).toEqual([
      { email: "dana@acme.test", name: "Dana Agent", gotchaUserId: "u-dana" },
      { email: "ron@acme.test", name: "Ron Notyet", gotchaUserId: null },
    ]);
    expect(s.manual).toContain("whatsapp_templates");
  });

  it("is idempotent: running the whole copy again writes nothing twice", async () => {
    standardTickets();
    newImport("imp-1");
    await runToEnd("imp-1");
    const before = { m: store.messages.length, n: store.notes.length, c: store.contacts.length, t: store.tags.length, a: stored.length };
    newImport("imp-1");
    await runToEnd("imp-1");
    expect({ m: store.messages.length, n: store.notes.length, c: store.contacts.length, t: store.tags.length, a: stored.length }).toEqual(before);
    expect(store.imports.get("imp-1")!.state.counts.duplicates).toBeGreaterThan(0);
  });

  it("resumes from the saved cursor across many small batches (a restart between any two)", async () => {
    standardTickets();
    newImport();
    const results = await runToEnd("imp-1", deps({ maxCalls: 1 }));
    expect(results.length).toBeGreaterThan(5);
    expect(results.slice(0, -1).every((r) => "done" in r && !r.done)).toBe(true);
    expect(store.messages).toHaveLength(7);
    expect(store.notes).toHaveLength(1);
    // Progress only ever moves forward while copying.
    expect(store.imports.get("imp-1")!.sourceProgress).toBe(100);
  });

  it("a 429 ends the batch with Glassix's wait, and the next batch carries on", async () => {
    standardTickets();
    newImport();
    mock.state.force429["tickets/get"] = 1;
    mock.state.retryAfterSeconds = "30";
    const first = await runGlassixFetch({ tenantId: "t1", importId: "imp-1" }, deps());
    expect(first).toEqual({ done: false, delayMs: 30_000 });
    expect(store.imports.get("imp-1")!.state.waitUntil).not.toBeNull();
    await runToEnd();
    expect(store.imports.get("imp-1")!.completed).toBe(true);
    expect(store.imports.get("imp-1")!.state.waitUntil).toBeNull();
  });

  it("repeated 429s without Retry-After back off further, capped", async () => {
    standardTickets();
    newImport();
    mock.state.retryAfterSeconds = null;
    mock.state.force429["users/allusers"] = 4;
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await runGlassixFetch({ tenantId: "t1", importId: "imp-1" }, deps());
      delays.push((r as any).delayMs);
    }
    expect(delays[0]).toBe(60_000);
    expect(delays[3]).toBeGreaterThan(delays[0]!);
    expect(Math.max(...delays)).toBeLessThanOrEqual(15 * 60_000);
  });

  it("an expired page link lists the window again without fetching a ticket twice", async () => {
    standardTickets();
    mock.state.pageSize = 1;
    // Two tickets in the newest window so it has a second page.
    mock.state.tickets.push(mockTicket({ id: 105, open: day(5), customer: { identifier: "972501111111" }, transactions: [{ id: 9, at: day(5, 11), from: "client", text: "x" }] }));
    newImport();
    // First batch: setup, list (1 ticket + next link), fetch it.
    await runGlassixFetch({ tenantId: "t1", importId: "imp-1" }, deps({ maxCalls: 6 }));
    mock.state.expirePages = true;
    await runToEnd();
    const gets = mock.state.log.filter((l) => /\/tickets\/get\/10[15]$/.test(l));
    expect(new Set(gets).size).toBe(gets.length);
    expect(store.conversations).toHaveLength(3);
  });

  it("Tier 0 and a revoked key stop the copy with their own reason; it resumes once fixed", async () => {
    standardTickets();
    newImport();
    mock.state.tier0 = true;
    expect(await runGlassixFetch({ tenantId: "t1", importId: "imp-1" }, deps())).toEqual({ failed: "no_api" });
    expect(store.imports.get("imp-1")!.state.lastError).toBe("no_api");

    mock.state.tier0 = false;
    mock.state.revokeKey = true;
    expect(await runGlassixFetch({ tenantId: "t1", importId: "imp-1" }, deps())).toEqual({ failed: "auth_failed" });

    // Fixed key (a resume): the copy carries on from where it stopped.
    mock.state.revokeKey = false;
    await runToEnd();
    expect(store.imports.get("imp-1")!.completed).toBe(true);
  });

  it("a dead attachment link keeps the message, marked unavailable", async () => {
    standardTickets();
    mock.state.expireFiles = true;
    newImport();
    await runToEnd();
    const att = store.messages.find((m) => m.externalMessageId === `glassix:102:${mockGuid(5)}:a0`)!;
    expect(att.mediaUrl).toBeNull();
    expect(att.metadata.attachmentUnavailable).toBe("unavailable");
    expect(store.imports.get("imp-1")!.state.summary!.attachmentsFailed).toBe(2);
  });

  it("a ticket with no customer participant is skipped, not fatal", async () => {
    mock.state.tickets = [{ id: 201, open: day(2), participants: [], transactions: [] }];
    newImport();
    await runToEnd();
    expect(store.imports.get("imp-1")!.state.summary).toMatchObject({ tickets: 0, ticketsSkipped: 1 });
  });

  it("copy progress stays under 100 until the source completes", () => {
    const s = initialState({ workspace: "acme", credentials: "x", monthsBack: 6, now: new Date(NOW) });
    expect(copyProgress(s)).toBe(0);
    s.cursor = { window: 3, listed: true, next: null, pending: ["1"], done: ["2"], restarts: 0 };
    expect(copyProgress(s)).toBeGreaterThan(0);
    expect(copyProgress(s)).toBeLessThan(100);
    s.cursor.window = s.windows.length;
    expect(copyProgress(s)).toBe(99);
  });
});

// ─── Service helpers ─────────────────────────────────────────

describe("service", () => {
  it("reads the connect form and names only the bad fields", () => {
    expect(readConnectInput({ workspace: "https://Acme.glassix.com/app", apiKey: " k ", apiSecret: "s", userName: "Owner@Acme.test" }))
      .toEqual({ ok: true, creds: { workspace: "acme", apiKey: "k", apiSecret: "s", userName: "owner@acme.test" } });
    expect(readConnectInput({ workspace: "bad host!", apiKey: "", apiSecret: "s", userName: "nope" })).toEqual({ ok: false, fields: ["workspace", "apiKey", "userName"] });
    expect(readMonthsBack(undefined)).toBe(6);
    expect(readMonthsBack("12")).toBe(12);
    expect(readMonthsBack(0)).toBeNull();
    expect(readMonthsBack(25)).toBeNull();
    expect(connectErrorOf(new GlassixError("rate_limited", 429, 61_000))).toEqual({ error: "rate_limited", retryAfterSeconds: 61 });
    expect(connectErrorOf(new Error("boom"))).toEqual({ error: "glassix_unavailable" });
  });
  it("the view never carries the credentials", () => {
    const state = initialState({ workspace: "acme", credentials: "enc:SECRET", monthsBack: 6, now: new Date(NOW) });
    const view = glassixView({ id: "i", status: "SOURCE_SYNCING", sourceProgress: 12, sourceMetadata: { glassix: state }, startedAt: new Date(NOW) });
    expect(JSON.stringify(view)).not.toContain("SECRET");
    expect(view).toMatchObject({ phase: "copying", percent: 12, workspace: "acme", monthsBack: 6, windows: { total: state.windows.length, done: 0 }, failure: null });
    const failed = glassixView({ id: "i", status: "FAILED", failedStage: "glassix-fetch", failureReason: "r", sourceProgress: 40, sourceMetadata: { glassix: { ...state, lastError: "auth_failed" } }, startedAt: new Date(NOW) });
    expect(failed.failure).toEqual({ code: "auth_failed", reason: "r", resumable: true });
    expect(failed.phase).toBe("failed");
  });
});

// ─── Glassix's documented payloads (2026-12-09, copied from docs.glassix.com reference examples) ─────────────────

/** get-ticket.md, trimmed: the ticket, one participant, one transaction with its attachment, the owner. */
const DOC_TICKET = {
  id: 123456789,
  culture: "en-US",
  tags: ["string"],
  state: "Closed",
  open: "2019-08-24T14:15:22Z",
  close: "2019-08-24T14:15:22Z",
  primaryProtocolType: "WhatsApp",
  owner: { id: "497f6eca-6276-4993-bfeb-53cbbbba6f08", gender: "Undefined", UserName: "jayne.wick@glassix.com", culture: "en-US", isAnonymous: false, uniqueArgument: "string", type: "AGENT", fullName: "Jayne Wix", shortName: "Jayne", jobTitle: "Customer service manager.", status: "Online", roles: ["MasterUser"] },
  participants: [
    { id: 1, name: "John Wick", displayName: "", protocolType: "WhatsApp", subProtocolType: "Undefined", isActive: true, isDeleted: false, identifier: "12122001127", departmentIdentifier: "12029550133", type: "Client", contactId: "7a10856d-6d27-4a2a-a8e9-641d26566dab", userName: "" },
  ],
  transactions: [
    {
      guidTransactionId: "0f6daf80-6dd8-4c9d-8c2b-2eef8129236f",
      dateTime: "2018-11-26T19:42:54",
      fromProtocolType: "Web",
      type: "Message",
      text: "Hi,\nI'm look for a vacation package in Tuscany.",
      html: "",
      status: "Read",
      fromParticipant: { id: 1, name: "Jack Bower", displayName: "", protocolType: "Web", subProtocolType: "Undefined", isActive: true, isDeleted: false, identifier: "", type: "Client" },
      attachments: [
        { id: 1557, type: "Image", fileIdentifier: "201118135610uploadedimageklapzqep.jpg", originalFileName: "UPLOADED_IMAGE.jpg", thumbnails: ["https://glassix-test.s3.eu-central-1.amazonaws.com/thumbnail_x"], uri: "https://glassix-test.s3.eu-central-1.amazonaws.com/201118135610uploadedimageklapzqep.jpg?X-Amz-x" },
      ],
    },
  ],
};

describe("★ Glassix's documented shapes", () => {
  it("a transaction is keyed by guidTransactionId (no id): the message is imported, not dropped", () => {
    const items = itemsOf(DOC_TICKET);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "0f6daf80-6dd8-4c9d-8c2b-2eef8129236f", kind: "message", direction: "INBOUND", text: "Hi,\nI'm look for a vacation package in Tuscany." });
  });
  it("an attachment has a type enum and no content type: the type decides the message kind", () => {
    const a = itemsOf(DOC_TICKET)[0]!.attachments[0]!;
    expect(a).toMatchObject({ type: "image", fileName: "UPLOADED_IMAGE.jpg", contentType: "" });
    expect(messageTypeFor("", null, "video")).toBe("video");
    expect(messageTypeFor("", null, "audio")).toBe("audio");
    expect(messageTypeFor("", "x.bin", "file")).toBe("document");
    expect(messageTypeFor("application/octet-stream", null, "image")).toBe("image");
  });
  it("the owner's and the users' email is UserName", () => {
    expect(ownerEmail(DOC_TICKET)).toBe("jayne.wick@glassix.com");
  });
  it("every documented protocol has a channel; SMS keys on the phone", () => {
    expect(channelFor("FBmessenger")).toBe("MESSENGER");
    expect(channelFor("FacebookFeed")).toBe("MESSENGER");
    expect(channelFor("InstagramFeed")).toBe("INSTAGRAM");
    const sms = customerOf({ ...DOC_TICKET, participants: [{ ...DOC_TICKET.participants[0], protocolType: "SMS" }] })!;
    expect(sms).toMatchObject({ key: "sms:12122001127", phone: "+12122001127", channel: "WEBCHAT" });
    const viber = customerOf({ ...DOC_TICKET, participants: [{ ...DOC_TICKET.participants[0], protocolType: "Viber", identifier: "vb-1" }] })!;
    expect(viber.key).toBe("glassix:7a10856d-6d27-4a2a-a8e9-641d26566dab");
    expect(customerOf(DOC_TICKET)).toMatchObject({ key: "12122001127", channel: "WHATSAPP" });
  });
  it("tickets/list: the docs' unnamed array key and paging.next; the last page's empty paging; a bare full array is flagged", () => {
    const p = ticketPage({ "": [{ id: 123456789, state: "Closed" }], paging: { next: "https://dev.glassix.com/api/v1.2/tickets/list?page=ZGJh" } });
    expect(p.tickets.map((t) => t.id)).toEqual([123456789]);
    expect(p.next).toContain("page=ZGJh");
    expect(ticketPage({ "": [], paging: {} })).toEqual({ tickets: [], next: null });
    expect(ticketPage(Array.from({ length: 100 }, (_, i) => ({ id: i }))).full).toBe(true);
    expect(ticketPage(Array.from({ length: 40 }, (_, i) => ({ id: i }))).full).toBeUndefined();
  });
  it("windows are calendar months: none spans more than one, across February too", () => {
    const w = monthWindows(new Date("2025-11-15T00:00:00Z"), new Date("2026-03-31T10:00:00Z"));
    expect(w[0]).toEqual({ since: "2026-02-28T10:00:00.000Z", until: "2026-03-31T10:00:00.000Z" });
    expect(w[1]!.since).toBe("2026-01-28T10:00:00.000Z");
    expect(w[w.length - 1]!.since).toBe("2025-11-15T00:00:00.000Z");
    for (const x of w) {
      const s = new Date(x.since); const u = new Date(x.until);
      const back = new Date(Date.UTC(u.getUTCFullYear(), u.getUTCMonth() - 1, 1));
      const lastDay = new Date(Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), 0)).getUTCDate();
      back.setUTCDate(Math.min(u.getUTCDate(), lastDay)); back.setUTCHours(u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds());
      expect(s.getTime()).toBeGreaterThanOrEqual(back.getTime());
    }
    // Halving goes down to one day (Omer 12-09): under two days is not split again.
    expect(splitWindow({ since: "2026-01-01T00:00:00.000Z", until: "2026-01-02T23:00:00.000Z" })).toBeNull();
    expect(splitWindow({ since: "2026-01-01T00:00:00.000Z", until: "2026-01-03T00:00:00.000Z" })).toEqual([
      { since: "2026-01-02T00:00:00.000Z", until: "2026-01-03T00:00:00.000Z" },
      { since: "2026-01-01T00:00:00.000Z", until: "2026-01-02T00:00:00.000Z" },
    ]);
  });
  it("★ a full import against the mock, with every listing answering 'Too many results' until the window is small enough", async () => {
    mock.state.users = [{ UserName: "dana@acme.test", fullName: "Dana Agent", type: "AGENT" }];
    mock.state.tags = [{ name: "VIP", color: "#ff0000", isDeleted: "false" }, { name: "Gone", color: "#00ff00", isDeleted: "true" }];
    mock.state.tickets = [
      mockTicket({ id: 201, open: day(3), customer: { identifier: "972501110000" }, owner: "dana@acme.test", transactions: [{ id: 21, at: day(3, 11), from: "client", text: "one" }] }),
      mockTicket({ id: 202, open: day(10), protocol: "SMS", customer: { identifier: "972502220000" }, transactions: [{ id: 22, at: day(10, 11), from: "client", text: "two" }] }),
      mockTicket({ id: 203, open: day(12), protocol: "FBmessenger", customer: { identifier: "psid-1", contactId: "c-fb" }, transactions: [{ id: 23, at: day(12, 11), from: "agent", text: "three" }] }),
    ];
    mock.state.tooManyAbove = 1;
    newImport("imp-tm", 1);
    const r = await runToEnd("imp-tm");
    expect(r[r.length - 1]).toEqual({ done: true });
    expect(store.messages.map((m) => m.body).sort()).toEqual(["one", "three", "two"]);
    expect(store.conversations.map((c) => [c.key, c.channel])).toEqual(expect.arrayContaining([["972501110000", "WHATSAPP"], ["sms:972502220000", "WEBCHAT"], ["glassix:c-fb", "MESSENGER"]]));
    const s = store.imports.get("imp-tm")!.state;
    expect(s.users).toEqual([expect.objectContaining({ email: "dana@acme.test", gotchaUserId: "u-dana" })]);
    expect(Object.keys(s.tagIds)).toEqual(["vip"]);
  });
  it("a bare list of 100 with no paging is split, not stopped at 100", async () => {
    mock.state.bareList = true;
    // One an hour over six days: the halving (down to one day) reaches windows of fewer than 100.
    mock.state.tickets = Array.from({ length: 150 }, (_, i) => mockTicket({ id: 1000 + i, open: new Date(NOW - 86_400_000 - i * 3_600_000).toISOString(), customer: { identifier: `97250${String(1000000 + i)}` }, transactions: [{ id: 5000 + i, at: new Date(NOW - 86_400_000 - i * 3_600_000 + 1000).toISOString(), from: "client", text: `m${i}` }] }));
    newImport("imp-bare", 1);
    await runToEnd("imp-bare", deps(), 2000);
    expect(new Set(store.messages.map((m) => m.body)).size).toBe(150);
  });
  it("a state saved with an old 30-day window across February: Glassix's 'more than 1 month apart' halves it, never fails", async () => {
    mock.state.tickets = [mockTicket({ id: 301, open: "2026-02-20T10:00:00.000Z", customer: { identifier: "972503330000" }, transactions: [{ id: 31, at: "2026-02-20T11:00:00.000Z", from: "client", text: "feb" }] })];
    const s = newImport("imp-feb", 1);
    s.windows = [{ since: "2026-02-01T00:00:00.000Z", until: "2026-03-03T00:00:00.000Z" }];
    store.seed("imp-feb", s);
    const r = await runToEnd("imp-feb");
    expect(r[r.length - 1]).toEqual({ done: true });
    expect(store.messages.map((m) => m.body)).toEqual(["feb"]);
  });
  it("★ Viber and Telegram tickets are not imported, never fetched, and counted as not supported (Omer 12-09)", async () => {
    mock.state.tickets = [
      mockTicket({ id: 401, open: day(2), protocol: "Viber", customer: { identifier: "vb-1" }, transactions: [{ id: 41, at: day(2, 11), from: "client", text: "viber" }] }),
      mockTicket({ id: 402, open: day(3), protocol: "TelegramBot", customer: { identifier: "tg-1" }, transactions: [{ id: 42, at: day(3, 11), from: "client", text: "telegram" }] }),
      mockTicket({ id: 403, open: day(4), customer: { identifier: "972504440000" }, transactions: [{ id: 43, at: day(4, 11), from: "client", text: "whatsapp" }] }),
    ];
    newImport("imp-unsup", 1);
    const r = await runToEnd("imp-unsup");
    expect(r[r.length - 1]).toEqual({ done: true });
    expect(store.messages.map((m) => m.body)).toEqual(["whatsapp"]);
    expect(mock.state.log.some((l) => /tickets\/get\/40[12]$/.test(l))).toBe(false);
    const st = store.imports.get("imp-unsup")!.state;
    expect(st.summary).toMatchObject({ tickets: 1, ticketsNotSupported: 2 });
  });
  it("the secret is not capped at 200 (Glassix documents at least 128, no maximum)", () => {
    const r = readConnectInput({ workspace: "acme", apiKey: "k", apiSecret: "s".repeat(600), userName: "o@acme.test" });
    expect(r.ok).toBe(true);
  });
});

