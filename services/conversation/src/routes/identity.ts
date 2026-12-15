import { Router, Request, Response } from "express";
import { prisma, authenticate, resolveTenant, requireActiveTenant, requirePermissionOrRole, linkContacts, unlinkContacts, IDENTITY_LINK, pairKey } from "@chatcenter/shared";
import { personCallClauses } from "../lib/person-calls";
import { contactLabel } from "../lib/contact-label";
import { evidenceFor } from "../lib/link-evidence";
import { visibilityClause } from "../lib/conversation-visibility";
import { situationOf } from "../lib/situation";
import { NOT_SAME, notSameKey, marksNaming } from "../lib/not-same";
import { activityLabelKey } from "@chatcenter/shared/src/lib/ai-activity-labels";
import { projectAction, summaryState, bareTool, teamQuestionAction, handoverAction, tagAction, cardAction, dedupeHandovers, type ConversationAction } from "../lib/conversation-actions";

const router = Router();

/** The signed-in viewer, in the shape the visibility rule takes. */
const viewerOfReq = (req: Request) => ({
  userId: (req as any).user?.userId as string,
  role: (req as any).user?.role as string | undefined,
  departmentId: (req as any).user?.departmentId as string | undefined,
});
router.use(authenticate, resolveTenant, requireActiveTenant());

// ─── "These two are not the same person" (design 04) ─────────────────
//
// One TenantSetting row per pair (no migration): key
// identity:not-same:<a>:<b>, ids sorted, unique per workspace, so marking is
// idempotent and two marks cannot race. Not an IdentityLinkSuggestion: those
// need an identifier (EMAIL / PHONE) and count against a contact's
// link-rate limit. v2 reads the list so it never suggests the pair again; a
// later merge of the pair clears the mark.

router.get("/not-same", requirePermissionOrRole("crm:contacts:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const rows = await prisma.tenantSetting.findMany({ where: { tenantId, key: { startsWith: NOT_SAME } }, select: { key: true, value: true } });
    // Only pairs whose two customers still exist, unmerged: a dead id is never returned, and its mark goes.
    const ids = [...new Set(rows.flatMap((r) => ((r.value as any)?.contactIds ?? []) as string[]))];
    const alive = new Set((ids.length ? await prisma.contact.findMany({ where: { tenantId, id: { in: ids }, mergedIntoId: null }, select: { id: true } }) : []).map((c) => c.id));
    const live = rows.filter((r) => { const p = ((r.value as any)?.contactIds ?? []) as string[]; return p.length === 2 && p.every((id) => alive.has(id)); });
    const stale = rows.filter((r) => !live.includes(r)).map((r) => r.key);
    if (stale.length) await prisma.tenantSetting.deleteMany({ where: { tenantId, key: { in: stale } } }).catch(() => undefined);
    return res.json({ data: live.map((r) => r.value) });
  } catch (err) {
    console.error("not-same list error:", err);
    return res.status(500).json({ error: "Failed to list" });
  }
});

/*
 * LINKS AND SUGGESTIONS (2026-10-11). Strong evidence links two contacts as one
 * person automatically; weak evidence becomes a suggestion here for a person to
 * decide. Every automatic link can be undone exactly. Records live in the
 * shared lib/identity-links store (TenantSetting "identity:link:<a>:<b>"); the
 * older PENDING rows the AI's /link wrote (identity_link_suggestions) are
 * listed beside them, so nothing already found stays invisible.
 */
function pairOf(body: any): [string, string] | null {
  const ids = Array.isArray(body?.contactIds) ? [...new Set((body.contactIds as unknown[]).map(String).filter(Boolean))] : [];
  return ids.length === 2 ? [ids[0]!, ids[1]!] : null;
}

router.get("/suggestions", requirePermissionOrRole("crm:contacts:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const status = req.query.status === "APPLIED" ? "APPLIED" : "PENDING";
    const [links, legacy, notSame] = await Promise.all([
      prisma.tenantSetting.findMany({ where: { tenantId, key: { startsWith: IDENTITY_LINK } }, select: { key: true, value: true } }),
      status === "PENDING"
        ? prisma.identityLinkSuggestion.findMany({ where: { tenantId, status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 200 })
        : Promise.resolve([] as any[]),
      prisma.tenantSetting.findMany({ where: { tenantId, key: { startsWith: NOT_SAME } }, select: { key: true } }),
    ]);
    const notSameKeys = new Set(notSame.map((r) => r.key));
    type Item = { id: string; source: "link" | "legacy"; contactIds: [string, string]; signal: string; fromSignal?: string | null; identifier: any; status: string; at: string };
    const items: Item[] = [];
    for (const r of links) {
      const v = r.value as any;
      if (v?.status === status && Array.isArray(v.contactIds)) items.push({ id: r.key, source: "link", contactIds: v.contactIds, signal: v.signal, fromSignal: v.fromSignal ?? null, identifier: v.identifier ?? null, status: v.status, at: v.at });
    }
    for (const s of legacy) {
      // A row the AI wrote against the same contact (a conflicting value on one
      // customer) is not a pair of people.
      if (s.sourceContactId === s.targetContactId) continue;
      items.push({ id: s.id, source: "legacy", contactIds: [s.sourceContactId, s.targetContactId], signal: "ai_extracted_identifier", identifier: { type: s.identifierType, value: s.identifierValue }, status: "PENDING", at: s.createdAt.toISOString() });
    }
    const ids = [...new Set(items.flatMap((i) => i.contactIds))];
    const contacts = ids.length ? await prisma.contact.findMany({ where: { tenantId, id: { in: ids }, mergedIntoId: null }, select: { id: true, displayName: true, phone: true, email: true, externalId: true, channel: true, personId: true } }) : [];
    const byId = new Map(contacts.map((c) => [c.id, c]));
    const data = items
      .filter((i) => i.contactIds.every((id) => byId.has(id)))
      // A pair a person marked "not the same" is not suggested again; and a
      // PENDING pair that is already one person needs no decision.
      .filter((i) => status === "APPLIED" || !notSameKeys.has(notSameKey(i.contactIds[0], i.contactIds[1])))
      .filter((i) => status === "APPLIED" || !(byId.get(i.contactIds[0])!.personId && byId.get(i.contactIds[0])!.personId === byId.get(i.contactIds[1])!.personId))
      // `contactId` + `channel` per side, for an icon and a link; `evidence`
      // says why the pair is here (a masked identifier, the two names, or the
      // Shopify customer that proved it).
      .map((i) => {
        const pair = i.contactIds.map((id) => byId.get(id)!) as [any, any];
        return {
          ...i,
          contacts: pair.map((c) => ({ id: c.id, contactId: c.id, label: contactLabel(c), channel: c.channel })),
          evidence: evidenceFor(i, pair),
        };
      });
    res.setHeader("Cache-Control", "private, no-store");
    return res.json({ data });
  } catch (err) {
    console.error("identity suggestions error:", err);
    return res.status(500).json({ error: "Failed to list suggestions" });
  }
});

router.post("/suggestions/accept", requirePermissionOrRole("crm:contacts:update", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const pair = pairOf(req.body);
    if (!pair) return res.status(400).json({ error: "contactIds must be two different customers", code: "TWO_CONTACTS_REQUIRED" });
    const by = (req as any).user?.userId ?? "user";
    // What the accepted suggestion rested on stays on the link as its evidence.
    const [pending, legacy] = await Promise.all([
      prisma.tenantSetting.findFirst({ where: { tenantId, key: pairKey(IDENTITY_LINK, pair[0], pair[1]), value: { path: ["status"], equals: "PENDING" } }, select: { value: true } }),
      prisma.identityLinkSuggestion.findFirst({
        where: { tenantId, status: "PENDING", OR: [{ sourceContactId: pair[0], targetContactId: pair[1] }, { sourceContactId: pair[1], targetContactId: pair[0] }] },
        select: { identifierType: true, identifierValue: true },
      }),
    ]);
    const pv = pending?.value as any;
    const fromSignal = pv?.signal ?? (legacy ? "ai_extracted_identifier" : undefined);
    const identifier = pv?.identifier ?? (legacy ? { type: String(legacy.identifierType).toLowerCase(), value: legacy.identifierValue } : null);
    // A person decided, so a pending record is replaced by the applied one.
    await prisma.tenantSetting.deleteMany({ where: { tenantId, key: pairKey(IDENTITY_LINK, pair[0], pair[1]), value: { path: ["status"], equals: "PENDING" } } });
    const outcome = await linkContacts({ tenantId, sourceContactId: pair[0], targetContactId: pair[1], signal: "accepted_suggestion", fromSignal, identifier, by });
    if (outcome === "missing") return res.status(404).json({ error: "Contact not found", code: "CONTACT_NOT_FOUND" });
    if (outcome === "not_same" || outcome === "rejected_before") return res.status(409).json({ error: "Marked as not the same person", code: "NOT_SAME" });
    await prisma.identityLinkSuggestion.updateMany({
      where: { tenantId, status: "PENDING", OR: [{ sourceContactId: pair[0], targetContactId: pair[1] }, { sourceContactId: pair[1], targetContactId: pair[0] }] },
      data: { status: "APPLIED", decidedAt: new Date(), decidedBy: by },
    });
    return res.json({ data: { outcome } });
  } catch (err) {
    console.error("identity accept error:", err);
    return res.status(500).json({ error: "Failed to link" });
  }
});

router.post("/unlink", requirePermissionOrRole("crm:contacts:update", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const pair = pairOf(req.body);
    if (!pair) return res.status(400).json({ error: "contactIds must be two different customers", code: "TWO_CONTACTS_REQUIRED" });
    const outcome = await unlinkContacts({ tenantId, contactIds: pair, by: (req as any).user?.userId ?? "user" });
    if (outcome === "not_linked") return res.status(404).json({ error: "These two were not linked automatically", code: "NOT_LINKED" });
    return res.json({ data: { outcome } });
  } catch (err) {
    console.error("identity unlink error:", err);
    return res.status(500).json({ error: "Failed to unlink" });
  }
});

/**
 * Who this customer is linked to, and how (D1, 2026-10-12): for the card's
 * per-link "unlink". Every other contact on the same person, each with the
 * link record that joined it and the exact pair POST /unlink takes. A contact
 * on the person without an undoable record (a manual merge, an older capture)
 * is listed with unlink null, never a button that would answer 404.
 */
router.get("/links/:contactId", requirePermissionOrRole("crm:contacts:read", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const contactId = String(req.params.contactId);
    const select = { id: true, displayName: true, phone: true, email: true, externalId: true, channel: true, personId: true } as const;
    const me = await prisma.contact.findFirst({ where: { tenantId, id: contactId, mergedIntoId: null }, select });
    if (!me) return res.status(404).json({ error: "Contact not found", code: "CONTACT_NOT_FOUND" });
    res.setHeader("Cache-Control", "private, no-store");
    if (!me.personId) return res.json({ data: { personId: null, linked: [] } });

    const others = await prisma.contact.findMany({ where: { tenantId, personId: me.personId, mergedIntoId: null, id: { not: me.id } }, select });
    const group = new Map([me, ...others].map((c) => [c.id, c]));
    const records = (await prisma.tenantSetting.findMany({ where: { tenantId, key: { startsWith: IDENTITY_LINK } }, select: { key: true, value: true } }))
      .map((r) => ({ id: r.key, v: r.value as any }))
      .filter((r) => r.v?.status === "APPLIED" && Array.isArray(r.v.contactIds) && r.v.contactIds.every((id: string) => group.has(id)));

    const linked = others.map((c) => {
      const touching = records.filter((r) => r.v.contactIds.includes(c.id));
      // The record straight between the two first; else the one that brought
      // this contact onto the person through someone else.
      const rec = touching.find((r) => r.v.contactIds.includes(me.id)) ?? touching[0] ?? null;
      const pair = rec ? (rec.v.contactIds as [string, string]) : null;
      return {
        contactId: c.id,
        label: contactLabel(c),
        channel: c.channel,
        link: rec
          ? {
              id: rec.id,
              contactIds: pair,
              signal: rec.v.signal,
              fromSignal: rec.v.fromSignal ?? null,
              automatic: String(rec.v.by ?? "").startsWith("auto:"),
              at: rec.v.at ?? null,
              by: rec.v.by ?? null,
              direct: pair!.includes(me.id),
              evidence: evidenceFor(rec.v, pair!.map((id) => group.get(id)!) as [any, any]),
            }
          : null,
        // The body for POST /api/identity/unlink, when the link can be undone.
        unlink: rec && rec.v.previousPersonIds ? { contactIds: pair } : null,
      };
    });
    return res.json({ data: { personId: me.personId, linked } });
  } catch (err) {
    console.error("identity links error:", err);
    return res.status(500).json({ error: "Failed to list links" });
  }
});

router.post("/not-same", requirePermissionOrRole("crm:contacts:update", "ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const ids = Array.isArray(req.body?.contactIds) ? [...new Set((req.body.contactIds as unknown[]).map(String).filter(Boolean))] : [];
    if (ids.length !== 2) return res.status(400).json({ error: "contactIds must be two different customers", code: "TWO_CONTACTS_REQUIRED" });
    const contacts = await prisma.contact.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, personId: true } });
    if (contacts.length !== 2) return res.status(404).json({ error: "Contact not found", code: "CONTACT_NOT_FOUND" });
    if (contacts[0]!.personId && contacts[0]!.personId === contacts[1]!.personId) {
      return res.status(409).json({ error: "These are already linked as one person", code: "ALREADY_SAME_PERSON" });
    }
    const [x, y] = [...ids].sort();
    const value = { contactIds: [x, y], markedAt: new Date().toISOString(), markedBy: (req as any).user?.userId ?? null };
    const key = notSameKey(x!, y!);
    // Idempotent: a second mark keeps the first one's time and author.
    const row = await prisma.tenantSetting.upsert({
      where: { tenantId_key: { tenantId, key } },
      create: { tenantId, key, value: value as any, updatedBy: value.markedBy },
      update: {},
      select: { value: true },
    });
    return res.json({ data: row.value });
  } catch (err) {
    console.error("not-same mark error:", err);
    return res.status(500).json({ error: "Failed to mark" });
  }
});

// POST /resolve - find existing contact by email/phone or heuristic metadata match
router.post("/resolve", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const { email, phone, metadata, channel, externalId, displayName } = req.body ?? {};

    if (!email && !phone && !externalId && !(metadata && Object.keys(metadata).length)) {
      return res.status(400).json({ error: "At least one of email, phone, externalId, or metadata is required" });
    }

    // Strict match: email or phone
    const orClauses: any[] = [];
    if (email) orClauses.push({ email });
    if (phone) orClauses.push({ phone });
    if (externalId && channel) orClauses.push({ channel, externalId });

    // Exclude soft-merged rows from match candidates so /resolve never
    // hands back a ghost that's been merged into another contact.
    let contact = orClauses.length
      ? await prisma.contact.findFirst({
          where: { tenantId, mergedIntoId: null, OR: orClauses },
        })
      : null;

    // Heuristic match: metadata keys overlap
    if (!contact && metadata && typeof metadata === "object") {
      const candidates = await prisma.contact.findMany({
        where: { tenantId, mergedIntoId: null, metadata: { not: null as any } },
        take: 50,
        orderBy: { lastInteractionAt: "desc" },
      });
      contact =
        candidates.find((c) => {
          const m = (c.metadata as Record<string, unknown>) || {};
          return Object.entries(metadata as Record<string, unknown>).some(
            ([k, v]) => m[k] !== undefined && m[k] === v,
          );
        }) || null;
    }

    if (!contact) {
      if (!channel || !externalId) {
        return res.json({ matched: false, contact: null });
      }
      // Race-safe create: the unique index (tenantId, channel, externalId)
      // gives us a concurrency guarantee. If two concurrent callers both
      // miss the initial findFirst, the second create throws P2002 and we
      // re-read the row the winner inserted. Returning { matched: true }
      // for the loser keeps the caller idempotent.
      try {
        contact = await prisma.contact.create({
          data: {
            tenantId,
            channel,
            externalId,
            email: email ?? null,
            phone: phone ?? null,
            displayName: displayName ?? null,
            metadata: metadata ?? undefined,
          },
        });
        return res.json({ matched: false, created: true, contact });
      } catch (e: any) {
        if (e?.code === "P2002") {
          contact = await prisma.contact.findFirst({
            where: { tenantId, channel, externalId },
          });
          if (contact) return res.json({ matched: true, raced: true, contact });
        }
        throw e;
      }
    }

    return res.json({ matched: true, contact });
  } catch (err) {
    console.error("identity.resolve error:", err);
    return res.status(500).json({ error: "Failed to resolve identity" });
  }
});

// POST /merge - merge source contact into target contact
router.post("/merge", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const { targetId, sourceId } = req.body ?? {};
    if (!targetId || !sourceId || targetId === sourceId) {
      return res.status(400).json({ error: "targetId and sourceId required and must differ" });
    }

    const [target, source] = await Promise.all([
      prisma.contact.findFirst({ where: { id: targetId, tenantId } }),
      prisma.contact.findFirst({ where: { id: sourceId, tenantId } }),
    ]);
    if (!target || !source) return res.status(404).json({ error: "Contact not found" });
    if (source.mergedIntoId) {
      return res
        .status(409)
        .json({ error: "source contact is already merged", mergedIntoId: source.mergedIntoId });
    }
    if (target.mergedIntoId) {
      return res
        .status(409)
        .json({ error: "target contact is itself merged", mergedIntoId: target.mergedIntoId });
    }

    const targetMeta = (target.metadata as Record<string, unknown>) || {};
    const sourceMeta = (source.metadata as Record<string, unknown>) || {};
    // Preserve source (channel, externalId) so timeline can still find its
    // conversations after the source contact row is deleted.
    const existingAliases = Array.isArray((targetMeta as any).aliases)
      ? ((targetMeta as any).aliases as Array<{ channel: string; externalId: string }>)
      : [];
    const sourceAliases = Array.isArray((sourceMeta as any).aliases)
      ? ((sourceMeta as any).aliases as Array<{ channel: string; externalId: string }>)
      : [];
    const mergedAliases = [
      ...existingAliases,
      ...sourceAliases,
      { channel: source.channel as string, externalId: source.externalId },
    ].filter(
      (a, i, arr) =>
        arr.findIndex((x) => x.channel === a.channel && x.externalId === a.externalId) === i,
    );
    const mergedMetadata = {
      ...sourceMeta,
      ...targetMeta,
      aliases: mergedAliases,
    };
    const mergedTags = Array.from(
      new Set([
        ...((target.tags as string[]) || []),
        ...((source.tags as string[]) || []),
      ]),
    );

    // SOFT MERGE: previously we hard-deleted the source row here. That
    // created "ghost contacts" - the next inbound message on the merged
    // channel would miss the direct (tenantId, channel, externalId)
    // lookup and create a brand-new row, silently defeating the merge.
    //
    // Now we keep the source row and set `mergedIntoId` on it. Callers
    // that use resolveContactByChannelId() transparently route to the
    // target. broadcastRecipients still move to the target so audience
    // lists stay accurate.
    //
    // If target has no personId, propagate to source; if target has
    // one, use it. Either way the two rows share a personId afterwards.
    const { randomUUID } = await import("crypto");
    const sharedPersonId = target.personId ?? source.personId ?? `person_${randomUUID()}`;

    const result = await prisma.$transaction(async (tx) => {
      await tx.broadcastRecipient.updateMany({
        where: { contactId: sourceId },
        data: { contactId: targetId },
      });
      const updated = await tx.contact.update({
        where: { id: targetId },
        data: {
          email: target.email ?? source.email,
          phone: target.phone ?? source.phone,
          displayName: target.displayName ?? source.displayName,
          avatarUrl: target.avatarUrl ?? source.avatarUrl,
          metadata: mergedMetadata as any,
          tags: mergedTags as any,
          personId: sharedPersonId,
          lastInteractionAt:
            target.lastInteractionAt && source.lastInteractionAt
              ? target.lastInteractionAt > source.lastInteractionAt
                ? target.lastInteractionAt
                : source.lastInteractionAt
              : target.lastInteractionAt ?? source.lastInteractionAt,
        },
      });
      await tx.contact.update({
        where: { id: sourceId },
        data: {
          mergedIntoId: targetId,
          personId: sharedPersonId,
        },
      });
      return updated;
    });

    // Merged after all: the pair is no longer "not the same person", and the
    // merged-away customer's other marks go with it.
    await Promise.resolve()
      .then(() => prisma.tenantSetting.deleteMany({ where: { OR: [{ tenantId, key: notSameKey(targetId, sourceId) }, marksNaming(tenantId, [sourceId])] } }))
      .catch((err) => console.warn("[identity] not-same cleanup after merge failed:", err?.message));
    return res.json({ merged: true, contact: result });
  } catch (err: any) {
    // P2025 = record not found (source already merged by a concurrent caller)
    if (err?.code === "P2025") {
      return res.status(409).json({ error: "merge conflict: source already removed" });
    }
    console.error("identity.merge error:", err);
    return res.status(500).json({ error: "Failed to merge identities" });
  }
});

/**
 * Every row that belongs to ONE person, and the origin decision.
 *
 * Both reads below need the same three things: follow the soft-merge pointer,
 * gather sibling contacts and preserved aliases, and decide about origin. They
 * were written inline once; a second copy is how two endpoints start disagreeing
 * about who a customer is.
 *
 * ★ THE ORIGIN CLAUSE IS ALWAYS PRESENT, in both branches. `applyLiveByDefault`
 * injects `origin: "LIVE"` into bulk Conversation/Message reads unless the
 * caller mentions origin, so the live-only case must name it too - otherwise the
 * filter is the guard's rather than ours, and a test on the rows cannot tell.
 */
type PersonScope =
  | { ok: false; status: number; error: string }
  | {
      ok: true;
      effective: any;
      /** OR clauses matching every channel identity this person is known by. */
      orClauses: Array<{ channel: any; customerExternalId: string }>;
      /**
       * The person's handles, one per contact row the walk found.
       *
       * PROJECTED, never the raw rows. `findSiblingContacts` selects no columns,
       * so each sibling arrives carrying its whole `metadata` JSON - which holds
       * customer phone numbers among other things. Returning them as-is would
       * ship that blob once per channel instead of once.
       */
      channels: Array<{ contactId: string; channel: any; externalId: string; displayName: string | null }>;
      originClause: { origin: any };
    };

async function resolvePersonScope(
  tenantId: string,
  contactId: string,
  includeImported: boolean,
): Promise<PersonScope> {
  /**
   * Explicit columns, never the whole row.
   *
   * ★ This was a `findFirst` with NO `select`, so every timeline response
   * carried the contact's open `metadata` JSON - which holds phone numbers among
   * other things. The one consumer was picking `aliases` out of it by name and
   * asserting in its own test that a `phone` beside it did not survive the
   * parse: a guard that protected exactly one caller and nothing else.
   *
   * `aliases` is now served as part of `identityChannels`, so nothing needs the
   * blob. Named columns include the customer's own email and phone, which a
   * customer panel legitimately shows - the surplus was never those, it was
   * everything else that happens to be in an unbounded JSON column.
   */
  // Every named column on Contact. `findSiblingContacts` takes a whole `Contact`,
  // so the list is exhaustive by necessity rather than by preference - which is
  // fine, because the surplus was never the named columns. It was `metadata`: an
  // unbounded JSON column whose contents nobody downstream can enumerate.
  const CONTACT_FIELDS = {
    id: true, tenantId: true, channel: true, externalId: true,
    displayName: true, email: true, emailVerified: true,
    phone: true, phoneVerified: true, avatarUrl: true, tags: true,
    lastSeenAt: true, lastInteractionAt: true, source: true,
    optOutChannels: true, optedOutAt: true,
    personId: true, mergedIntoId: true, createdAt: true, updatedAt: true,
  } as const;

  const contact = await prisma.contact.findFirst({
    where: { id: contactId, tenantId },
    // `metadata` is read here and NOT returned: the alias walk needs it, the
    // response does not.
    select: { ...CONTACT_FIELDS, metadata: true },
  });
  if (!contact) return { ok: false, status: 404, error: "Contact not found" };

  // Follow soft-merge pointer if the entry point itself was merged away
  const effective = contact.mergedIntoId
    ? await prisma.contact.findFirst({
        where: { id: contact.mergedIntoId, tenantId },
        select: { ...CONTACT_FIELDS, metadata: true },
      })
    : contact;
  if (!effective) return { ok: false, status: 404, error: "Contact target not found" };

  // personId-first covers contacts auto-unified via /capture; the email/phone
  // fallback covers legacy contacts created before the personId column.
  const { findSiblingContacts } = await import("@chatcenter/shared");
  const siblings = await findSiblingContacts(tenantId, effective);

  // Aliases preserved from prior merges in target.metadata.aliases
  const meta = (effective.metadata as Record<string, unknown>) || {};
  // Validated, not just type-asserted. A `null` or a bare string in this array
  // threw on `a.channel` and took the whole timeline to a 500 - found by a test
  // that fed it four malformed shapes. The cast said the elements were objects;
  // nothing checked.
  const aliases = (Array.isArray((meta as any).aliases) ? ((meta as any).aliases as unknown[]) : [])
    .filter((a): a is { channel: string; externalId: string } =>
      !!a && typeof a === "object"
      && typeof (a as any).channel === "string"
      && typeof (a as any).externalId === "string");

  return {
    ok: true,
    effective,
    channels: siblings.map((c: any) => ({
      contactId: c.id,
      channel: c.channel,
      externalId: c.externalId,
      displayName: c.displayName ?? null,
    })),
    orClauses: [
      ...siblings.map((s: any) => ({ channel: s.channel, customerExternalId: s.externalId })),
      ...aliases.map((a) => ({ channel: a.channel as any, customerExternalId: a.externalId })),
      // The person's calls: by their phones, since a call never gets a contact of its own (lib/person-calls).
      ...personCallClauses([...siblings, ...aliases]),
    ],
    originClause: includeImported
      ? { origin: { in: ["LIVE", "HISTORICAL_IMPORT"] as any } }
      : { origin: "LIVE" as any },
  };
}

/** `?includeImported=` - imported history counts unless the caller opts out. */
function wantsImported(req: Request): boolean {
  return String(req.query.includeImported ?? "true") !== "false";
}

/**
 * GET /:id/timeline - one person's events across every channel.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * IT USED TO BE A SAMPLE PRESENTED AS A HISTORY
 *
 * The old query was `take: 50` conversations x `take: 5` messages, so it
 * returned at most 250 events and - worse than the ceiling - it took the five
 * NEWEST messages of each conversation. A 300-message thread contributed five.
 * The events were then merged and sorted, which produced a plausible-looking
 * stream with holes in the middle that nothing in the response disclosed.
 *
 * A screen calling that "her whole history" claims a completeness the data does
 * not have, and no consumer could tell.
 *
 * ── So it paginates MESSAGES, not conversations ──
 *
 * The event is a message; paginating its container is what created the
 * distortion. One cursor over the person's messages removes it, and `totals`
 * lets a screen say "50 of 1,284" instead of implying it has everything.
 *
 * ★ AND IT NO LONGER HIDES THE IMPORTED HISTORY. `applyLiveByDefault` injects
 * `origin: "LIVE"` into bulk Conversation/Message reads, so for a customer
 * whose WhatsApp history was imported this endpoint excluded exactly the
 * history. Both origins are now named explicitly (naming origin suppresses the
 * injection) and every event carries its own, so a screen can label an imported
 * message rather than silently missing it. `includeImported=false` restores the
 * old scope for a caller that wants live only.
 * ════════════════════════════════════════════════════════════════════════════
 */

/**
 * What this timeline can contain, and what it deliberately cannot.
 *
 * 04b asks for one stream mixing conversations, orders, returns, AI actions and
 * notes. Three of those are not local:
 *
 *   orders / returns  There is NO Order or Return model in the schema. They live
 *                     in Shopify, so putting them here would mean a live
 *                     commerce call per render - which makes the whole history
 *                     fail when Shopify is slow. They get their own screen.
 *   notes             External, in the merchant's CRM.
 *
 * ★ REPORTED ON THE WIRE, not in a comment. A screen cannot tell "this customer
 * has no orders" from "this endpoint never had orders" by looking at an empty
 * list, and the difference decides whether it renders an empty state or a link.
 * Same shape as `topics: { available: false }` on /insights.
 */
const TIMELINE_COVERAGE = {
  message: { available: true },
  handover: { available: true },
  ai_action: {
    available: true,
    // Stated because the gap is invisible from the data: the stream looks
    // complete and simply omits a whole class of action.
    detail: "Every tool the AI called through the action orchestrator, including adapter tools such as a Shopify refund, with its status (proposed, approved, running, completed, failed, denied).",
  },
  order: { available: false, reason: "no_local_model", detail: "Orders live in the commerce platform and are served by their own screen." },
  return: { available: false, reason: "no_local_model", detail: "Returns live in the commerce platform and are served by their own screen." },
  note: { available: false, reason: "external_crm", detail: "Notes are written to the merchant's CRM and read back as recent_crm_notes." },
} as const;

const TIMELINE_EVENT_TYPES = ["message", "handover", "ai_action"] as const;
type TimelineEventType = (typeof TIMELINE_EVENT_TYPES)[number];

/**
 * A cursor over a MERGED stream cannot be a row id.
 *
 * Prisma's `cursor` addresses one table. Three sources interleave here, so the
 * cursor is the sort key itself - timestamp plus id - and paging is "everything
 * strictly older than this point". That also survives the cursor row being
 * deleted between pages, which an id cursor does not.
 */
function encodeCursor(at: Date, id: string): string {
  return `${at.toISOString()}~${id}`;
}

/**
 * The keyset predicate for "strictly older than this point".
 *
 * ★ PUSHED INTO THE QUERY, not applied after. The first version fetched
 * `limit + 1` with `lte` and dropped the boundary row afterwards, which left
 * exactly `limit` rows and made `hasMore` false one page early - the walk
 * stopped at 100 of 120 and reported itself complete. Filtering after a LIMIT
 * always risks that: the row you discard was the evidence that more exist.
 */
function keysetOlderThan(field: string, c: { at: Date; id: string } | null): Record<string, unknown> {
  if (!c) return {};
  return {
    OR: [
      { [field]: { lt: c.at } },
      { AND: [{ [field]: c.at }, { id: { lt: c.id } }] },
    ],
  };
}

function decodeCursor(raw: string): { at: Date; id: string } | null {
  const sep = raw.indexOf("~");
  if (sep <= 0) return null;
  const at = new Date(raw.slice(0, sep));
  const id = raw.slice(sep + 1);
  if (Number.isNaN(at.getTime()) || !id) return null;
  return { at, id };
}

/** Page size ceiling. A caller asking for more gets this many, not an error. */
const TIMELINE_MAX_LIMIT = 200;
const TIMELINE_DEFAULT_LIMIT = 50;

/**
 * How many of the person's conversations we resolve ids for.
 *
 * Bounded because the id list becomes an `IN` clause. When a person has more
 * than this, the response SAYS the scan was truncated rather than quietly
 * dropping their oldest threads - the defect this endpoint is being fixed for.
 */
const TIMELINE_CONVERSATION_SCAN_CAP = 500;

router.get("/:id/timeline", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const scope = await resolvePersonScope(tenantId, String(req.params.id), wantsImported(req));
    if (!scope.ok) return res.status(scope.status).json({ error: scope.error });
    const { effective, orClauses, originClause, channels } = scope;
    // Everything the panel needs, minus the open JSON column. `aliases` from it
    // is already folded into identityChannels below.
    const { metadata: _contactMetadata, ...contact } = effective as Record<string, unknown>;

    /**
     * Every handle this person is known by, and where each came from.
     *
     * `metadata.aliases` covers only handles MERGED INTO this contact. Somebody
     * unified-but-never-merged - linked by `personId` - has handles that list
     * cannot see, so a panel built on aliases alone says "channels we joined up"
     * rather than "her channels". The walk that finds them already happens to
     * scope the query below; it was simply discarded on the way out.
     */
    const aliasHandles = ((effective.metadata as any)?.aliases ?? [])
      .filter((a: any) => a && typeof a.channel === "string" && typeof a.externalId === "string")
      .map((a: any) => ({ contactId: null as string | null, channel: a.channel, externalId: a.externalId, displayName: null, source: "merged" as const }));
    const seen = new Set(channels.map((c) => `${c.channel}:${c.externalId}`));
    const identityChannels = [
      ...channels.map((c) => ({ ...c, source: "linked" as const })),
      // A merged alias whose handle is already a live sibling would be the same
      // channel twice with two provenances; the live row wins.
      ...aliasHandles.filter((a: any) => !seen.has(`${a.channel}:${a.externalId}`)),
    ];

    const rawLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, TIMELINE_MAX_LIMIT)
      : TIMELINE_DEFAULT_LIMIT;
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : null;

    // An empty OR matches nothing in Prisma, and an empty page is the honest
    // answer for a contact with no channel identity - not an error.
    if (orClauses.length === 0) {
      return res.json({
        contact,
        identityChannels,
        events: [],
        page: { limit, types: [...TIMELINE_EVENT_TYPES], nextCursor: null, hasMore: false },
        coverage: TIMELINE_COVERAGE,
        totals: { conversations: 0, messages: 0, handovers: 0, aiActions: 0, conversationScanTruncated: false },
      });
    }

    // The viewer's visibility, as in the inbox: a department-restricted agent
    // does not get another department's threads through a customer's history.
    // Unrestricted viewers keep the exact where they had.
    const viewerVisibility = visibilityClause(viewerOfReq(req));
    const convWhere = viewerVisibility
      ? { tenantId, AND: [{ OR: orClauses }, { OR: viewerVisibility }], ...originClause }
      : { tenantId, OR: orClauses, ...originClause };
    const [conversationCount, convos] = await Promise.all([
      prisma.conversation.count({ where: convWhere }),
      prisma.conversation.findMany({
        where: convWhere,
        orderBy: { updatedAt: "desc" },
        take: TIMELINE_CONVERSATION_SCAN_CAP,
        select: { id: true, channel: true, origin: true },
      }),
    ]);

    if (convos.length === 0) {
      return res.json({
        contact,
        identityChannels,
        events: [],
        page: { limit, types: [...TIMELINE_EVENT_TYPES], nextCursor: null, hasMore: false },
        coverage: TIMELINE_COVERAGE,
        totals: { conversations: 0, messages: 0, handovers: 0, aiActions: 0, conversationScanTruncated: false },
      });
    }

    const byConversation = new Map(convos.map((c) => [c.id, c]));
    const conversationIds = convos.map((c) => c.id);

    const decoded = cursor ? decodeCursor(cursor) : null;
    if (cursor && !decoded) {
      // Refused by name rather than silently restarting from the top, which a
      // paging UI renders as a history that never ends.
      return res.status(400).json({ error: "invalid_cursor" });
    }

    const requested = typeof req.query.types === "string" && req.query.types.trim()
      ? req.query.types.split(",").map((t) => t.trim()).filter(Boolean)
      : [...TIMELINE_EVENT_TYPES];
    const unknown = requested.filter((t) => !TIMELINE_EVENT_TYPES.includes(t as TimelineEventType));
    if (unknown.length > 0) {
      // A typo must not silently return a stream missing what was asked for.
      return res.status(400).json({ error: "unknown_event_type", unknown, supported: TIMELINE_EVENT_TYPES });
    }
    const wanted = new Set(requested as TimelineEventType[]);

    const messageWhere = { tenantId, conversationId: { in: conversationIds }, ...originClause };
    const olderMessage = keysetOlderThan("createdAt", decoded);
    const olderHandover = keysetOlderThan("at", decoded);
    const olderAction = keysetOlderThan("proposedAt", decoded);

    type Event = {
      type: TimelineEventType;
      id: string;
      createdAt: Date;
      conversationId: string;
      channel: any;
      origin: string | null;
      direction?: string;
      body?: string | null;
      handover?: { from: string | null; to: string; actorUserId: string | null; reason: string | null };
      action?: { tool: string; labelKey: string; success: boolean; status: string; triggeredBy: string; durationMs: number | null; approvedBy: string | null };
    };

    const [messageCount, handoverCount, actionCount, messageRows, handoverRows, actionRows] = await Promise.all([
      wanted.has("message") ? prisma.message.count({ where: messageWhere }) : Promise.resolve(0),
      wanted.has("handover")
        ? (prisma as any).conversationHandover.count({ where: { tenantId, conversationId: { in: conversationIds } } })
        : Promise.resolve(0),
      // tool_execution_requests, not tool_executions: every AI tool call goes
      // through the ActionOrchestrator, which writes a row here per call;
      // tool_executions only records catalog HTTP tools, so on a Shopify or Woo
      // store this was always 0 while the AI looked up orders and refunded.
      wanted.has("ai_action")
        ? (prisma as any).toolExecutionRequest.count({ where: { tenantId, conversationId: { in: conversationIds } } })
        : Promise.resolve(0),
      wanted.has("message")
        ? prisma.message.findMany({
            where: { ...messageWhere, ...olderMessage },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            select: { id: true, conversationId: true, direction: true, body: true, createdAt: true, origin: true },
          })
        : Promise.resolve([] as any[]),
      wanted.has("handover")
        ? (prisma as any).conversationHandover.findMany({
            where: { tenantId, conversationId: { in: conversationIds }, ...olderHandover },
            orderBy: [{ at: "desc" }, { id: "desc" }],
            take: limit + 1,
          })
        : Promise.resolve([] as any[]),
      wanted.has("ai_action")
        ? (prisma as any).toolExecutionRequest.findMany({
            where: { tenantId, conversationId: { in: conversationIds }, ...olderAction },
            orderBy: [{ proposedAt: "desc" }, { id: "desc" }],
            take: limit + 1,
            // args/result are not selected: they hold customer data.
            select: { id: true, conversationId: true, tool: true, status: true, actor: true, decidedAt: true, startedAt: true, completedAt: true, proposedAt: true },
          })
        : Promise.resolve([] as any[]),
    ]);

    const merged: Event[] = [
      ...(messageRows as any[]).map((m): Event => ({
        type: "message",
        id: m.id,
        createdAt: m.createdAt,
        conversationId: m.conversationId,
        channel: byConversation.get(m.conversationId)?.channel ?? null,
        // So a screen can mark an imported message instead of presenting it as
        // something it watched happen.
        origin: m.origin ?? byConversation.get(m.conversationId)?.origin ?? null,
        direction: m.direction,
        body: m.body,
      })),
      ...(handoverRows as any[]).map((h): Event => ({
        type: "handover",
        id: h.id,
        createdAt: h.at,
        conversationId: h.conversationId,
        channel: byConversation.get(h.conversationId)?.channel ?? null,
        origin: byConversation.get(h.conversationId)?.origin ?? null,
        body: null,
        handover: { from: h.fromHandler ?? null, to: h.toHandler, actorUserId: h.actorUserId ?? null, reason: h.reason ?? null },
      })),
      ...(actionRows as any[]).map((t): Event => ({
        type: "ai_action",
        id: t.id,
        createdAt: t.proposedAt,
        conversationId: t.conversationId,
        channel: byConversation.get(t.conversationId)?.channel ?? null,
        origin: byConversation.get(t.conversationId)?.origin ?? null,
        body: null,
        action: {
          tool: t.tool,
          // The same key the inbox panel's live line uses, from the shared map.
          labelKey: activityLabelKey(t.tool),
          // The same `action` keys as before, plus `status`. success is only
          // true for a completed call; a proposed/denied one did not succeed.
          success: t.status === "completed",
          status: t.status,
          triggeredBy: "ai",
          durationMs: t.startedAt && t.completedAt ? new Date(t.completedAt).getTime() - new Date(t.startedAt).getTime() : null,
          // Who decided an approval-gated call, when somebody did.
          approvedBy: t.status === "approved" && t.decidedAt ? ((t.actor as any)?.agentId ?? null) : null,
        },
      })),
    ];

    merged.sort((a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );

    // Every source already excluded everything at or newer than the cursor
    // POINT, so nothing is dropped here and `limit + 1` still means "there is
    // at least one more". Addressing a point rather than a row also survives
    // the cursor row being deleted between pages.
    const hasMore = merged.length > limit;
    const pageRows = merged.slice(0, limit);
    const last = pageRows[pageRows.length - 1];

    return res.json({
      contact,
      identityChannels,
      events: pageRows,
      page: {
        limit,
        types: [...wanted],
        nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
        hasMore,
      },
      coverage: TIMELINE_COVERAGE,
      totals: {
        conversations: conversationCount,
        messages: messageCount,
        handovers: handoverCount,
        aiActions: actionCount,
        // True when the person has more conversations than one scan covers, so
        // a caller knows the counts cover the scanned set and not all of them.
        conversationScanTruncated: conversationCount > convos.length,
      },
    });
  } catch (err) {
    console.error("identity.timeline error:", err);
    return res.status(500).json({ error: "Failed to load timeline" });
  }
});

/**
 * GET /:id/insights - what this person's conversations were MADE OF, and when.
 *
 * Two things 04c asks for that nothing served: what each conversation
 * contained and who handled it, and the customer's own behaviour - preferred
 * channel and responsive hours.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * EVERY NUMBER HERE IS COUNTED, AND THE ONE THAT CANNOT BE IS DECLARED ABSENT
 *
 * `topics` reports `available: false`. There is no per-customer topic store:
 * `HistoricalImport.topTopics` is per IMPORT, and the customer brief's
 * `signals` are LLM prose. Prose resembling a distribution is not a
 * distribution, and substituting it would be the reassuring kind of defect -
 * a screen showing a confident breakdown nothing measured.
 *
 * ── The hour histogram is in the TENANT'S timezone, and says which ──
 *
 * "Responsive between 18:00 and 21:00" is a claim about the customer's day, so
 * bucketing in UTC would shift an Israeli customer's evening into the previous
 * afternoon. The tenant's business-hours timezone is used when set, and the
 * response names the zone it used so a screen never has to guess.
 *
 * ── Only INBOUND messages count toward responsiveness ──
 *
 * Outbound is us. A tenant that broadcasts at 09:00 would otherwise appear as
 * a customer who is active at 09:00 - measuring our own behaviour and calling
 * it theirs.
 * ════════════════════════════════════════════════════════════════════════════
 */
const INSIGHTS_CONVERSATION_CAP = 200;

/** GET /:id/conversations page bounds. */
const PERSON_CONVERSATIONS_DEFAULT_LIMIT = 20;
const PERSON_CONVERSATIONS_MAX_LIMIT = 50;

/**
 * GET /:id/conversations - one person's conversations across every channel,
 * newest first, each with a one-line summary. The inbox panel's "history
 * across channels".
 *
 * Same person walk as /timeline (`resolvePersonScope`: personId siblings plus
 * merged aliases), so the two cannot disagree about who this person is.
 *
 * ★ VISIBILITY. The list applies `visibilityClause` - the ONE rule the inbox
 * list and the socket room join use - so a department-restricted agent is not
 * shown other departments' conversations, or their summaries, through a
 * customer's history. /timeline and /insights apply it too.
 *
 * `summary` is ConversationIntelligence.summary through `situationOf`, the
 * cleaning the contact list already uses: the first meaningful line, markdown
 * stripped, null for a placeholder - never a raw "**Summary:** -".
 *
 * Query: `limit` (default 20, max 50), `current` (a conversation id to mark
 * isCurrent), `includeImported` (default true, as /timeline).
 */
router.get("/:id/conversations", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const scope = await resolvePersonScope(tenantId, String(req.params.id), wantsImported(req));
    if (!scope.ok) return res.status(scope.status).json({ error: scope.error });
    const { orClauses, originClause } = scope;

    const rawLimit = Number.parseInt(String(req.query.limit ?? ""), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, PERSON_CONVERSATIONS_MAX_LIMIT)
      : PERSON_CONVERSATIONS_DEFAULT_LIMIT;
    const current = typeof req.query.current === "string" ? req.query.current : null;

    // An empty OR matches nothing in Prisma; a contact with no channel identity
    // simply has no conversations.
    if (orClauses.length === 0) return res.json({ data: [], total: 0, hasMore: false });

    const visibility = visibilityClause({
      userId: req.user!.userId,
      role: req.user!.role,
      departmentId: (req.user as any)?.departmentId,
    });
    const where = {
      tenantId,
      // AND, not a second OR key: the person's identities and the viewer's
      // visibility are two separate conditions that must BOTH hold.
      AND: [{ OR: orClauses }, ...(visibility ? [{ OR: visibility }] : [])],
      ...originClause,
    };

    const [total, convos] = await Promise.all([
      prisma.conversation.count({ where }),
      prisma.conversation.findMany({
        where,
        orderBy: [{ lastMessageAt: "desc" }, { createdAt: "desc" }],
        take: limit,
        select: { id: true, channel: true, status: true, createdAt: true, lastMessageAt: true },
      }),
    ]);
    if (convos.length === 0) return res.json({ data: [], total, hasMore: false });

    const ids = convos.map((c) => c.id);
    const [counts, intel] = await Promise.all([
      prisma.message.groupBy({
        by: ["conversationId"],
        // The same origin scope as the conversations listed (Omer's iPhone,
        // 2026-11-15: an imported conversation showed "0 הודעות"). Without it the
        // live-by-default guard counts LIVE messages only, and an imported
        // conversation's messages are all HISTORICAL_IMPORT.
        where: { tenantId, conversationId: { in: ids }, messageType: { not: "system" }, ...originClause },
        _count: { _all: true },
      }),
      prisma.conversationIntelligence.findMany({
        where: { tenantId, conversationId: { in: ids } },
        select: { conversationId: true, summary: true },
      }),
    ]);
    const countBy = new Map(counts.map((c: any) => [c.conversationId, c._count._all as number]));
    const summaryBy = new Map(intel.map((i) => [i.conversationId, situationOf(i.summary)]));

    res.json({
      data: convos.map((c) => ({
        conversationId: c.id,
        channel: c.channel,
        status: c.status,
        startedAt: c.createdAt,
        lastMessageAt: c.lastMessageAt,
        messageCount: countBy.get(c.id) ?? 0,
        // null = no summary yet (or only a placeholder), not "nothing happened".
        summary: summaryBy.get(c.id) ?? null,
        isCurrent: current !== null && c.id === current,
      })),
      total,
      hasMore: total > convos.length,
    });
  } catch (err: any) {
    console.error("[identity] person conversations failed:", err?.message);
    res.status(500).json({ error: "conversations_failed" });
  }
});

/**
 * "What happened after the conversation" (Omer, 2026-12-13): per conversation of this person, its summary's
 * state and its actions (after the close, and the AI's live tool calls). Contract agreed with Frontend-Team:
 *   GET /api/identity/:id/conversation-actions?conversationIds=a,b&phase=after|live|all&lookups=1
 *   200 { data: { [conversationId]: { summary: Summary | null, actions: Action[] } } }   (lib/conversation-actions)
 * Same person scope and visibility as /:id/conversations; ids outside them are dropped. No ids: the person's
 * latest 20. Live lookups (order/product reads) only with lookups=1.
 */
const CONVERSATION_ACTIONS_MAX_IDS = 50;
const CONVERSATION_ACTIONS_MAX_ROWS = 1000;

router.get("/:id/conversation-actions", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const scope = await resolvePersonScope(tenantId, String(req.params.id), wantsImported(req));
    if (!scope.ok) return res.status(scope.status).json({ error: scope.error });
    const { orClauses, originClause } = scope;
    const phase = req.query.phase === "after" || req.query.phase === "live" ? req.query.phase : "all";
    const includeLookups = req.query.lookups === "1" || req.query.lookups === "true";
    const asked = String(req.query.conversationIds ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (asked.length > CONVERSATION_ACTIONS_MAX_IDS) return res.status(400).json({ error: "too_many_conversation_ids", max: CONVERSATION_ACTIONS_MAX_IDS });
    if (orClauses.length === 0) return res.json({ data: {} });

    const visibility = visibilityClause({ userId: req.user!.userId, role: req.user!.role, departmentId: (req.user as any)?.departmentId });
    const convos = await prisma.conversation.findMany({
      where: {
        tenantId,
        ...(asked.length ? { id: { in: asked } } : {}),
        AND: [{ OR: orClauses }, ...(visibility ? [{ OR: visibility }] : [])],
        ...originClause,
      },
      orderBy: [{ lastMessageAt: "desc" }, { createdAt: "desc" }],
      take: asked.length ? CONVERSATION_ACTIONS_MAX_IDS : 20,
      select: { id: true, channel: true, customerExternalId: true, createdAt: true },
    });
    if (convos.length === 0) return res.json({ data: {} });
    const ids = convos.map((c) => c.id);
    const voiceIds = convos.filter((c) => String(c.channel) === "VOICE").map((c) => c.id);

    const p = prisma as any;
    const wantLive = phase !== "after";
    const contactIds = (scope.channels ?? []).map((c: any) => c.contactId).filter(Boolean);
    const [requests, analyses, sessions, approvals, fieldDefs, eventMsgs, handovers, convTags, contactTags, decided] = await Promise.all([
      p.toolExecutionRequest.findMany({
        where: { tenantId, conversationId: { in: ids } },
        orderBy: [{ proposedAt: "desc" }, { id: "desc" }],
        take: CONVERSATION_ACTIONS_MAX_ROWS,
        // A live row's args/result hold customer data; args is read only for after-close rows (projectAction).
        select: { id: true, conversationId: true, tool: true, status: true, error: true, args: true, proposedBy: true, proposedAt: true, startedAt: true, completedAt: true },
      }),
      p.callAnalysis.findMany({
        where: { tenantId, conversationId: { in: ids } },
        select: { conversationId: true, status: true, finalSummary: true, meta: true, startedAt: true, completedAt: true },
      }),
      voiceIds.length
        ? p.voiceCallSession.findMany({
            where: { tenantId, conversationId: { in: voiceIds } },
            select: { conversationId: true, postProcessing: { select: { stage: true, lastError: true, startedAt: true, finishedAt: true } } },
          })
        : Promise.resolve([]),
      p.approvalRequest.findMany({
        where: { tenantId, conversationId: { in: ids }, status: "PENDING" },
        orderBy: { createdAt: "desc" },
        select: { id: true, conversationId: true, tool: true },
      }),
      p.fieldDefinition.findMany({ where: { tenantId }, select: { key: true, label: true } }),
      // 2026-12-15 (Frontend contract): the team questions and the product cards, from the messages.
      wantLive
        ? p.message.findMany({
            where: { tenantId, conversationId: { in: ids }, OR: [
              { metadata: { path: ["systemEvent"], equals: "team_question" } },
              { direction: "OUTBOUND", NOT: { messageType: "text" }, metadata: { path: ["outboxId"], not: null } },
            ] },
            orderBy: { createdAt: "desc" },
            take: CONVERSATION_ACTIONS_MAX_ROWS,
            select: { id: true, conversationId: true, messageType: true, metadata: true, createdAt: true },
          })
        : Promise.resolve([]),
      wantLive
        ? p.conversationHandover.findMany({ where: { tenantId, conversationId: { in: ids } }, orderBy: { at: "desc" }, take: CONVERSATION_ACTIONS_MAX_ROWS, select: { id: true, conversationId: true, toHandler: true, actorUserId: true, reason: true, at: true } })
        : Promise.resolve([]),
      wantLive
        ? p.conversationTag.findMany({ where: { tenantId, conversationId: { in: ids } }, take: CONVERSATION_ACTIONS_MAX_ROWS, select: { conversationId: true, tagId: true, addedBy: true, addedAt: true, tag: { select: { name: true } } } })
        : Promise.resolve([]),
      wantLive && contactIds.length
        ? p.contactTag.findMany({ where: { tenantId, contactId: { in: contactIds } }, take: CONVERSATION_ACTIONS_MAX_ROWS, select: { contactId: true, tagId: true, addedBy: true, addedAt: true, tag: { select: { name: true } } } })
        : Promise.resolve([]),
      // Who decided a tool request: the decided approval of the same conversation and tool.
      p.approvalRequest.findMany({
        where: { tenantId, conversationId: { in: ids }, status: { in: ["APPROVED", "REJECTED"] }, decidedBy: { not: null } },
        orderBy: { decidedAt: "desc" },
        take: CONVERSATION_ACTIONS_MAX_ROWS,
        select: { conversationId: true, tool: true, decidedBy: true, decidedAt: true },
      }),
    ]);

    const fieldLabels = new Map<string, string>((fieldDefs as any[]).map((f) => [String(f.key), String(f.label)]));
    const approvalBy = new Map<string, string>();
    for (const a of approvals as any[]) {
      const k = `${a.conversationId}|${bareTool(a.tool)}`;
      if (!approvalBy.has(k)) approvalBy.set(k, a.id);
    }
    const approvalFor = (conversationId: string, tool: string) => approvalBy.get(`${conversationId}|${bareTool(tool)}`);
    const analysisBy = new Map<string, any>((analyses as any[]).map((a) => [a.conversationId, a]));
    const postCallBy = new Map<string, any>((sessions as any[]).filter((s) => s.postProcessing).map((s) => [s.conversationId, s.postProcessing]));

    // The names of the people in these lines, read once (this tenant's users only).
    const userIds = new Set<string>();
    for (const h of handovers as any[]) if (h.toHandler === "human" && h.actorUserId) userIds.add(String(h.actorUserId));
    for (const t of [...(convTags as any[]), ...(contactTags as any[])]) if (t.addedBy && t.addedBy !== "ai") userIds.add(String(t.addedBy));
    for (const a of decided as any[]) if (a.decidedBy) userIds.add(String(a.decidedBy));
    const users = userIds.size ? await p.user.findMany({ where: { tenantId, id: { in: [...userIds] } }, select: { id: true, name: true } }) : [];
    const names = new Map<string, string>((users as any[]).map((u) => [String(u.id), String(u.name ?? "")]));
    const nameOf = (id: string) => names.get(id) || null;
    // A decided request's approval: same conversation and tool, decided closest to the request's own decision.
    const decidedBy = (r: any): string | null | undefined => {
      if (!["completed", "denied", "failed", "approved", "running"].includes(String(r.status))) return undefined;
      const k = bareTool(r.tool);
      const at = new Date(r.decidedAt ?? r.startedAt ?? r.completedAt ?? r.proposedAt).getTime();
      let best: any = null;
      for (const a of decided as any[]) {
        if (a.conversationId !== r.conversationId || bareTool(a.tool) !== k) continue;
        const d = Math.abs(new Date(a.decidedAt).getTime() - at);
        if (d <= 10 * 60_000 && (!best || d < best.d)) best = { d, a };
      }
      return best ? nameOf(String(best.a.decidedBy)) : undefined;
    };

    const data: Record<string, { summary: ReturnType<typeof summaryState>; actions: ConversationAction[] }> = {};
    for (const id of ids) data[id] = { summary: summaryState(analysisBy.get(id) ?? null, postCallBy.get(id) ?? null), actions: [] };
    const push = (conversationId: string, a: ConversationAction | null) => {
      if (!a || (phase !== "all" && a.phase !== phase)) return;
      data[conversationId]?.actions.push(a);
    };
    for (const r of requests as any[]) {
      const a = projectAction(r, { includeLookups, fieldLabels, approvalFor });
      if (a) { const by = decidedBy(r); if (by !== undefined) a.decidedByName = by; }
      push(r.conversationId, a);
    }
    for (const m of eventMsgs as any[]) {
      push(m.conversationId, (m.metadata as any)?.systemEvent === "team_question" ? teamQuestionAction(m) : cardAction(m));
    }
    for (const h of handovers as any[]) push(h.conversationId, handoverAction(h, nameOf));
    for (const t of convTags as any[]) push(t.conversationId, tagAction({ key: `${t.conversationId}_${t.tagId}`, tagName: t.tag?.name ?? "", addedBy: t.addedBy, addedAt: t.addedAt }, nameOf));
    // A customer tag goes on that customer's conversation that was open when it was added (the latest one started before it).
    const contactOf = new Map<string, any>((scope.channels ?? []).map((c: any) => [c.contactId, c]));
    for (const t of contactTags as any[]) {
      const c = contactOf.get(t.contactId);
      if (!c || !t.tag?.name) continue;
      const added = new Date(t.addedAt).getTime();
      const conv = (convos as any[])
        .filter((v) => String(v.channel) === String(c.channel) && v.customerExternalId === c.externalId && new Date(v.createdAt).getTime() <= added)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (conv) push(conv.id, tagAction({ key: `${t.contactId}_${t.tagId}`, tagName: t.tag.name, addedBy: t.addedBy, addedAt: t.addedAt }, nameOf));
    }
    // Newest first, as the requests always were.
    for (const id of ids) data[id].actions = dedupeHandovers(data[id].actions).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    res.json({ data });
  } catch (err: any) {
    console.error("[identity] conversation actions failed:", err?.message);
    res.status(500).json({ error: "conversation_actions_failed" });
  }
});

router.get("/:id/insights", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const scope = await resolvePersonScope(tenantId, String(req.params.id), wantsImported(req));
    if (!scope.ok) return res.status(scope.status).json({ error: scope.error });
    const { effective, orClauses, originClause } = scope;

    const empty = {
      contact: effective,
      timezone: "UTC",
      conversations: [],
      channels: [],
      preferredChannel: null,
      hours: [],
      topics: { available: false as const, reason: "no_topic_store" as const },
      totals: { conversations: 0, messages: 0, conversationScanTruncated: false },
    };
    if (orClauses.length === 0) return res.json(empty);

    // The viewer's visibility, as in the inbox: a department-restricted agent
    // does not get another department's threads through a customer's history.
    // Unrestricted viewers keep the exact where they had.
    const viewerVisibility = visibilityClause(viewerOfReq(req));
    const convWhere = viewerVisibility
      ? { tenantId, AND: [{ OR: orClauses }, { OR: viewerVisibility }], ...originClause }
      : { tenantId, OR: orClauses, ...originClause };
    const [conversationCount, convos] = await Promise.all([
      prisma.conversation.count({ where: convWhere }),
      prisma.conversation.findMany({
        where: convWhere,
        orderBy: { updatedAt: "desc" },
        take: INSIGHTS_CONVERSATION_CAP,
        select: {
          id: true, channel: true, origin: true, status: true,
          createdAt: true, updatedAt: true,
          assignedAgentId: true, assignedAiAgentId: true,
        },
      }),
    ]);
    if (convos.length === 0) return res.json(empty);

    const ids = convos.map((c) => c.id);
    const messages = await prisma.message.findMany({
      where: { tenantId, conversationId: { in: ids }, ...originClause },
      select: { conversationId: true, direction: true, messageType: true, createdAt: true, senderName: true },
    });

    // ── Timezone, named rather than assumed ──
    let timezone = "UTC";
    try {
      const { readDurableSetting } = await import("@chatcenter/shared");
      const raw = await readDurableSetting(tenantId, "businessHours");
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed.timezone === "string" && parsed.timezone.trim()) {
        // Reject a zone Intl cannot resolve rather than throwing per message.
        new Intl.DateTimeFormat("en-US", { timeZone: parsed.timezone });
        timezone = parsed.timezone;
      }
    } catch {
      timezone = "UTC";
    }
    const hourOf = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", hour12: false });

    const perConversation = new Map(
      convos.map((c) => [c.id, {
        messages: 0,
        inbound: 0,
        outbound: 0,
        composition: {} as Record<string, number>,
        firstAt: null as Date | null,
        lastAt: null as Date | null,
        humanSenders: new Set<string>(),
      }]),
    );
    const perChannel = new Map<string, { conversations: number; messages: number; inbound: number; outbound: number; lastAt: Date | null }>();
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, inbound: 0 }));

    for (const c of convos) {
      const ch = String(c.channel);
      const row = perChannel.get(ch) ?? { conversations: 0, messages: 0, inbound: 0, outbound: 0, lastAt: null };
      row.conversations += 1;
      perChannel.set(ch, row);
    }

    for (const m of messages) {
      const conv = m.conversationId ? convos.find((c) => c.id === m.conversationId) : undefined;
      const agg = m.conversationId ? perConversation.get(m.conversationId) : undefined;
      if (agg) {
        agg.messages += 1;
        if (m.direction === "INBOUND") agg.inbound += 1; else agg.outbound += 1;
        const type = m.messageType || "text";
        agg.composition[type] = (agg.composition[type] ?? 0) + 1;
        if (!agg.firstAt || m.createdAt < agg.firstAt) agg.firstAt = m.createdAt;
        if (!agg.lastAt || m.createdAt > agg.lastAt) agg.lastAt = m.createdAt;
        // senderName is the ONLY author field we have, and live outbound is
        // almost entirely "AI Bot". Collecting the non-bot names is what lets a
        // card say a person answered without inventing an identity.
        if (m.direction === "OUTBOUND" && m.senderName && !/^(ai bot|system|broadcast)$/i.test(m.senderName)) {
          agg.humanSenders.add(m.senderName);
        }
      }
      if (conv) {
        const ch = String(conv.channel);
        const row = perChannel.get(ch)!;
        row.messages += 1;
        if (m.direction === "INBOUND") row.inbound += 1; else row.outbound += 1;
        if (!row.lastAt || m.createdAt > row.lastAt) row.lastAt = m.createdAt;
      }
      if (m.direction === "INBOUND") {
        const h = Number.parseInt(hourOf.format(m.createdAt), 10);
        if (Number.isFinite(h) && h >= 0 && h < 24) hours[h]!.inbound += 1;
      }
    }

    const conversations = convos.map((c) => {
      const agg = perConversation.get(c.id)!;
      const humans = [...agg.humanSenders];
      return {
        id: c.id,
        channel: c.channel,
        origin: c.origin,
        status: c.status,
        startedAt: agg.firstAt ?? c.createdAt,
        lastAt: agg.lastAt ?? c.updatedAt,
        messages: agg.messages,
        inbound: agg.inbound,
        outbound: agg.outbound,
        // What it was MADE OF: { text: 40, image: 3, audio: 1 }.
        composition: agg.composition,
        handler: {
          assignedAgentId: c.assignedAgentId,
          assignedAiAgentId: c.assignedAiAgentId,
          humanSenders: humans,
          // Derived from what actually happened, not from the assignment: a
          // conversation can be assigned to a human nobody ever replied as.
          handledBy: humans.length > 0
            ? (agg.outbound > humans.length ? "BOTH" : "HUMAN")
            : (agg.outbound > 0 ? "AI" : "UNANSWERED"),
        },
      };
    });

    const channels = [...perChannel.entries()]
      .map(([channel, v]) => ({ channel, ...v }))
      .sort((a, b) => b.inbound - a.inbound || b.messages - a.messages);

    const top = channels[0];
    const preferredChannel = top && top.inbound > 0
      ? {
          channel: top.channel,
          // Named so a screen states the basis instead of implying the customer
          // said so. It is where they write most, not a stated preference.
          basis: "most_inbound_messages" as const,
          inbound: top.inbound,
          share: Number((top.inbound / channels.reduce((n, c) => n + c.inbound, 0)).toFixed(4)),
        }
      : null;

    return res.json({
      contact: effective,
      timezone,
      conversations,
      channels,
      preferredChannel,
      hours,
      topics: { available: false as const, reason: "no_topic_store" as const },
      totals: {
        conversations: conversationCount,
        messages: messages.length,
        conversationScanTruncated: conversationCount > convos.length,
      },
    });
  } catch (err) {
    console.error("identity.insights error:", err);
    return res.status(500).json({ error: "Failed to load insights" });
  }
});

// ─── POST /link ──────────────────────────────────────────────
// Progressive identity linker. Called by the AI tool executor when an
// email or phone is extracted from a customer message. NEVER merges -
// either attaches the identifier to the current contact (safe) or
// records a pending IdentityLinkSuggestion when the identifier already
// belongs to a DIFFERENT contact in the same tenant.
//
// Security rules:
//   - verified identifier on current contact → never overwrite
//   - new identifier for a contact that already has one (unverified) → keep
//     existing, still create a suggestion so an admin can decide
//   - rate-limited: max 3 new identifiers per contact per 24h
//   - idempotent per messageId + identifier
router.post("/link", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const { contactId, type, value, confidence, messageId, reason } = req.body ?? {};

    if (!contactId || typeof contactId !== "string") {
      return res.status(400).json({ error: "contactId required" });
    }
    if (type !== "email" && type !== "phone") {
      return res.status(400).json({ error: "type must be 'email' or 'phone'" });
    }
    if (!value || typeof value !== "string") {
      return res.status(400).json({ error: "value required" });
    }

    // Validate format
    const normalized = value.trim();
    if (type === "email") {
      const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRe.test(normalized)) {
        return res.status(400).json({ error: "invalid email format" });
      }
    } else {
      // Loose E.164 check - digits, optional +, 8–15 total digits
      const digits = normalized.replace(/[^\d]/g, "");
      if (digits.length < 8 || digits.length > 15) {
        return res.status(400).json({ error: "invalid phone format" });
      }
    }
    const normalizedValue = type === "email" ? normalized.toLowerCase() : normalized;
    const conf = typeof confidence === "number" ? Math.max(0, Math.min(1, confidence)) : 0.5;

    // Load current contact (tenant-scoped)
    const current = await prisma.contact.findFirst({ where: { id: contactId, tenantId } });
    if (!current) return res.status(404).json({ error: "contact not found" });

    // Idempotency: if a suggestion already exists with this (messageId, value)
    // for this contact, short-circuit. Attach-path idempotency is inherent -
    // writing the same value twice is a no-op.
    if (messageId) {
      const existingSuggestion = await prisma.identityLinkSuggestion.findFirst({
        where: {
          tenantId,
          messageId,
          identifierType: type === "email" ? "EMAIL" : "PHONE",
          identifierValue: normalizedValue,
        },
      });
      if (existingSuggestion) {
        return res.json({ outcome: "duplicate", suggestion: existingSuggestion });
      }
    }

    // Rate limit: max 3 identifier changes per contact per 24h (based on
    // recent suggestions + the contact's own updatedAt field, best-effort).
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await prisma.identityLinkSuggestion.count({
      where: { tenantId, sourceContactId: contactId, createdAt: { gt: since } },
    });
    if (recent >= 3) {
      return res.status(429).json({ error: "identity update rate limit exceeded" });
    }

    // Resolve - is this identifier already attached to another contact?
    const field = type === "email" ? "email" : "phone";
    const otherContact = await prisma.contact.findFirst({
      where: { tenantId, [field]: normalizedValue, NOT: { id: contactId } },
    });

    // Current contact's existing value for this field
    const currentValue = type === "email" ? current.email : current.phone;
    const currentVerified = type === "email" ? current.emailVerified : current.phoneVerified;

    // Never overwrite a verified value on the current contact.
    if (currentValue && currentVerified && currentValue !== normalizedValue) {
      return res.json({
        outcome: "rejected",
        reason: "current contact already has a verified identifier of this type",
      });
    }

    // Branch B: matches another contact → suggestion (never auto-merge).
    if (otherContact) {
      const suggestion = await prisma.identityLinkSuggestion.create({
        data: {
          tenantId,
          sourceContactId: contactId,
          targetContactId: otherContact.id,
          identifierType: type === "email" ? "EMAIL" : "PHONE",
          identifierValue: normalizedValue,
          confidence: conf,
          messageId: messageId ?? null,
          reason: reason ?? null,
        },
      });
      return res.json({ outcome: "suggestion_created", suggestion });
    }

    // Branch A: no match anywhere → attach to current contact (unverified).
    // If the current contact already has an unverified value, we keep it
    // untouched and still surface a suggestion so an admin can decide.
    if (currentValue && currentValue !== normalizedValue) {
      const suggestion = await prisma.identityLinkSuggestion.create({
        data: {
          tenantId,
          sourceContactId: contactId,
          targetContactId: contactId,
          identifierType: type === "email" ? "EMAIL" : "PHONE",
          identifierValue: normalizedValue,
          confidence: conf,
          messageId: messageId ?? null,
          reason: reason ?? "conflicts with existing unverified value",
        },
      });
      return res.json({ outcome: "conflict_pending", suggestion });
    }

    const updated = await prisma.contact.update({
      where: { id: contactId },
      data: type === "email" ? { email: normalizedValue } : { phone: normalizedValue },
      select: { id: true, email: true, phone: true, emailVerified: true, phoneVerified: true },
    });
    return res.json({ outcome: "attached", contact: updated });
  } catch (err: any) {
    console.error("identity.link error:", err);
    return res.status(500).json({ error: err?.message || "Failed to link identity" });
  }
});

// ─── POST /capture ───────────────────────────────────────────
// Strong-signal identity capture. Called when a bot/flow/agent
// EXPLICITLY asked the customer for their email or phone and the
// customer responded with an identifier. Distinct from /link, which
// handles weak-signal LLM extraction.
//
// Behavior:
//   1. Format-validate + normalize the identifier
//   2. Mark it verified=true on the current contact (they volunteered it)
//   3. Sibling check: does another contact in this tenant already have
//      this identifier?
//     - YES → assign the same personId to both. Auto-link across
//       channels. No merge, no data loss.
//     - NO  → set the identifier on the current contact. Seed planted
//       for a future collision on another channel.
//
// Rate limit: max 3 captures per contact per 24h (reuses the
// identity-link suggestion count as a proxy since both record
// identity-related activity).
router.post("/capture", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const { contactId, type, value, source } = req.body ?? {};

    if (!contactId || typeof contactId !== "string") {
      return res.status(400).json({ error: "contactId required" });
    }
    if (type !== "email" && type !== "phone") {
      return res.status(400).json({ error: "type must be 'email' or 'phone'" });
    }
    if (!value || typeof value !== "string") {
      return res.status(400).json({ error: "value required" });
    }

    // Normalize
    const raw = value.trim();
    if (type === "email") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
        return res.status(400).json({ error: "invalid email format" });
      }
    } else {
      const digits = raw.replace(/[^\d]/g, "");
      if (digits.length < 8 || digits.length > 15) {
        return res.status(400).json({ error: "invalid phone format" });
      }
    }
    const normalized = type === "email" ? raw.toLowerCase() : raw;

    const current = await prisma.contact.findFirst({
      where: { id: contactId, tenantId, mergedIntoId: null },
    });
    if (!current) return res.status(404).json({ error: "contact not found" });

    // Rate limit (best-effort)
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = await prisma.identityLinkSuggestion.count({
      where: { tenantId, sourceContactId: contactId, createdAt: { gt: since } },
    });
    if (recent >= 3) {
      return res.status(429).json({ error: "identity capture rate limit exceeded" });
    }

    // Sibling lookup: is another contact already using this identifier?
    const field = type === "email" ? "email" : "phone";
    const sibling = await prisma.contact.findFirst({
      where: {
        tenantId,
        mergedIntoId: null,
        NOT: { id: contactId },
        [field]: normalized,
      } as any,
    });

    // Resolve target personId - adopt sibling's if present, otherwise mint
    const { randomUUID } = await import("crypto");
    const personId =
      sibling?.personId ?? current.personId ?? `person_${randomUUID()}`;

    const updates: any = { personId };
    if (type === "email") {
      updates.email = normalized;
      updates.emailVerified = true;
    } else {
      updates.phone = normalized;
      updates.phoneVerified = true;
    }

    const updated = await prisma.contact.update({
      where: { id: contactId },
      data: updates,
      select: {
        id: true,
        email: true,
        phone: true,
        emailVerified: true,
        phoneVerified: true,
        personId: true,
      },
    });

    // Backfill sibling's personId so the link is bidirectional
    if (sibling && !sibling.personId) {
      await prisma.contact.update({
        where: { id: sibling.id },
        data: { personId },
      });
    }

    return res.json({
      outcome: sibling ? "auto_linked" : "attached",
      contact: updated,
      linkedTo: sibling?.id ?? null,
      source: source ?? "unknown",
    });
  } catch (err: any) {
    console.error("identity.capture error:", err);
    return res.status(500).json({ error: err?.message || "Failed to capture identity" });
  }
});

export default router;
