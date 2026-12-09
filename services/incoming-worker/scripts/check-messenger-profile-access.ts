/**
 * Read-only check (2026-12-09): can this app read a Messenger customer's profile picture?
 *
 * Meta needs the Business Asset User Profile Access feature for a PSID's name and profile_pic. This picks the most
 * recently updated MESSENGER conversation that has a channel account, reads its PSID and that Page's token inside the
 * container, and makes ONE Graph call. It prints only "ok" (and whether a picture came back), or the Graph error
 * code and subcode. Never the token, the PSID, a name, or a tenant id. Writes nothing.
 *
 * Run inside the incoming-worker container (the image has no scripts/ folder: copy the file to
 * /app/services/incoming-worker/scripts first):
 *   /app/node_modules/.bin/tsx scripts/check-messenger-profile-access.ts
 */
import axios from "axios";
import { prisma, withCrossTenantAccess, decryptCredentials, metaGraphBaseUrl } from "@chatcenter/shared";

async function main() {
  const db = prisma as any;
  const conv: any = await withCrossTenantAccess(() => db.conversation.findFirst({
    where: { channel: "MESSENGER", channelAccountId: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: { tenantId: true, customerExternalId: true, channelAccountId: true },
  }));
  if (!conv?.customerExternalId) { console.log("no Messenger conversation with an account"); return; }
  const account = await db.channelAccount.findFirst({ where: { id: conv.channelAccountId, tenantId: conv.tenantId }, select: { credentials: true } });
  const creds = typeof account?.credentials === "string" ? decryptCredentials(account.credentials) : (account?.credentials as any);
  const token = creds?.accessToken;
  if (!token) { console.log("no page token on that account"); return; }
  try {
    const r = await axios.get(`${metaGraphBaseUrl(process.env.FACEBOOK_API_URL)}/${conv.customerExternalId}`, {
      params: { fields: "first_name,profile_pic", access_token: token },
      timeout: 10_000,
    });
    console.log(`ok picture=${typeof r.data?.profile_pic === "string" && r.data.profile_pic ? "yes" : "no"} name=${r.data?.first_name ? "yes" : "no"}`);
  } catch (err: any) {
    const e = err?.response?.data?.error;
    console.log(e ? `graph error code=${e.code ?? "-"} subcode=${e.error_subcode ?? "-"} type=${e.type ?? "-"}` : `request failed: ${err?.code ?? "unknown"}`);
  }
}

main().catch((e) => { console.log(`failed: ${String(e?.code ?? e?.name ?? "error")}`); process.exitCode = 1; }).finally(() => (prisma as any).$disconnect?.());
