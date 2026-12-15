/**
 * Tags (Omer's roadmap 2, 2026-12-06): a workspace's coloured labels on conversations and customers, like WhatsApp
 * Business labels. One contract for web and mobile (sent 2026-12-06).
 *
 * - A tag is never deleted: archived, it stays on what it marks (shown greyed) and is not applied again.
 * - Applying is one tag per call (add or remove), so two agents never overwrite each other's set.
 * - A customer tag is also written to the contact's legacy `tags` string list, which segments, broadcasts and the
 *   voice context still read.
 * - Every change is told to the tenant room (conversation:tags, contact:tags, tag:updated).
 */
import crypto from "crypto";
import { prisma, writeAudit } from "@chatcenter/shared";
import { getIO } from "../lib/socket";

export const TAG_PALETTE = ["#2563EB", "#15803D", "#DC2626", "#B45309", "#7C3AED", "#DB2777", "#0E7490", "#4D7C0F", "#C2410C", "#4F46E5", "#0F766E", "#9333EA"] as const;
export const TAG_NAME_MAX = 40;
export const TAGS_PER_WORKSPACE = 200;
export const TAGS_PER_ITEM = 20;
const KINDS = { conversation: "CONVERSATION", customer: "CUSTOMER", both: "BOTH" } as const;
type KindIn = keyof typeof KINDS;

export class TagError extends Error {
  constructor(public code: string, public status = 400, public data?: unknown) { super(code); }
}

export interface TagDto { id: string; name: string; color: string; kind: KindIn; archived: boolean }
export interface TagRef { id: string; name: string; color: string; archived: boolean }

/** lower(trim(name)), the uniqueness key. Pure. */
export const nameKeyOf = (name: string): string => name.trim().toLowerCase();

/** The default colour for a name: the same as the migration's backfill (md5 of the key, first 32 bits, mod 12). Pure. */
export function defaultColor(name: string): string {
  const h = crypto.createHash("md5").update(nameKeyOf(name)).digest("hex");
  return TAG_PALETTE[parseInt(h.slice(0, 8), 16) % TAG_PALETTE.length]!;
}

const kindOut = (k: string): KindIn => (k === "CONVERSATION" ? "conversation" : k === "CUSTOMER" ? "customer" : "both");
export const toDto = (t: { id: string; name: string; color: string; kind: string; archivedAt: Date | null }): TagDto =>
  ({ id: t.id, name: t.name, color: t.color, kind: kindOut(t.kind), archived: !!t.archivedAt });
export const toRef = (t: { id: string; name: string; color: string; archivedAt: Date | null }): TagRef =>
  ({ id: t.id, name: t.name, color: t.color, archived: !!t.archivedAt });

function cleanName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) throw new TagError("NAME_REQUIRED");
  if (name.length > TAG_NAME_MAX) throw new TagError("NAME_TOO_LONG");
  return name;
}
function cleanColor(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(raw)) throw new TagError("COLOR_INVALID");
  return raw.toUpperCase();
}
function cleanKind(raw: unknown): (typeof KINDS)[KindIn] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const k = KINDS[String(raw).toLowerCase() as KindIn];
  if (!k) throw new TagError("KIND_INVALID");
  return k;
}

/** Every frame carries its tenantId: the fe2 socket transport drops a frame without a matching one. */
function emit(tenantId: string, event: string, payload: Record<string, unknown>): void {
  try { getIO()?.to(`tenant:${tenantId}`).emit(event, { tenantId, ...payload }); } catch { /* socket not ready */ }
}

const TAG_SELECT = { id: true, name: true, color: true, kind: true, archivedAt: true } as const;

// ─── the workspace's tags ─────────────────────────────────

export async function listTags(tenantId: string, opts: { kind?: string; includeArchived?: boolean } = {}): Promise<TagDto[]> {
  const kind = opts.kind === "conversation" ? "CONVERSATION" : opts.kind === "customer" ? "CUSTOMER" : null;
  const rows = await prisma.tag.findMany({
    where: { tenantId, ...(opts.includeArchived ? {} : { archivedAt: null }), ...(kind ? { kind: { in: [kind, "BOTH"] } } : {}) },
    select: TAG_SELECT,
    orderBy: { nameKey: "asc" },
  });
  return rows.map(toDto);
}

export async function createTag(tenantId: string, actorId: string, input: { name?: unknown; color?: unknown; kind?: unknown }): Promise<TagDto> {
  const name = cleanName(input.name);
  const color = cleanColor(input.color) ?? defaultColor(name);
  const kind = cleanKind(input.kind) ?? "BOTH";
  const key = nameKeyOf(name);
  const existing = await prisma.tag.findFirst({ where: { tenantId, nameKey: key }, select: TAG_SELECT });
  if (existing) throw new TagError("TAG_EXISTS", 409, toDto(existing));
  if ((await prisma.tag.count({ where: { tenantId } })) >= TAGS_PER_WORKSPACE) throw new TagError("TAG_LIMIT", 409);
  let row;
  try {
    row = await prisma.tag.create({ data: { tenantId, name, nameKey: key, color, kind, createdBy: actorId }, select: TAG_SELECT });
  } catch (err: any) {
    // Two people creating the same name at once: the second gets the first's tag.
    if (err?.code === "P2002") {
      const won = await prisma.tag.findFirst({ where: { tenantId, nameKey: key }, select: TAG_SELECT });
      if (won) throw new TagError("TAG_EXISTS", 409, toDto(won));
    }
    throw err;
  }
  const dto = toDto(row);
  emit(tenantId, "tag:updated", { tag: dto });
  await writeAudit({ tenantId, actorType: "user", actorId, action: "tag.created", targetType: "tag", targetId: dto.id, metadata: { name, color, kind } });
  return dto;
}

export async function updateTag(tenantId: string, actorId: string, id: string, input: { name?: unknown; color?: unknown; archived?: unknown }): Promise<TagDto> {
  const tag = await prisma.tag.findFirst({ where: { id, tenantId }, select: TAG_SELECT });
  if (!tag) throw new TagError("TAG_NOT_FOUND", 404);
  const data: Record<string, unknown> = {};
  if (input.name !== undefined) {
    const name = cleanName(input.name);
    const key = nameKeyOf(name);
    const clash = await prisma.tag.findFirst({ where: { tenantId, nameKey: key, NOT: { id } }, select: TAG_SELECT });
    if (clash) throw new TagError("TAG_EXISTS", 409, toDto(clash));
    data.name = name; data.nameKey = key;
  }
  if (input.color !== undefined) {
    const color = cleanColor(input.color);
    if (!color) throw new TagError("COLOR_INVALID");
    data.color = color;
  }
  if (input.archived !== undefined) {
    if (typeof input.archived !== "boolean") throw new TagError("ARCHIVED_INVALID");
    data.archivedAt = input.archived ? (tag.archivedAt ?? new Date()) : null;
  }
  const row = Object.keys(data).length ? await prisma.tag.update({ where: { id }, data, select: TAG_SELECT }) : tag;
  const dto = toDto(row);
  emit(tenantId, "tag:updated", { tag: dto });
  await writeAudit({ tenantId, actorType: "user", actorId, action: "tag.updated", targetType: "tag", targetId: id, metadata: { before: toDto(tag), after: dto } });
  return dto;
}

// ─── on conversations and customers ───────────────────────

type Target = "conversation" | "contact";

async function usableTag(tenantId: string, tagId: string, target: Target, adding: boolean) {
  const tag = await prisma.tag.findFirst({ where: { id: tagId, tenantId }, select: TAG_SELECT });
  if (!tag) throw new TagError("TAG_NOT_FOUND", 404);
  if (adding) {
    if (tag.archivedAt) throw new TagError("TAG_ARCHIVED", 409);
    if ((target === "conversation" && tag.kind === "CUSTOMER") || (target === "contact" && tag.kind === "CONVERSATION")) {
      throw new TagError("TAG_KIND_MISMATCH", 409);
    }
  }
  return tag;
}

export async function conversationTagRefs(tenantId: string, ids: string[]): Promise<Map<string, TagRef[]>> {
  const out = new Map<string, TagRef[]>();
  if (!ids.length) return out;
  const rows = await prisma.conversationTag.findMany({
    where: { tenantId, conversationId: { in: ids } },
    select: { conversationId: true, tag: { select: { id: true, name: true, color: true, archivedAt: true, nameKey: true } } },
  });
  for (const r of rows.sort((a, b) => a.tag.nameKey.localeCompare(b.tag.nameKey))) {
    const list = out.get(r.conversationId) ?? [];
    list.push(toRef(r.tag));
    out.set(r.conversationId, list);
  }
  return out;
}

export async function contactTagRefs(tenantId: string, ids: string[]): Promise<Map<string, TagRef[]>> {
  const out = new Map<string, TagRef[]>();
  if (!ids.length) return out;
  const rows = await prisma.contactTag.findMany({
    where: { tenantId, contactId: { in: ids } },
    select: { contactId: true, tag: { select: { id: true, name: true, color: true, archivedAt: true, nameKey: true } } },
  });
  for (const r of rows.sort((a, b) => a.tag.nameKey.localeCompare(b.tag.nameKey))) {
    const list = out.get(r.contactId) ?? [];
    list.push(toRef(r.tag));
    out.set(r.contactId, list);
  }
  return out;
}

/** The contact's legacy string list with this name added or removed (case-insensitive). Pure. */
export function legacyTags(current: unknown, name: string, add: boolean): string[] {
  const list = Array.isArray(current) ? current.map(String) : [];
  const key = nameKeyOf(name);
  const without = list.filter((t) => nameKeyOf(t) !== key);
  return add ? [...without, name] : without;
}

export async function setConversationTag(tenantId: string, actorId: string, conversationId: string, tagId: string, add: boolean, actorType: "user" | "ai" = "user"): Promise<TagRef[]> {
  const conv = await prisma.conversation.findFirst({ where: { id: conversationId, tenantId }, select: { id: true } });
  if (!conv) throw new TagError("CONVERSATION_NOT_FOUND", 404);
  const tag = await usableTag(tenantId, tagId, "conversation", add);
  const has = await prisma.conversationTag.findUnique({ where: { conversationId_tagId: { conversationId, tagId } } });
  if (add && !has) {
    if ((await prisma.conversationTag.count({ where: { conversationId } })) >= TAGS_PER_ITEM) throw new TagError("TOO_MANY_TAGS", 409);
    await prisma.conversationTag.create({ data: { conversationId, tagId, tenantId, addedBy: actorId } }).catch((err: any) => {
      if (err?.code !== "P2002") throw err; // the same tag added twice at once: one row, no error
    });
  } else if (!add && has) {
    await prisma.conversationTag.deleteMany({ where: { conversationId, tagId } });
  }
  const tags = (await conversationTagRefs(tenantId, [conversationId])).get(conversationId) ?? [];
  if (add !== !!has) {
    emit(tenantId, "conversation:tags", { conversationId, tags });
    await writeAudit({ tenantId, actorType, actorId, action: add ? "conversation.tag_added" : "conversation.tag_removed", targetType: "conversation", targetId: conversationId, metadata: { tagId, name: tag.name } });
  }
  return tags;
}

export async function setContactTag(tenantId: string, actorId: string, contactId: string, tagId: string, add: boolean): Promise<TagRef[]> {
  const contact = await prisma.contact.findFirst({ where: { id: contactId, tenantId }, select: { id: true, tags: true } });
  if (!contact) throw new TagError("CONTACT_NOT_FOUND", 404);
  const tag = await usableTag(tenantId, tagId, "contact", add);
  const has = await prisma.contactTag.findUnique({ where: { contactId_tagId: { contactId, tagId } } });
  if (add && !has) {
    if ((await prisma.contactTag.count({ where: { contactId } })) >= TAGS_PER_ITEM) throw new TagError("TOO_MANY_TAGS", 409);
    await prisma.contactTag.create({ data: { contactId, tagId, tenantId, addedBy: actorId } }).catch((err: any) => {
      if (err?.code !== "P2002") throw err;
    });
  } else if (!add && has) {
    await prisma.contactTag.deleteMany({ where: { contactId, tagId } });
  }
  if (add !== !!has) {
    // Segments and broadcasts still read the string list.
    await prisma.contact.update({ where: { id: contactId }, data: { tags: legacyTags(contact.tags, tag.name, add) as any } });
  }
  const tags = (await contactTagRefs(tenantId, [contactId])).get(contactId) ?? [];
  if (add !== !!has) {
    emit(tenantId, "contact:tags", { contactId, tags });
    await writeAudit({ tenantId, actorType: "user", actorId, action: add ? "contact.tag_added" : "contact.tag_removed", targetType: "contact", targetId: contactId, metadata: { tagId, name: tag.name } });
  }
  return tags;
}

/** The list filter: any (default) or all of these tags. Pure. */
export function tagWhere(tagIds: string[] | undefined, mode: "any" | "all" | undefined): object[] {
  const ids = [...new Set((tagIds ?? []).filter((x) => typeof x === "string" && x.length > 0 && x.length <= 64))].slice(0, TAGS_PER_ITEM);
  if (!ids.length) return [];
  if (mode === "all") return ids.map((tagId) => ({ tags: { some: { tagId } } }));
  return [{ tags: { some: { tagId: { in: ids } } } }];
}

/** "a,b" or ["a","b"] from a query string. Pure. */
export function parseTagIds(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((x) => String(x).split(",")).map((x) => x.trim()).filter(Boolean);
  return parts.length ? parts : undefined;
}

// ─── the AI employee's tag (2026-12-15) ───────────────────

/** Who an AI tag is added by (conversation_tags.added_by; the customer card reads it as an AI tag). */
export const AI_TAG_ACTOR = "ai_agent";

/** The names of the workspace's tags a conversation can take now: not archived, not customer-only. Sorted. */
export async function conversationTagNames(tenantId: string, db: any = prisma): Promise<string[]> {
  const rows = await db.tag.findMany({ where: { tenantId, archivedAt: null, kind: { not: "CUSTOMER" } }, select: { name: true } });
  return rows.map((r: { name: string }) => r.name).sort((a: string, b: string) => a.localeCompare(b));
}

export type AiTagOutcome = "added" | "already" | "unknown" | "archived" | "customer_only" | "too_many" | "no_conversation";

/**
 * The AI employee adds one of the workspace's EXISTING conversation tags, by its exact name. It never creates one: a
 * name the workspace does not have is a no-op ("unknown"), as is an archived or customer-only tag.
 */
export async function addAiConversationTag(tenantId: string, conversationId: string, name: string, db: any = prisma): Promise<{ outcome: AiTagOutcome; tags?: TagRef[] }> {
  const wanted = String(name ?? "").trim();
  if (!wanted) return { outcome: "unknown" };
  const tag = await db.tag.findFirst({ where: { tenantId, name: wanted }, select: TAG_SELECT });
  if (!tag) return { outcome: "unknown" };
  if (tag.archivedAt) return { outcome: "archived" };
  if (tag.kind === "CUSTOMER") return { outcome: "customer_only" };
  const had = await db.conversationTag.findUnique({ where: { conversationId_tagId: { conversationId, tagId: tag.id } } }).catch(() => null);
  try {
    const tags = await setConversationTag(tenantId, AI_TAG_ACTOR, conversationId, tag.id, true, "ai");
    return { outcome: had ? "already" : "added", tags };
  } catch (err: any) {
    if (err instanceof TagError && err.code === "TOO_MANY_TAGS") return { outcome: "too_many" };
    if (err instanceof TagError && err.code === "CONVERSATION_NOT_FOUND") return { outcome: "no_conversation" };
    throw err;
  }
}
