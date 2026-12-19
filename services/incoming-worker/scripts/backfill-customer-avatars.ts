/**
 * One-off (Omer 2026-12-09): Instagram / Messenger profile pictures that are a Meta CDN link (they expire) or missing,
 * replaced by OUR stored copy, the same way every inbound message now does it (services/customer-avatar.ts): a link
 * still good is copied; otherwise the profile is read again with the Page / Instagram token and its picture copied.
 *
 * Scope: conversations on INSTAGRAM / MESSENGER updated in the last --days (default 30) whose customer_avatar_url is
 * not a stored upload. One profile read per customer (tenant, channel, PSID/IGSID); the result goes on the contact and
 * on every such conversation of that customer. A dead Meta link nothing replaced becomes null (the inbox shows
 * initials, not a broken image); the contact records avatarCheckedAt, so the worker waits a day before asking again.
 *
 * Paced for Meta: --delay-ms between profile reads (default 500). A rate-limit answer (Graph code 4, 17, 32, 613)
 * waits 60 s and retries, three times at most, then the run stops and says where.
 *
 * Only the scan across workspaces runs in withCrossTenantAccess; every read and write after it names its tenant.
 * Prints tenant ids and counts only: never a token, an id, a name or a link.
 *
 * Run inside the incoming-worker container (the uploads volume is there). The image has no scripts/ folder: copy this
 * file to /app/services/incoming-worker/scripts first.
 *   /app/node_modules/.bin/tsx scripts/backfill-customer-avatars.ts             # dry run: counts per workspace
 *   /app/node_modules/.bin/tsx scripts/backfill-customer-avatars.ts --apply     # write
 *   options: --days=30  --delay-ms=500  --tenant=<id>
 */
import path from "path";
import { prisma, withCrossTenantAccess, decryptCredentials } from "@chatcenter/shared";
import { isStoredAvatar, isMetaCdnUrl, metaLinkExpired, resolveStoredAvatar } from "../src/services/customer-avatar";
import { fetchMetaProfile } from "../src/services/meta-profile";

const db = prisma as any;
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.resolve(process.cwd(), "uploads");
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const RATE_LIMIT_WAIT_MS = 60_000;
const NOT_STORED = { OR: [{ customerAvatarUrl: null }, { NOT: { customerAvatarUrl: { startsWith: "/api/uploads/" } } }] };

const arg = (name: string, dflt: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? dflt;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Row { id: string; tenantId: string; channel: string; customerExternalId: string | null; channelAccountId: string | null; customerAvatarUrl: string | null }

type Kind = "meta_expired" | "meta_good" | "empty" | "other";
function kindOf(url: string | null): Kind {
  if (!url) return "empty";
  if (isMetaCdnUrl(url)) return metaLinkExpired(url) ? "meta_expired" : "meta_good";
  return "other";
}

async function main(write: boolean) {
  const days = Math.max(1, Number(arg("days", "30")) || 30);
  const delayMs = Math.max(0, Number(arg("delay-ms", "500")) || 0);
  const onlyTenant = arg("tenant", "");
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows: Row[] = await withCrossTenantAccess(() => db.conversation.findMany({
    where: { channel: { in: ["INSTAGRAM", "MESSENGER"] }, updatedAt: { gte: since }, ...(onlyTenant ? { tenantId: onlyTenant } : {}), ...NOT_STORED },
    select: { id: true, tenantId: true, channel: true, customerExternalId: true, channelAccountId: true, customerAvatarUrl: true },
    orderBy: { updatedAt: "desc" },
  }));

  // One customer = (tenant, channel, external id); its newest conversation's account reads the profile.
  const customers = new Map<string, { tenantId: string; channel: string; externalId: string; accountId: string | null; urls: Array<string | null> }>();
  const counts = new Map<string, Record<string, number>>();
  const bump = (t: string, k: string, n = 1) => { const c = counts.get(t) ?? {}; c[k] = (c[k] ?? 0) + n; counts.set(t, c); };
  for (const r of rows) {
    bump(r.tenantId, `${r.channel}:${kindOf(r.customerAvatarUrl)}`);
    if (!r.customerExternalId) { bump(r.tenantId, "no_customer_id"); continue; }
    const key = `${r.tenantId}|${r.channel}|${r.customerExternalId}`;
    const c = customers.get(key);
    if (c) { c.urls.push(r.customerAvatarUrl); if (!c.accountId) c.accountId = r.channelAccountId; }
    else customers.set(key, { tenantId: r.tenantId, channel: r.channel, externalId: r.customerExternalId, accountId: r.channelAccountId, urls: [r.customerAvatarUrl] });
  }
  for (const c of customers.values()) bump(c.tenantId, "customers");

  console.log(`[avatars] ${write ? "APPLY" : "DRY RUN"}: ${rows.length} conversations, ${customers.size} customers, last ${days} days, ${counts.size} workspaces`);
  for (const [t, c] of [...counts].sort()) console.log(`  tenant=${t} ${Object.entries(c).sort().map(([k, v]) => `${k}=${v}`).join(" ")}`);
  if (!write) return;

  const tokens = new Map<string, { token: string; pageId: string | null; igLogin: boolean } | null>();
  const tokenFor = async (tenantId: string, accountId: string | null) => {
    if (!accountId) return null;
    if (tokens.has(accountId)) return tokens.get(accountId)!;
    const a = await db.channelAccount.findFirst({ where: { id: accountId, tenantId }, select: { credentials: true, externalId: true } }).catch(() => null);
    const creds = typeof a?.credentials === "string" ? (() => { try { return decryptCredentials(a.credentials); } catch { return null; } })() : (a?.credentials as any);
    const v = creds?.accessToken ? { token: String(creds.accessToken), pageId: creds?.pageId || a?.externalId || null, igLogin: !!creds?.igLogin } : null;
    tokens.set(accountId, v);
    return v;
  };

  const out = new Map<string, Record<string, number>>();
  const done = (t: string, k: string, n = 1) => { const c = out.get(t) ?? {}; c[k] = (c[k] ?? 0) + n; out.set(t, c); };
  let i = 0;
  for (const c of customers.values()) {
    i++;
    const auth = await tokenFor(c.tenantId, c.accountId);
    const contact = await db.contact.findFirst({ where: { tenantId: c.tenantId, channel: c.channel, externalId: c.externalId }, select: { id: true, avatarUrl: true, metadata: true } }).catch(() => null);
    let rateLimited = 0;
    let profileRead = false;
    let stored: string | null = null;
    for (;;) {
      let code: number | null = null;
      stored = await resolveStoredAvatar([contact?.avatarUrl, ...c.urls], async () => {
        if (!auth) return null;
        profileRead = true;
        const p = await fetchMetaProfile(c.externalId, auth.token, c.channel, auth.pageId ?? undefined, auth.igLogin);
        code = p.errorCode ?? null;
        return p.avatarUrl;
      }, { uploadsDir: UPLOADS_DIR });
      if (stored || code === null || !RATE_LIMIT_CODES.has(code)) break;
      if (++rateLimited > 3) {
        console.log(`[avatars] Meta rate limit persists: stopped after ${i - 1} of ${customers.size} customers. Run again later; done ones are skipped.`);
        return report(out);
      }
      console.log(`[avatars] Meta rate limit (code ${code}): waiting ${RATE_LIMIT_WAIT_MS / 1000}s (${rateLimited}/3)`);
      await sleep(RATE_LIMIT_WAIT_MS);
    }
    const now = new Date().toISOString();
    if (stored) {
      if (contact && !isStoredAvatar(contact.avatarUrl)) {
        await db.contact.updateMany({ where: { id: contact.id, tenantId: c.tenantId }, data: { avatarUrl: stored } });
      }
      const u = await db.conversation.updateMany({ where: { tenantId: c.tenantId, channel: c.channel, customerExternalId: c.externalId, ...NOT_STORED }, data: { customerAvatarUrl: stored } });
      done(c.tenantId, `${c.channel}:stored`); done(c.tenantId, "conversations_updated", u.count ?? 0);
    } else {
      // Nothing to store: a dead Meta link goes (initials, not a broken image), only after the profile was asked.
      if (profileRead) {
        const dead = c.urls.some((x) => !!x && isMetaCdnUrl(x) && metaLinkExpired(x));
        const goodLeft = c.urls.some((x) => !!x && isMetaCdnUrl(x) && !metaLinkExpired(x));
        if (dead && !goodLeft) {
          const u = await db.conversation.updateMany({
            where: { tenantId: c.tenantId, channel: c.channel, customerExternalId: c.externalId, customerAvatarUrl: { not: null }, NOT: { customerAvatarUrl: { startsWith: "/api/uploads/" } } },
            data: { customerAvatarUrl: null },
          });
          // Only when no link is still good (one that failed to copy is left for the worker to try again).
          done(c.tenantId, "dead_link_cleared", u.count ?? 0);
        }
        done(c.tenantId, `${c.channel}:no_picture`);
      } else done(c.tenantId, auth ? `${c.channel}:link_not_copied` : `${c.channel}:no_token`);
    }
    if (contact && profileRead) {
      const meta = contact.metadata && typeof contact.metadata === "object" && !Array.isArray(contact.metadata) ? contact.metadata : {};
      await db.contact.updateMany({ where: { id: contact.id, tenantId: c.tenantId }, data: { metadata: { ...meta, avatarCheckedAt: now } } }).catch(() => {});
    }
    if (profileRead && delayMs) await sleep(delayMs);
    if (i % 25 === 0) console.log(`[avatars] ${i}/${customers.size}`);
  }
  report(out);
}

function report(out: Map<string, Record<string, number>>) {
  console.log(`[avatars] result per workspace:`);
  for (const [t, c] of [...out].sort()) console.log(`  tenant=${t} ${Object.entries(c).sort().map(([k, v]) => `${k}=${v}`).join(" ")}`);
}

main(process.argv.includes("--apply"))
  .catch((e) => { console.error(`[avatars] failed: ${String(e?.message ?? e).slice(0, 200)}`); process.exitCode = 1; })
  .finally(() => db.$disconnect?.());
