/**
 * Read-only check (2026-12-09): can this app read a Messenger customer's profile picture?
 *
 * Meta needs the Business Asset User Profile Access feature for a PSID's name and profile_pic. For up to 3 recent
 * MESSENGER conversations, each from a different channel account, inside the container:
 *   1. GET /me?fields=id with that account's token: is it the account's Page (the token and the PSID belong together)?
 *   2. GET /<psid>?fields=first_name,profile_pic.
 * Prints per case only: whether the token's id equals the account's page id (yes/no), and "ok" (picture/name yes/no)
 * or the Graph error code, subcode and type. Never the token, the PSID, a page id, a name or a tenant id. Writes
 * nothing.
 *
 * Run inside the incoming-worker container (the image has no scripts/ folder: copy the file to
 * /app/services/incoming-worker/scripts first):
 *   /app/node_modules/.bin/tsx scripts/check-messenger-profile-access.ts
 */
import axios from "axios";
import { prisma, withCrossTenantAccess, decryptCredentials, metaGraphBaseUrl } from "@chatcenter/shared";

const GRAPH = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);

function graphError(err: any): string {
  const e = err?.response?.data?.error;
  return e ? `error code=${e.code ?? "-"} subcode=${e.error_subcode ?? "-"} type=${e.type ?? "-"}` : `request failed: ${err?.code ?? "unknown"}`;
}

async function main() {
  const db = prisma as any;
  const convs: any[] = await withCrossTenantAccess(() => db.conversation.findMany({
    where: { channel: "MESSENGER", channelAccountId: { not: null }, customerExternalId: { not: null } },
    orderBy: { updatedAt: "desc" },
    take: 200,
    select: { tenantId: true, customerExternalId: true, channelAccountId: true },
  }));
  const picked: any[] = [];
  const seen = new Set<string>();
  for (const c of convs) {
    if (seen.has(c.channelAccountId)) continue;
    seen.add(c.channelAccountId);
    picked.push(c);
    if (picked.length >= 3) break;
  }
  if (!picked.length) { console.log("no Messenger conversation with an account"); return; }
  let n = 0;
  for (const conv of picked) {
    n++;
    const account = await db.channelAccount.findFirst({ where: { id: conv.channelAccountId, tenantId: conv.tenantId }, select: { credentials: true, externalId: true } });
    let creds: any = null;
    try { creds = typeof account?.credentials === "string" ? decryptCredentials(account.credentials) : account?.credentials; } catch { creds = null; }
    const token = creds?.accessToken;
    if (!token) { console.log(`case ${n}: no page token on that account`); continue; }
    const pageId = String(creds?.pageId || account?.externalId || "");
    let pair = "unknown";
    try {
      const me = await axios.get(`${GRAPH}/me`, { params: { fields: "id", access_token: token }, timeout: 10_000 });
      pair = pageId && String(me.data?.id ?? "") === pageId ? "yes" : "no";
    } catch (err) {
      pair = `me ${graphError(err)}`;
    }
    let profile: string;
    try {
      const r = await axios.get(`${GRAPH}/${conv.customerExternalId}`, { params: { fields: "first_name,profile_pic", access_token: token }, timeout: 10_000 });
      profile = `ok picture=${typeof r.data?.profile_pic === "string" && r.data.profile_pic ? "yes" : "no"} name=${r.data?.first_name ? "yes" : "no"}`;
    } catch (err) {
      profile = graphError(err);
    }
    console.log(`case ${n}: token_is_page=${pair} profile: ${profile}`);
  }
}

main().catch((e) => { console.log(`failed: ${String(e?.code ?? e?.name ?? "error")}`); process.exitCode = 1; }).finally(() => (prisma as any).$disconnect?.());
