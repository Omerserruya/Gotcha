import { Job } from "bullmq";
import axios from "axios";
import {
  prisma,
  createWorker,
  channelHealthQueue,
  decryptCredentials,
  encryptCredentials, metaGraphBaseUrl, whatsappNumberDetails, readWhatsAppNumber, MetaWhatsAppClient, messagingCanSend, isCallingError } from "@chatcenter/shared";
import { withErrorCode, errorCodeOf, clearOwnError } from "../lib/error-code";
import { afterNumberRead, onWhatsAppAccessRemoved } from "../services/whatsapp-access";

const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);

// The number as Meta shows it, read the same way auth's "refresh from Meta"
// reads it (one shared function, 2026-10-09).
export { whatsappNumberDetails };
// Intentionally OUTSIDE central Meta versioning: graph.instagram.com
// (Instagram Login) rejects version-prefixed paths. See meta-graph-version.ts.
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";
const META_APP_ID = process.env.META_APP_ID || "";
const META_APP_SECRET = process.env.META_APP_SECRET || "";
// Same Graph scopes the Outlook OAuth callback requested (channels.ts) - the
// refresh grant must ask for the identical scope set to get a usable token back.
const OUTLOOK_SCOPES =
  "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/User.Read offline_access";

interface ChannelHealthJob {
  type: "health_check" | "token_refresh" | "gmail_watch_renew" | "whatsapp_access_removed";
  /** whatsapp_access_removed only: the WABA Meta named, and its event. */
  wabaId?: string;
  event?: string;
}

export async function processChannelHealth(job: Job<ChannelHealthJob>): Promise<void> {
  const { type } = job.data;

  if (type === "health_check") {
    await runHealthCheck();
    // Outlook is not a Meta channel and is skipped by runHealthCheck's
    // debug_token path; it gets its own refresh-then-probe pass so its badge
    // reflects the real token state instead of a stale/self-inflicted status.
    await runOutlookHealth();
  } else if (type === "token_refresh") {
    await runTokenRefresh();
  } else if (type === "gmail_watch_renew") {
    await runGmailWatchRenewal();
  } else if (type === "whatsapp_access_removed") {
    // Forwarded by the webhook: Meta removed our app from a business's
    // WhatsApp account (2026-11-22).
    await onWhatsAppAccessRemoved({ wabaId: job.data.wabaId, event: job.data.event });
  }
}

// ─── Health Check ────────────────────────────────────────────

export async function runHealthCheck(): Promise<void> {
  console.log("[channel-health] Running health check...");

  // Only check Meta channels - Facebook's debug_token API doesn't apply to Gmail/Outlook/Slack
  //
  // ERROR rows are included for the same reason Outlook includes them: a Meta
  // channel breaks for reasons the OWNER fixes outside our product - a page
  // grant revoked in Business Settings, an app permission removed, an admin
  // role lost. Checking only CONNECTED rows made ERROR a one-way door: the
  // channel was never probed again, `lastHealthCheck` froze at the minute it
  // broke, and re-granting the permission on Facebook changed nothing here.
  // A user-initiated disconnect uses DISCONNECTED, not ERROR, so nothing a
  // person deliberately turned off is resurrected by this.
  const accounts = await prisma.channelAccount.findMany({
    where: {
      connectionStatus: { in: ["CONNECTED", "ERROR"] },
      isActive: true,
      channel: { in: ["WHATSAPP", "MESSENGER", "INSTAGRAM"] },
    },
  });

  if (!META_APP_ID || !META_APP_SECRET) {
    console.warn("[channel-health] META_APP_ID or META_APP_SECRET not configured, skipping health check");
    return;
  }

  let checked = 0;
  let errors = 0;
  let recovered = 0;

  for (const account of accounts) {
    try {
      let credentials: any;
      try {
        credentials = typeof account.credentials === "string"
          ? decryptCredentials(account.credentials as string)
          : account.credentials;
      } catch {
        // If decryption fails, credentials might be stored unencrypted (legacy)
        credentials = account.credentials;
      }

      const accessToken = credentials?.accessToken;
      if (!accessToken) {
        await prisma.channelAccount.update({
          where: { id: account.id },
          data: {
            connectionStatus: "ERROR",
            lastError: "No access token found",
            lastHealthCheck: new Date(),
          },
        });
        errors++;
        continue;
      }

      // Instagram-Login accounts hold an IG-user token that can't be validated
      // via Facebook's debug_token. Probe graph.instagram.com/me instead.
      // No subscription re-check here (2026-10-09): Meta documents only the
      // POST on /me/subscribed_apps for Instagram Login, no read whose answer
      // we can verify, and guessing would mark healthy accounts broken.
      if (credentials?.igLogin) {
        try {
          await axios.get(`${IG_API_URL}/me`, {
            params: { fields: "user_id", access_token: accessToken },
          });
          // A passing probe is the only evidence that matters: whatever broke
          // this channel has been fixed at Meta, so clear the error with it.
          if (account.connectionStatus === "ERROR") recovered++;
          await prisma.channelAccount.update({
            where: { id: account.id },
            data: { connectionStatus: "CONNECTED", lastError: null, lastHealthCheck: new Date() },
          });
        } catch (igErr: any) {
          await prisma.channelAccount.update({
            where: { id: account.id },
            data: {
              connectionStatus: "ERROR",
              lastError: igErr.response?.data?.error?.message || "Instagram token is invalid or expired",
              lastHealthCheck: new Date(),
            },
          });
          errors++;
        }
        checked++;
        continue;
      }

      const debugResponse = await axios.get(`${FB_API_URL}/debug_token`, {
        params: { input_token: accessToken },
        headers: { Authorization: `Bearer ${META_APP_ID}|${META_APP_SECRET}` },
      });

      const tokenData = debugResponse.data?.data;
      const isValid = tokenData?.is_valid === true;

      if (isValid) {
        const updateData: any = {
          lastHealthCheck: new Date(),
          // Same recovery rule as Instagram above and Outlook below.
          connectionStatus: "CONNECTED",
          lastError: null,
        };
        if (tokenData.expires_at && tokenData.expires_at > 0) {
          updateData.tokenExpiresAt = new Date(tokenData.expires_at * 1000);
        }
        // A WhatsApp number's own details, so the channels screen can show the
        // number (it was fetched at connect and dropped, 2026-10-09). One read,
        // never a write to Meta.
        //
        // The same read is the only proof that our app still reaches the
        // number: the token stays valid after a business removes us at Meta
        // (2026-11-22). So for WhatsApp the status follows the read, not the
        // token alone: refused twice in a row is the error state, and a row in
        // that state leaves it only on a read that succeeds. A read that fails
        // for any other reason changes nothing else, as before.
        let becameUnreadable = false;
        if (account.channel === "WHATSAPP") {
          const step = afterNumberRead(account, await readWhatsAppNumber(account.externalId, accessToken));
          updateData.connectionStatus = step.connectionStatus;
          updateData.lastError = step.lastError;
          if (step.platformMeta) updateData.platformMeta = step.platformMeta;
          becameUnreadable = step.becameUnreadable;
          // The number's own health, read again (2026-11-30, prod: all 8 numbers DEGRADED with can_send_message
          // BLOCKED from the read taken in the seconds after registration, while traffic flowed). Never fails the tick.
          if (step.connectionStatus === "CONNECTED") await refreshNumberHealth(account.id, accessToken).catch((err: any) => console.warn(`[channel-health] number health read failed for ${account.externalId}:`, err?.message));
        }
        // A valid Page token says nothing about whether messages still reach
        // us: the Page can drop our app while the token lives on (2026-10-09).
        if (account.channel === "MESSENGER") {
          updateData.lastError = await messengerSubscriptionError(account.externalId, accessToken, account.lastError);
        }
        await prisma.channelAccount.update({
          where: { id: account.id },
          data: updateData,
        });
        if (updateData.connectionStatus === "ERROR") errors++;
        else if (account.connectionStatus === "ERROR") recovered++;
        if (becameUnreadable) {
          console.warn(`[channel-health] WhatsApp number ${account.externalId}: Meta refused two reads in a row, set to ERROR (WHATSAPP_NUMBER_UNREADABLE)`);
        }
      } else {
        await prisma.channelAccount.update({
          where: { id: account.id },
          data: {
            connectionStatus: "ERROR",
            lastError: tokenData?.error?.message || "Token is invalid or expired",
            lastHealthCheck: new Date(),
          },
        });
        errors++;
      }

      checked++;
    } catch (err: any) {
      console.warn(`[channel-health] Check failed for ${account.channel}:${account.externalId}:`, err.message);
      errors++;
    }
  }

  console.log(`[channel-health] Health check complete: ${checked} checked, ${errors} errors, ${recovered} recovered, ${accounts.length} total`);
}

// Read-only: GET the Page's subscribed apps and look for ours. Returns the
// lastError the row should carry. A failed READ is no evidence either way, so
// it keeps whatever code is stored and drops only free text, as before.
export async function messengerSubscriptionError(
  pageId: string,
  pageToken: string,
  stored: string | null | undefined,
): Promise<string | null> {
  let apps: any[];
  try {
    const resp = await axios.get(`${FB_API_URL}/${pageId}/subscribed_apps`, {
      params: { access_token: pageToken },
    });
    apps = Array.isArray(resp.data?.data) ? resp.data.data : [];
  } catch (err: any) {
    console.warn(`[channel-health] Messenger subscribed_apps read failed for ${pageId}:`, err.response?.data?.error?.message || err.message);
    return errorCodeOf(stored) ? (stored as string) : null;
  }
  const listed = apps.some((a) => String(a?.id) === META_APP_ID);
  return listed ? clearOwnError(stored, "SUBSCRIBE_FAILED") : withErrorCode("SUBSCRIBE_FAILED");
}

// ─── Token Refresh ───────────────────────────────────────────

async function runTokenRefresh(): Promise<void> {
  console.log("[channel-health] Running token refresh...");

  if (!META_APP_ID || !META_APP_SECRET) {
    console.warn("[channel-health] META_APP_ID or META_APP_SECRET not configured, skipping refresh");
    return;
  }

  // Find channels with tokens expiring within 7 days
  const sevenDaysFromNow = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const accounts = await prisma.channelAccount.findMany({
    where: {
      connectionStatus: "CONNECTED",
      isActive: true,
      tokenExpiresAt: { not: null, lte: sevenDaysFromNow },
      // Only Messenger and Instagram have expiring tokens
      channel: { in: ["MESSENGER", "INSTAGRAM"] },
    },
  });

  let refreshed = 0;
  let failed = 0;

  for (const account of accounts) {
    try {
      let credentials: any;
      try {
        credentials = typeof account.credentials === "string"
          ? decryptCredentials(account.credentials as string)
          : account.credentials;
      } catch {
        credentials = account.credentials;
      }

      const currentToken = credentials?.accessToken;
      if (!currentToken) continue;

      // Instagram-Login long-lived tokens refresh via graph.instagram.com with
      // ig_refresh_token (no app id/secret), not the Facebook fb_exchange_token flow.
      const response = credentials?.igLogin
        ? await axios.get(`${IG_API_URL}/refresh_access_token`, {
            params: { grant_type: "ig_refresh_token", access_token: currentToken },
          })
        : await axios.get(`${FB_API_URL}/oauth/access_token`, {
            params: {
              grant_type: "fb_exchange_token",
              client_id: META_APP_ID,
              client_secret: META_APP_SECRET,
              fb_exchange_token: currentToken,
            },
          });

      const newToken = response.data.access_token;
      const expiresIn = response.data.expires_in || 5184000; // 60 days default
      const newExpiresAt = new Date(Date.now() + expiresIn * 1000);

      if (newToken) {
        // Update credentials with new token
        const updatedCredentials = { ...credentials, accessToken: newToken };

        await prisma.channelAccount.update({
          where: { id: account.id },
          data: {
            credentials: encryptCredentials(updatedCredentials),
            tokenExpiresAt: newExpiresAt,
            lastError: null,
          },
        });

        refreshed++;
        console.log(`[channel-health] Refreshed token for ${account.channel}:${account.externalId}, expires: ${newExpiresAt.toISOString()}`);
      }
    } catch (err: any) {
      failed++;
      const errorMsg = err.response?.data?.error?.message || err.message;
      console.error(`[channel-health] Token refresh failed for ${account.channel}:${account.externalId}:`, errorMsg);

      // Don't immediately mark as ERROR - the old token might still work
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: { lastError: `Token refresh failed: ${errorMsg}` },
      });
    }
  }

  console.log(`[channel-health] Token refresh complete: ${refreshed} refreshed, ${failed} failed, ${accounts.length} total`);
}

// ─── Gmail Watch Renewal ─────────────────────────────────────
//
// Gmail `users.watch` registrations expire after a maximum of 7 days. Google
// recommends re-arming at least daily. The push subscription itself is
// permanent (GCP-side); only the per-mailbox watch lapses, after which Gmail
// silently stops publishing to the topic. This job refreshes each connected
// Gmail account's OAuth access token (they expire hourly, so the stored one is
// almost always stale here) and re-issues the watch against GMAIL_PUBSUB_TOPIC.

async function refreshGoogleAccessToken(creds: {
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
}): Promise<string | null> {
  if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) return null;
  const resp = await axios.post(
    "https://oauth2.googleapis.com/token",
    new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
  );
  return resp.data?.access_token || null;
}

export async function runGmailWatchRenewal(): Promise<void> {
  console.log("[channel-health] Running Gmail watch renewal...");

  // Read per run, not at load, so a topic added to the env is seen without a
  // code change (and the no-topic path is testable).
  const topic = process.env.GMAIL_PUBSUB_TOPIC || "";

  const accounts = await prisma.channelAccount.findMany({
    where: { connectionStatus: "CONNECTED", isActive: true, channel: "GMAIL" },
  });

  // No topic means no watch can exist, so mail cannot arrive. Skipping
  // silently left these mailboxes CONNECTED with no error (2026-10-09).
  if (!topic) {
    console.warn("[channel-health] GMAIL_PUBSUB_TOPIC not configured, marking Gmail accounts WATCH_FAILED");
    for (const account of accounts) {
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: { lastError: withErrorCode("WATCH_FAILED", "Connected, but new mail cannot arrive: no Gmail Pub/Sub topic is configured.") },
      }).catch(() => {});
    }
    return;
  }

  let renewed = 0;
  let failed = 0;

  for (const account of accounts) {
    try {
      let credentials: any;
      try {
        credentials = typeof account.credentials === "string"
          ? decryptCredentials(account.credentials as string)
          : account.credentials;
      } catch {
        credentials = account.credentials;
      }

      // Refresh the access token (Gmail tokens last ~1h; the stored one is stale).
      const freshToken = await refreshGoogleAccessToken(credentials || {});
      if (!freshToken) {
        failed++;
        console.warn(`[channel-health] Gmail watch renewal skipped for ${account.externalId}: missing refresh credentials`);
        await prisma.channelAccount.update({
          where: { id: account.id },
          data: { lastError: withErrorCode("WATCH_FAILED", "Connected, but new mail cannot arrive: the Gmail watch cannot be renewed without refresh credentials.") },
        });
        continue;
      }

      // Re-arm the watch on the env-configured topic (dev vs prod isolation).
      const watchResp = await axios.post(
        "https://gmail.googleapis.com/gmail/v1/users/me/watch",
        { topicName: topic, labelIds: ["INBOX"] },
        { headers: { Authorization: `Bearer ${freshToken}`, "Content-Type": "application/json" } },
      );

      // Persist the refreshed access token so the webhook's history fetches keep
      // working, plus the new watch expiration for observability. Leave
      // platformMeta.lastHistoryId untouched - the push handler advances it.
      const updatedCredentials = { ...credentials, accessToken: freshToken };
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: {
          credentials: encryptCredentials(updatedCredentials),
          lastError: clearOwnError(account.lastError, "WATCH_FAILED"),
          platformMeta: {
            ...((account.platformMeta as Record<string, unknown>) || {}),
            watchExpiration: watchResp.data?.expiration ?? null,
          },
        },
      });

      renewed++;
      console.log(`[channel-health] Gmail watch renewed for ${account.externalId}, expires: ${watchResp.data?.expiration}`);
    } catch (err: any) {
      failed++;
      const errorMsg = err.response?.data?.error?.message || err.message;
      console.error(`[channel-health] Gmail watch renewal failed for ${account.externalId}:`, errorMsg);
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: { lastError: withErrorCode("WATCH_FAILED", `Connected, but new mail cannot arrive: the Gmail watch could not be renewed (${errorMsg}).`) },
      }).catch(() => {});
    }
  }

  console.log(`[channel-health] Gmail watch renewal complete: ${renewed} renewed, ${failed} failed, ${accounts.length} total`);
}

// ─── Outlook Health + Token Refresh ──────────────────────────
//
// Microsoft Graph access tokens live ~1h, so the token stored at connect time
// is almost always stale by the time this worker runs. Unlike Meta channels,
// Outlook cannot be validated with Facebook's debug_token, and it was NOT
// covered by any refresh or health path before - which produced two wrong
// states: a self-inflicted ERROR ~1h after connect (an expired-but-refreshable
// token), and a stale CONNECTED badge on a genuinely-dead channel that nothing
// ever re-checked. This pass refreshes the token FIRST (using the long-lived
// refresh token stored at connect), then probes /me, so the persisted status is
// the truth: valid refresh token -> CONNECTED, revoked -> ERROR.

interface OutlookRefreshResult {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
}

// Exchange the stored refresh token for a fresh access token. `post` is
// injectable so the exchange (endpoint, params, expiry math, refresh-token
// rotation) is unit-testable without network or prisma.
export async function refreshOutlookAccessToken(
  creds: { refreshToken?: string; clientId?: string; clientSecret?: string; tenantIdAzure?: string },
  post: (url: string, body: string, config: unknown) => Promise<{ data?: any }> = (url, body, config) => axios.post(url, body, config as any),
): Promise<OutlookRefreshResult | null> {
  if (!creds.refreshToken || !creds.clientId || !creds.clientSecret) return null;
  const tenant = creds.tenantIdAzure || "common";
  const resp = await post(
    `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: "refresh_token",
      scope: OUTLOOK_SCOPES,
    }).toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
  );
  const accessToken = resp.data?.access_token;
  if (!accessToken) return null;
  return {
    accessToken,
    // Azure rotates the refresh token on some grants; persist the new one when present.
    refreshToken: resp.data?.refresh_token,
    expiresIn: resp.data?.expires_in || 3600,
  };
}

// Graph's ceiling for a mail subscription is about 4230 minutes; stay under it.
const OUTLOOK_SUBSCRIPTION_MINUTES = 4200;
// Renew when the subscription has less than a day left, so one missed 6-hour
// run never lets it lapse.
const OUTLOOK_RENEW_WITHIN_MS = 24 * 60 * 60 * 1000;

export type OutlookSubscriptionResult =
  | { outcome: "not_due" }
  | { outcome: "renewed"; platformMeta: Record<string, unknown> }
  | { outcome: "failed"; lastError: string };

// Renew, never create: creating needs the webhook URL and the clientState,
// which auth's connect owns. A missing subscription is reported, not fixed.
export async function renewOutlookSubscription(
  platformMeta: unknown,
  accessToken: string,
  now: number = Date.now(),
): Promise<OutlookSubscriptionResult> {
  const meta = (platformMeta && typeof platformMeta === "object" ? platformMeta : {}) as Record<string, unknown>;
  const subId = typeof meta.subscriptionId === "string" ? meta.subscriptionId : "";
  if (!subId) {
    return {
      outcome: "failed",
      lastError: withErrorCode("OUTLOOK_SUBSCRIPTION_FAILED", "Connected, but new mail cannot arrive: this mailbox has no Outlook mail subscription."),
    };
  }

  // Older rows carry no expiry; an unreadable one counts as missing. Both renew.
  const expiresAt = typeof meta.subscriptionExpiresAt === "string" ? Date.parse(meta.subscriptionExpiresAt) : NaN;
  if (Number.isFinite(expiresAt) && expiresAt - now > OUTLOOK_RENEW_WITHIN_MS) return { outcome: "not_due" };

  const requested = new Date(now + OUTLOOK_SUBSCRIPTION_MINUTES * 60 * 1000).toISOString();
  try {
    const resp = await axios.patch(
      `https://graph.microsoft.com/v1.0/subscriptions/${encodeURIComponent(subId)}`,
      { expirationDateTime: requested },
      { headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" } },
    );
    // Graph answers with the expiry it actually set; trust that over our ask.
    const granted = typeof resp?.data?.expirationDateTime === "string" ? resp.data.expirationDateTime : requested;
    return { outcome: "renewed", platformMeta: { ...meta, subscriptionExpiresAt: granted } };
  } catch (err: any) {
    const msg = err.response?.data?.error?.message || err.message;
    console.warn(`[channel-health] Outlook subscription renew failed for ${subId}:`, msg);
    const sentence = err.response?.status === 404
      ? "Connected, but new mail cannot arrive: the Outlook mail subscription no longer exists."
      : `Connected, but new mail cannot arrive: the Outlook mail subscription could not be renewed (${msg}).`;
    return { outcome: "failed", lastError: withErrorCode("OUTLOOK_SUBSCRIPTION_FAILED", sentence) };
  }
}

export async function runOutlookHealth(): Promise<void> {
  console.log("[channel-health] Running Outlook health...");

  // Include ERROR rows so a channel whose token merely lapsed can RECOVER once
  // its refresh token works again. A user-initiated disconnect uses DISCONNECTED,
  // not ERROR, so it is not resurrected here.
  const accounts = await prisma.channelAccount.findMany({
    where: { isActive: true, channel: "OUTLOOK", connectionStatus: { in: ["CONNECTED", "ERROR"] } },
  });

  let ok = 0, recovered = 0, errors = 0;

  for (const account of accounts) {
    let credentials: any;
    try {
      credentials = typeof account.credentials === "string"
        ? decryptCredentials(account.credentials as string)
        : account.credentials;
    } catch {
      credentials = account.credentials;
    }

    try {
      const refreshed = await refreshOutlookAccessToken(credentials || {});
      if (!refreshed) {
        await prisma.channelAccount.update({
          where: { id: account.id },
          data: { connectionStatus: "ERROR", lastError: "Outlook: missing refresh credentials", lastHealthCheck: new Date() },
        });
        errors++;
        continue;
      }

      // Probe with the FRESH token - proves the mailbox is actually reachable,
      // not just that the token endpoint returned something.
      await axios.get("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${refreshed.accessToken}` },
      });

      const updatedCredentials = {
        ...credentials,
        accessToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
      };
      // The token is fine; now whether mail can still ARRIVE. Graph drops a
      // mail subscription after ~3 days unless renewed, and nothing renewed it
      // reliably before (2026-10-09). A failure here never flips the status.
      const subscription = await renewOutlookSubscription(account.platformMeta, refreshed.accessToken);
      const wasError = account.connectionStatus === "ERROR";
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: {
          credentials: encryptCredentials(updatedCredentials),
          tokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000),
          connectionStatus: "CONNECTED",
          lastError: subscription.outcome === "failed"
            ? subscription.lastError
            : clearOwnError(account.lastError, "OUTLOOK_SUBSCRIPTION_FAILED"),
          ...(subscription.outcome === "renewed" ? { platformMeta: subscription.platformMeta } : {}),
          lastHealthCheck: new Date(),
        },
      });
      ok++;
      if (wasError) recovered++;
    } catch (err: any) {
      const msg = err.response?.data?.error?.message || err.message;
      await prisma.channelAccount.update({
        where: { id: account.id },
        data: { connectionStatus: "ERROR", lastError: `Outlook token is invalid or expired: ${msg}`, lastHealthCheck: new Date() },
      });
      errors++;
    }
  }

  console.log(`[channel-health] Outlook health complete: ${ok} ok (${recovered} recovered), ${errors} errors, ${accounts.length} total`);
}

// ─── A WhatsApp number's health, read again ──────────────────

type NumberState = "ONBOARDING" | "ACTION_REQUIRED" | "CONNECTED" | "DEGRADED" | "FAILED" | "DISCONNECTED";
/** The onboarding sentence for a number that was not reachable then (auth onboarding.service): cleared once it is. */
export const NOT_REACHING_SENTENCE = "Incoming messages are not reaching GOTCHA yet.";

/**
 * The number's state from what is known now, the onboarding's own rule (auth onboarding.service): usable when its
 * webhook is subscribed and Meta does not block sending; LIMITED is a working number with a warning. A number in
 * onboarding, waiting on the customer, failed or disconnected keeps its state: this read never moves those.
 */
export function deriveNumberState(n: { state: string; webhookSubscribed: boolean; canSendMessage: string | null | undefined }): NumberState | null {
  if (!["CONNECTED", "DEGRADED"].includes(n.state)) return null;
  const usable = n.webhookSubscribed && n.canSendMessage !== "BLOCKED";
  return usable ? (n.canSendMessage === "LIMITED" ? "DEGRADED" : "CONNECTED") : "DEGRADED";
}

/**
 * A number's messaging verdict and next state from a health read. Messaging only: Meta folds the CALLING capability
 * into can_send_message, and 138024 ("calling cannot use SIP") kept all 8 prod numbers BLOCKED or LIMITED while
 * messages flowed (2026-12-01). The raw read stays in the snapshot.
 */
export function numberHealthVerdict(
  health: any,
  number: { state: string; webhookSubscribed: boolean; lastError?: string | null; healthSnapshot?: any },
): { canSend: string | null; next: NumberState | null; lastError: string | null | undefined } {
  const canSend = messagingCanSend(health) ?? health?.can_send_message ?? null;
  const next = deriveNumberState({ state: number.state, webhookSubscribed: number.webhookSubscribed, canSendMessage: canSend });
  return { canSend, next, lastError: numberLastError(health, number, next) };
}

/** Meta's own sentence for why messaging is limited or blocked: the first non-calling error of a non-available entity. */
export function metaMessagingReason(health: any): string | null {
  for (const e of Array.isArray(health?.entities) ? health.entities : []) {
    if (!e?.can_send_message || e.can_send_message === "AVAILABLE") continue;
    for (const err of Array.isArray(e.errors) ? e.errors : []) {
      if (isCallingError(err)) continue;
      const text = String(err?.error_description ?? "").trim();
      if (text) return text.slice(0, 300);
    }
  }
  return null;
}

/**
 * The lastError this read leaves, or undefined to leave it as it is. This read owns only what it can vouch for: an empty
 * value, the onboarding's "not reaching" sentence once the webhook is subscribed (inbound flows, so it is no longer
 * true), and a Meta sentence it wrote from the previous read. Anything else came from a writer that knows more.
 */
function numberLastError(health: any, number: { webhookSubscribed: boolean; lastError?: string | null; healthSnapshot?: any }, next: NumberState | null): string | null | undefined {
  const stored = number.lastError ?? null;
  const previousMeta = new Set<string>();
  for (const e of Array.isArray(number.healthSnapshot?.entities) ? number.healthSnapshot.entities : []) {
    for (const err of Array.isArray(e?.errors) ? e.errors : []) {
      const text = String(err?.error_description ?? "").trim();
      if (text) previousMeta.add(text.slice(0, 300));
    }
  }
  const owned = stored === null || (stored === NOT_REACHING_SENTENCE && number.webhookSubscribed) || previousMeta.has(stored);
  if (!owned) return undefined;
  if (stored === NOT_REACHING_SENTENCE && !number.webhookSubscribed) return undefined;
  const now = next === "DEGRADED" ? metaMessagingReason(health) : null;
  return now === stored ? undefined : now;
}

async function refreshNumberHealth(channelAccountId: string, accessToken: string): Promise<void> {
  const number = await prisma.whatsAppNumber.findFirst({ where: { channelAccountId }, select: { id: true, tenantId: true, phoneNumberId: true, state: true, webhookSubscribed: true, lastError: true, healthSnapshot: true } });
  if (!number) return;
  const client = new MetaWhatsAppClient({ accessToken });
  const res = await client.getHealthStatus(number.phoneNumberId);
  if (!res.ok) {
    await prisma.whatsAppNumber.updateMany({ where: { id: number.id, tenantId: number.tenantId }, data: { lastHealthCheck: new Date() } });
    return;
  }
  const { canSend, next, lastError } = numberHealthVerdict(res.value, number);
  await prisma.whatsAppNumber.updateMany({
    where: { id: number.id, tenantId: number.tenantId },
    data: {
      healthSnapshot: res.value as any,
      canSendMessage: canSend,
      lastHealthCheck: new Date(),
      ...(next ? { state: next as any } : {}),
      // The "not reaching" sentence goes once the webhook is subscribed; a DEGRADED number shows Meta's real reason.
      ...(lastError !== undefined ? { lastError } : {}),
    },
  });
  if (next && next !== number.state) console.log(`[channel-health] WhatsApp number ${number.phoneNumberId}: ${number.state} -> ${next} (can_send_message=${canSend ?? "-"})`);
}

// ─── Setup Repeatable Jobs + Start Worker ────────────────────

export async function startChannelHealthWorker(): Promise<void> {
  // Create repeatable jobs
  // Health check every 6 hours
  await channelHealthQueue.add(
    "health-check",
    { type: "health_check" },
    {
      repeat: { pattern: "0 */6 * * *" }, // Every 6 hours
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 },
    }
  );

  // Token refresh every 12 hours
  await channelHealthQueue.add(
    "token-refresh",
    { type: "token_refresh" },
    {
      repeat: { pattern: "0 3,15 * * *" }, // At 3am and 3pm
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 },
    }
  );

  // Gmail watch renewal once daily (watches expire after max 7 days)
  await channelHealthQueue.add(
    "gmail-watch-renew",
    { type: "gmail_watch_renew" },
    {
      repeat: { pattern: "0 2 * * *" }, // Daily at 2am
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 },
    }
  );

  // Start the worker
  createWorker<ChannelHealthJob>("channel-health", processChannelHealth, 1);

  console.log("[channel-health] Worker started with repeatable health check (6h, incl. Outlook refresh-and-probe and subscription renewal), token refresh (12h), Gmail watch renewal (daily)");
}
