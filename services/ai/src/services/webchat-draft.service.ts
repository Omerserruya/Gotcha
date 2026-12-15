/**
 * A website-chat conversation exists from the visitor's first message, not
 * from opening the widget (prod 2026-11-09: 13 WEBCHAT conversations with no
 * message, two of them Smoovee's, sitting in the inbox).
 *
 * The bundle opens or resumes through /init. A returning visitor whose stored
 * conversation was closed made /init create a new, empty one on every such
 * open. Now /init answers with a DRAFT: a conversation id minted here and a
 * token that proves it, nothing written. The first /message (or "talk to a
 * person", or "continue on WhatsApp") creates the conversation under that
 * same id, so the widget's stored id, its poll and its socket all keep working
 * without a widget change.
 *
 * The token carries the widget's channel account and an HMAC over (id,
 * account): only a draft this server minted can be created, and only on the
 * widget it was minted for. No secret configured: null, and /init creates the
 * conversation as it always did.
 */
import crypto from "crypto";
import { getRedis } from "@chatcenter/shared";

const TOKEN_RE = /^sess_([0-9a-f]{32})_([A-Za-z0-9_-]{4,64})$/;
const ID_RE = /^c[0-9a-f]{24}$/;

function draftKey(): Buffer | null {
  const secret = process.env.CHANNEL_ENCRYPTION_KEY;
  return secret ? crypto.createHmac("sha256", secret).update("webchat-draft:v1").digest() : null;
}

function mac(key: Buffer, id: string, channelAccountId: string): string {
  return crypto.createHmac("sha256", key).update(`${id}|${channelAccountId}`).digest("hex").slice(0, 32);
}

/** A draft for this widget: { id, token }, or null when no key is configured. */
export function mintWebchatDraft(channelAccountId: string): { id: string; token: string } | null {
  const key = draftKey();
  if (!key || !channelAccountId) return null;
  const id = `c${crypto.randomBytes(12).toString("hex")}`;
  return { id, token: `sess_${mac(key, id, channelAccountId)}_${channelAccountId}` };
}

/** The channel account a genuine draft (id, token) was minted for; null otherwise. */
export function draftChannelAccount(id: unknown, token: unknown): string | null {
  if (typeof id !== "string" || typeof token !== "string" || !ID_RE.test(id)) return null;
  const m = TOKEN_RE.exec(token);
  const key = draftKey();
  if (!m || !key) return null;
  const want = Buffer.from(mac(key, id, m[2]));
  const got = Buffer.from(m[1]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? m[2] : null;
}

/**
 * An anonymous visitor has no name (2026-12-14). This was "Visitor from <host>" / "Website Visitor": English in a
 * Hebrew workspace, stored as the customer's name. The screen labels a nameless web visitor in the reader's language;
 * the site is already the widget's own. Kept as a function so both creation paths share the rule.
 */
export function visitorNameFromOrigin(_origin: unknown): string | null {
  return null;
}

/**
 * The name a visitor gave at /init, kept for the draft until its first message creates the conversation (2026-12-14:
 * the draft path dropped it, so a visitor who typed a name was stored nameless). Sanitized by the caller; one day;
 * every Redis call bounded (the shared client retries forever), and a slow or failed one just means no name.
 */
const DRAFT_NAME_TTL_S = 24 * 60 * 60;
const DRAFT_NAME_WAIT_MS = 300;
const draftNameKey = (id: string) => `webchat:draft-name:${id}`;
type NameStore = { set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>; get(key: string): Promise<string | null> };
function bounded<T>(p: Promise<T>, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((res) => { t = setTimeout(() => res(fallback), DRAFT_NAME_WAIT_MS); });
  return Promise.race([p.catch(() => fallback), late]).finally(() => t && clearTimeout(t));
}
export async function rememberDraftName(draftId: string, name: string | null | undefined, store: NameStore = getRedis() as any): Promise<void> {
  const n = String(name ?? "").trim();
  if (!draftId || !n) return;
  await bounded(store.set(draftNameKey(draftId), n, "EX", DRAFT_NAME_TTL_S).then(() => undefined), undefined);
}
export async function draftName(draftId: string, store: NameStore = getRedis() as any): Promise<string | null> {
  if (!draftId) return null;
  const v = await bounded(store.get(draftNameKey(draftId)), null);
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/**
 * Create the draft's conversation (first message). The widget must still be a
 * live WEBCHAT account. Two messages racing: the second finds the first's row.
 */
export async function createDraftConversation(
  db: any,
  opts: { id: string; token: string; channelAccountId: string; customerName: string | null },
): Promise<boolean> {
  const account = await db.channelAccount.findFirst({
    where: { id: opts.channelAccountId, channel: "WEBCHAT", connectionStatus: { in: ["CONNECTED", "PENDING"] } },
    select: { id: true, tenantId: true },
  });
  if (!account) return false;
  try {
    await db.conversation.create({
      data: {
        id: opts.id,
        tenantId: account.tenantId,
        channelAccountId: account.id,
        channel: "WEBCHAT",
        customerExternalId: opts.token,
        customerName: opts.customerName,
        status: "OPEN",
      },
    });
  } catch (err: any) {
    if (err?.code !== "P2002") throw err;
  }
  console.log(`[embedded-chat][draft] conversation created on first use conv=${opts.id}`);
  return true;
}
