/**
 * Moving a business's history from Glassix into GOTCHA (2026-12-06, plans-1206/glassix-migration.md).
 *
 * One HistoricalImport row (source GLASSIX, no channel account) carries the whole run. Its sourceMetadata.glassix
 * holds the encrypted credentials, the month windows, the cursor and the counters, so a run survives a restart, a
 * deploy, a failed job and a two-week Tier 1 pace, and picks up exactly where it stopped.
 *
 * The fetch is a self-paced stage of the existing pipeline ("glassix-fetch"): each job does a bounded batch, saves
 * the cursor after every ticket, and re-enqueues itself; a 429 ends the batch and the next job waits what Glassix
 * asked for (a delayed job, never a sleeping worker). When every window is done the import hands to the usual
 * stages (identity, learning, knowledge, voice, analytics, finalize) like a WhatsApp history import.
 *
 * Idempotent at every layer: a ticket's messages are keyed glassix:<ticket>:<transaction>[:a<n>] under the partial
 * unique index on imported messages, notes on (externalSystem "glassix", <ticket>:<transaction>), conversation tags
 * on their composite key, contacts on (tenant, channel, externalId). Replaying any batch writes nothing twice.
 *
 * What it writes, per ticket: the customer as a contact (found, or created with source "glassix_import": a business
 * moving its inbox brings its customers), one closed historical conversation per customer (the pipeline's rule),
 * the messages with their attachments copied into our uploads while Glassix's links are alive, notes as team-only
 * customer notes the AI never reads, the ticket's tags, and the owner (matched to a GOTCHA user by email) as
 * "handled by" on each message. Never logged: message text, names, numbers, addresses, credentials.
 */
import { GlassixClient, GlassixError, type GlassixCredentials, type GlassixToken } from "./client";
import { customerOf, itemsOf, ticketTags, ownerEmail, nearestPaletteColor, extFor, messageTypeFor, monthWindows, splitWindow, unsupportedProtocol, type GlassixCustomer } from "./mapping";

export const GLASSIX_DEFAULT_MONTHS = 6;
export const GLASSIX_MAX_MONTHS = 24;
/** Per job: at most this many API calls and this much wall time, then the job re-enqueues itself. */
export const GLASSIX_JOB_MAX_CALLS = 20;
export const GLASSIX_JOB_MAX_MS = 45_000;
export const GLASSIX_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;
/** How often an expired page link may restart a window's listing before the window is closed as listed. */
const MAX_WINDOW_RESTARTS = 3;
const MAX_BACKOFF_MS = 15 * 60_000;

export interface GlassixCounts {
  tickets: number;
  ticketsSkipped: number;
  /** Tickets on a channel GOTCHA does not carry (Viber, Telegram), not imported. Absent in states saved before 12-09. */
  ticketsNotSupported?: number;
  conversations: number;
  messages: number;
  duplicates: number;
  attachments: number;
  attachmentsFailed: number;
  notes: number;
  contactsCreated: number;
  contactsMatched: number;
  tags: number;
}

export interface GlassixUser { name: string | null; email: string; gotchaUserId: string | null }

export interface GlassixState {
  v: 1;
  workspace: string;
  /** encryptCredentials({apiKey, apiSecret, userName}). Never returned by any route. */
  credentials: string;
  monthsBack: number;
  since: string;
  until: string;
  windows: Array<{ since: string; until: string }>;
  cursor: { window: number; listed: boolean; next: string | null; pending: string[]; done: string[]; restarts: number };
  setup: { users: boolean; tags: boolean; canned: boolean };
  users: GlassixUser[];
  /** lower(trim(name)) -> Tag id. */
  tagIds: Record<string, string>;
  cannedReplies: number | null;
  counts: GlassixCounts;
  consecutive429: number;
  waitUntil: string | null;
  lastError: string | null;
  summary: GlassixSummary | null;
}

export interface GlassixSummary {
  tickets: number;
  ticketsSkipped: number;
  /** Tickets on a channel GOTCHA does not carry (Viber, Telegram): not imported, counted. */
  ticketsNotSupported: number;
  conversations: number;
  messages: number;
  attachments: number;
  attachmentsFailed: number;
  notes: number;
  contactsCreated: number;
  contactsMatched: number;
  tags: number;
  /** Glassix users, so the owner can invite the ones not in GOTCHA yet (we never send an invitation ourselves). */
  users: GlassixUser[];
  cannedReplies: { count: number | null; imported: false };
  /** What the owner sets up by hand. Keys, not copy: the screen words them. */
  manual: string[];
}

export const GLASSIX_MANUAL_ITEMS = ["whatsapp_number", "whatsapp_templates", "business_hours", "away_message", "bot_flows", "integrations", "invite_users", "canned_replies"];

/** The writes the fetch needs. Prisma in production (store.prisma.ts), in memory in tests. */
export interface GlassixStore {
  loadState(tenantId: string, importId: string): Promise<{ status: string; state: GlassixState } | null>;
  saveState(importId: string, state: GlassixState, patch?: { sourceProgress?: number; addMessages?: number }): Promise<void>;
  tenantUsers(tenantId: string): Promise<Array<{ id: string; email: string }>>;
  ensureTag(tenantId: string, name: string, color: string): Promise<{ id: string; created: boolean }>;
  resolveContact(tenantId: string, customer: GlassixCustomer): Promise<{ id: string; created: boolean }>;
  resolveConversation(tenantId: string, importId: string, customer: GlassixCustomer): Promise<{ id: string; created: boolean }>;
  messageExists(tenantId: string, externalMessageId: string): Promise<boolean>;
  createMessage(input: {
    tenantId: string; importId: string; conversationId: string; channel: string; externalMessageId: string;
    direction: "INBOUND" | "OUTBOUND"; body: string; messageType: string; createdAt: Date; senderName: string | null;
    mediaUrl: string | null; fileName: string | null; metadata: Record<string, unknown>;
  }): Promise<boolean>;
  noteExists(tenantId: string, externalNoteId: string): Promise<boolean>;
  createNote(input: {
    tenantId: string; contactId: string; conversationId: string; body: string; authorName: string;
    authorUserId: string | null; externalNoteId: string; createdAt: Date;
  }): Promise<void>;
  tagConversation(tenantId: string, conversationId: string, tagId: string): Promise<void>;
  upsertHistoricalCustomer(input: { tenantId: string; importId: string; customer: GlassixCustomer; conversationId: string; contactId: string }): Promise<void>;
  completeSource(importId: string, state: GlassixState): Promise<void>;
}

export interface GlassixDeps {
  store: GlassixStore;
  decrypt: (blob: string) => Record<string, any>;
  /** Hands the bytes to the uploads owner; the stored "/api/uploads/..." path, or null. */
  storeAttachment: (bytes: Buffer, ext: string) => Promise<string | null>;
  now?: () => number;
  maxCalls?: number;
  maxMs?: number;
  /** In-process token cache, so a batch does not ask for a token every minute. */
  tokens?: Map<string, GlassixToken>;
}

export type GlassixStepResult =
  | { done: true }
  | { done: false; delayMs: number }
  | { failed: "auth_failed" | "no_api" | "workspace_not_found" | "not_found" };

const TOKENS = new Map<string, GlassixToken>();

export function emptyCounts(): GlassixCounts {
  return { tickets: 0, ticketsSkipped: 0, ticketsNotSupported: 0, conversations: 0, messages: 0, duplicates: 0, attachments: 0, attachmentsFailed: 0, notes: 0, contactsCreated: 0, contactsMatched: 0, tags: 0 };
}

/** The starting state for a new import. */
export function initialState(input: { workspace: string; credentials: string; monthsBack: number; now: Date }): GlassixState {
  const until = input.now;
  const since = new Date(until);
  since.setUTCMonth(since.getUTCMonth() - input.monthsBack);
  return {
    v: 1,
    workspace: input.workspace.toLowerCase(),
    credentials: input.credentials,
    monthsBack: input.monthsBack,
    since: since.toISOString(),
    until: until.toISOString(),
    windows: monthWindows(since, until),
    cursor: { window: 0, listed: false, next: null, pending: [], done: [], restarts: 0 },
    setup: { users: false, tags: false, canned: false },
    users: [],
    tagIds: {},
    cannedReplies: null,
    counts: emptyCounts(),
    consecutive429: 0,
    waitUntil: null,
    lastError: null,
    summary: null,
  };
}

/** 0-99 while copying: whole windows done plus the share of the current one. 100 only from completeSource. */
export function copyProgress(state: GlassixState): number {
  const total = state.windows.length;
  if (!total) return 99;
  const c = state.cursor;
  if (c.window >= total) return 99;
  const seen = c.done.length + c.pending.length + (c.listed ? (c.next ? 100 : 0) : 100);
  const inWindow = seen ? c.done.length / seen : 0;
  return Math.min(99, Math.floor(((c.window + inWindow) / total) * 100));
}

export function credentialsOf(state: GlassixState, decrypt: GlassixDeps["decrypt"]): GlassixCredentials {
  const c = decrypt(state.credentials);
  return { workspace: state.workspace, apiKey: String(c.apiKey ?? ""), apiSecret: String(c.apiSecret ?? ""), userName: String(c.userName ?? "") };
}

/** One batch. Saves after every ticket; the caller re-enqueues on done:false and hands on at done:true. */
export async function runGlassixFetch(args: { tenantId: string; importId: string }, deps: GlassixDeps): Promise<GlassixStepResult> {
  const { tenantId, importId } = args;
  const now = deps.now ?? Date.now;
  const tokens = deps.tokens ?? TOKENS;
  const loaded = await deps.store.loadState(tenantId, importId);
  if (!loaded) return { failed: "not_found" };
  const state = loaded.state;
  const client = new GlassixClient(credentialsOf(state, deps.decrypt), { token: tokens.get(importId) ?? null });
  const startedAt = now();
  const maxCalls = deps.maxCalls ?? GLASSIX_JOB_MAX_CALLS;
  const maxMs = deps.maxMs ?? GLASSIX_JOB_MAX_MS;
  const save = (patch?: { sourceProgress?: number; addMessages?: number }) => deps.store.saveState(importId, state, { sourceProgress: copyProgress(state), ...patch });

  try {
    await setup(state, client, deps, tenantId, () => save());
    while (client.calls < maxCalls && now() - startedAt < maxMs) {
      const c = state.cursor;
      if (c.window >= state.windows.length) {
        state.summary = summarize(state);
        state.waitUntil = null;
        await deps.store.completeSource(importId, state);
        return { done: true };
      }
      if (c.pending.length) {
        const ticketId = c.pending[0]!;
        const added = await importTicket(ticketId, state, client, deps, tenantId, importId);
        c.pending.shift();
        c.done.push(ticketId);
        state.consecutive429 = 0;
        state.waitUntil = null;
        await save({ addMessages: added });
        continue;
      }
      if (!c.listed) {
        const w = state.windows[c.window]!;
        let page;
        try {
          page = await client.listTickets(new Date(w.since), new Date(w.until));
        } catch (err) {
          // "Too many results" (400): the window is halved in place and listed again, down to an hour.
          if (!(err instanceof GlassixError) || err.code !== "too_many_results") throw err;
          const halves = splitWindow(w);
          if (!halves) throw err;
          state.windows.splice(c.window, 1, ...halves);
          await save();
          continue;
        }
        // A full page with no paging at all (a bare array) hides what is past it: halve the window instead.
        const halves = page.full ? splitWindow(w) : null;
        if (halves) {
          state.windows.splice(c.window, 1, ...halves);
          await save();
          continue;
        }
        enqueueTickets(c, page.tickets, state);
        c.listed = true;
        c.next = page.next;
        state.consecutive429 = 0;
        await save();
        continue;
      }
      if (c.next) {
        try {
          const page = await client.nextTickets(c.next);
          enqueueTickets(c, page.tickets, state);
          c.next = page.next;
        } catch (err) {
          if (!(err instanceof GlassixError) || err.code !== "link_expired") throw err;
          // Page links die after 24 hours (a slow Tier 1 window can outlive one). List the window again; tickets
          // already done are skipped by id, and the message keys make a repeat harmless anyway.
          c.next = null;
          if (c.restarts < MAX_WINDOW_RESTARTS) { c.restarts += 1; c.listed = false; }
        }
        state.consecutive429 = 0;
        await save();
        continue;
      }
      state.cursor = { window: c.window + 1, listed: false, next: null, pending: [], done: [], restarts: 0 };
      await save();
    }
    return { done: false, delayMs: 0 };
  } catch (err) {
    if (err instanceof GlassixError && err.code === "rate_limited") {
      state.consecutive429 += 1;
      const backoff = Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** Math.min(4, state.consecutive429 - 1));
      const delayMs = Math.min(MAX_BACKOFF_MS, Math.max(err.retryAfterMs ?? 0, state.consecutive429 > 2 ? backoff : 0, 1000));
      state.waitUntil = new Date(now() + delayMs).toISOString();
      await save();
      return { done: false, delayMs };
    }
    if (err instanceof GlassixError && (err.code === "auth_failed" || err.code === "no_api" || err.code === "workspace_not_found")) {
      state.lastError = err.code;
      await save();
      return { failed: err.code };
    }
    throw err;
  } finally {
    const t = client.currentToken();
    if (t) tokens.set(importId, t);
    else tokens.delete(importId);
  }
}

function enqueueTickets(c: GlassixState["cursor"], tickets: Array<Record<string, any>>, state: GlassixState): void {
  const seen = new Set([...c.done, ...c.pending]);
  for (const t of tickets) {
    const id = t?.id != null ? String(t.id) : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    // A Viber or Telegram ticket by its header (primaryProtocolType): never fetched (tickets/get is 1 a minute on Tier 1).
    if (unsupportedProtocol(t)) { state.counts.ticketsNotSupported = (state.counts.ticketsNotSupported ?? 0) + 1; c.done.push(id); continue; }
    c.pending.push(id);
  }
}

/** Users, tags and the canned-reply count, once per import, each step saved on its own. */
async function setup(state: GlassixState, client: GlassixClient, deps: GlassixDeps, tenantId: string, save: () => Promise<void>): Promise<void> {
  if (!state.setup.users) {
    const [glassix, ours] = await Promise.all([client.users(), deps.store.tenantUsers(tenantId)]);
    const byEmail = new Map(ours.map((u) => [u.email.toLowerCase(), u.id]));
    state.users = glassix
      .map((u) => ({ email: String(u.UserName ?? u.userName ?? u.email ?? "").trim().toLowerCase(), name: (u.fullName ?? u.name ?? null) as string | null }))
      .filter((u) => u.email.includes("@"))
      .slice(0, 500)
      .map((u) => ({ ...u, gotchaUserId: byEmail.get(u.email) ?? null }));
    state.setup.users = true;
    await save();
  }
  if (!state.setup.tags) {
    const tags = await client.tags();
    for (const t of tags.slice(0, 300)) {
      if ([t?.isDeleted, t?.deleted].some((v) => v === true || String(v ?? "").trim().toLowerCase() === "true")) continue;
      const name = String(t?.name ?? "").trim().slice(0, 50);
      if (!name) continue;
      const key = name.toLowerCase();
      if (state.tagIds[key]) continue;
      const tag = await deps.store.ensureTag(tenantId, name, nearestPaletteColor(t?.color));
      state.tagIds[key] = tag.id;
      if (tag.created) state.counts.tags += 1;
    }
    state.setup.tags = true;
    await save();
  }
  if (!state.setup.canned) {
    try {
      state.cannedReplies = (await client.cannedReplies()).length;
    } catch (err) {
      if (err instanceof GlassixError && err.code === "rate_limited") throw err;
      state.cannedReplies = null;
    }
    state.setup.canned = true;
    await save();
  }
}

/** One ticket into GOTCHA. Returns how many message rows it added. */
async function importTicket(
  ticketId: string,
  state: GlassixState,
  client: GlassixClient,
  deps: GlassixDeps,
  tenantId: string,
  importId: string,
): Promise<number> {
  let ticket: Record<string, any>;
  try {
    ticket = await client.getTicket(ticketId);
  } catch (err) {
    if (err instanceof GlassixError && err.code === "not_found") { state.counts.ticketsSkipped += 1; return 0; }
    throw err;
  }
  if (unsupportedProtocol(ticket)) { state.counts.ticketsNotSupported = (state.counts.ticketsNotSupported ?? 0) + 1; return 0; }
  const customer = customerOf(ticket);
  if (!customer) { state.counts.ticketsSkipped += 1; return 0; }

  const contact = await deps.store.resolveContact(tenantId, customer);
  if (contact.created) state.counts.contactsCreated += 1;
  else state.counts.contactsMatched += 1;
  const conversation = await deps.store.resolveConversation(tenantId, importId, customer);
  if (conversation.created) state.counts.conversations += 1;

  const userByEmail = new Map(state.users.map((u) => [u.email, u]));
  const owner = ownerEmail(ticket);
  const handledByUserId = owner ? userByEmail.get(owner)?.gotchaUserId ?? null : null;
  let added = 0;

  for (const item of itemsOf(ticket)) {
    const author = item.authorEmail ? userByEmail.get(item.authorEmail) : undefined;
    if (item.kind === "note") {
      const externalNoteId = `${ticketId}:${item.id}`;
      if (await deps.store.noteExists(tenantId, externalNoteId)) continue;
      const files = item.attachments.map((a) => a.fileName).filter(Boolean);
      await deps.store.createNote({
        tenantId,
        contactId: contact.id,
        conversationId: conversation.id,
        body: [item.text, ...files.map((f) => `[${f}]`)].filter(Boolean).join("\n").slice(0, 10_000),
        authorName: item.authorName ?? author?.name ?? "Glassix",
        authorUserId: author?.gotchaUserId ?? null,
        externalNoteId,
        createdAt: item.at,
      });
      state.counts.notes += 1;
      continue;
    }

    const base = `glassix:${ticketId}:${item.id}`;
    const metadata: Record<string, unknown> = {
      source: "glassix_import",
      glassixTicketId: ticketId,
      ...(handledByUserId ? { handledByUserId } : {}),
      ...(author?.gotchaUserId ? { authorUserId: author.gotchaUserId } : {}),
    };
    const common = {
      tenantId, importId, conversationId: conversation.id, channel: customer.channel, direction: item.direction,
      createdAt: item.at, senderName: item.direction === "OUTBOUND" ? item.authorName : null,
    };
    if (item.text) {
      const created = await deps.store.createMessage({ ...common, externalMessageId: base, body: item.text, messageType: "text", mediaUrl: null, fileName: null, metadata });
      if (created) { added += 1; state.counts.messages += 1; } else state.counts.duplicates += 1;
    }
    for (let i = 0; i < item.attachments.length; i++) {
      const a = item.attachments[i]!;
      const externalMessageId = `${base}:a${i}`;
      if (await deps.store.messageExists(tenantId, externalMessageId)) { state.counts.duplicates += 1; continue; }
      const got = await client.download(a.uri, GLASSIX_ATTACHMENT_MAX_BYTES);
      let mediaUrl: string | null = null;
      if ("bytes" in got) mediaUrl = await deps.storeAttachment(got.bytes, extFor(a.fileName, got.contentType || a.contentType)).catch(() => null);
      const contentType = ("bytes" in got && got.contentType) || a.contentType;
      if (mediaUrl) state.counts.attachments += 1;
      else state.counts.attachmentsFailed += 1;
      const created = await deps.store.createMessage({
        ...common,
        externalMessageId,
        body: a.fileName ?? "",
        messageType: messageTypeFor(contentType, a.fileName, a.type),
        mediaUrl,
        fileName: a.fileName,
        metadata: { ...metadata, ...(contentType ? { mimeType: contentType } : {}), ...(mediaUrl ? {} : { attachmentUnavailable: "skipped" in got ? got.skipped : "store_failed" }) },
      });
      if (created) { added += 1; state.counts.messages += 1; } else state.counts.duplicates += 1;
    }
  }

  for (const name of ticketTags(ticket)) {
    const key = name.toLowerCase();
    let tagId = state.tagIds[key];
    if (!tagId) {
      const tag = await deps.store.ensureTag(tenantId, name, nearestPaletteColor(null));
      tagId = tag.id;
      state.tagIds[key] = tagId;
      if (tag.created) state.counts.tags += 1;
    }
    await deps.store.tagConversation(tenantId, conversation.id, tagId);
  }

  await deps.store.upsertHistoricalCustomer({ tenantId, importId, customer, conversationId: conversation.id, contactId: contact.id });
  state.counts.tickets += 1;
  return added;
}

export function summarize(state: GlassixState): GlassixSummary {
  const c = state.counts;
  return {
    tickets: c.tickets,
    ticketsSkipped: c.ticketsSkipped,
    ticketsNotSupported: c.ticketsNotSupported ?? 0,
    conversations: c.conversations,
    messages: c.messages,
    attachments: c.attachments,
    attachmentsFailed: c.attachmentsFailed,
    notes: c.notes,
    contactsCreated: c.contactsCreated,
    contactsMatched: c.contactsMatched,
    tags: c.tags,
    users: state.users,
    cannedReplies: { count: state.cannedReplies, imported: false },
    manual: GLASSIX_MANUAL_ITEMS,
  };
}

/** The probe's token, handed to the first batch so it does not ask Glassix for another. */
export function primeGlassixToken(importId: string, token: GlassixToken | null): void {
  if (token) TOKENS.set(importId, token);
}
