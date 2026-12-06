/**
 * Per-number health and auto-repair.
 *
 * Phase 10. Two rules shape everything here:
 *
 *  1. **Health is per number.** Checking, reporting and repairing one number
 *     must never touch another. The blast radius of every function below is
 *     one `WhatsAppNumber` row and the Meta assets that number alone depends
 *     on. The single case where that is not naturally true - webhook
 *     subscription, which Meta scopes to the WABA rather than the number - is
 *     handled explicitly in `disconnectNumber`.
 *
 *  2. **Honesty over reassurance.** A number is reported healthy only when we
 *     have current evidence for every claim. "Webhooks active" means we read
 *     the subscription back from Meta, not that a POST returned 200 once.
 *
 * When something is wrong the customer gets the exact reason, Meta's own
 * response, and a repair button only when repair is actually possible.
 */

import { isCallingError, messagingCanSend } from "@chatcenter/shared";
import {
  prisma,
  decryptCredentials,
  getRedis,
  MetaWhatsAppClient,
  type MetaHealthStatus,
} from "@chatcenter/shared";
import type { WhatsAppNumber, WhatsAppNumberState } from "@prisma/client";
import { checkNumberHealth } from "./onboarding.service";

// ─── Reported shape ──────────────────────────────────────────

/** One line item on the number's health card. */
export interface HealthCheck {
  id: "CONNECTED" | "MESSAGING" | "WEBHOOKS" | "VERIFICATION" | "QUALITY" | "REGISTRATION";
  label: string;
  status: "PASS" | "WARN" | "FAIL" | "UNKNOWN";
  /** Plain sentence. Shown under the label when not PASS. */
  detail?: string;
  /** The sentence in Hebrew, when one is set for it (the card shows it on a Hebrew screen). */
  detailHe?: string;
  /** Meta's own remediation text, verbatim. Never rewritten. */
  metaSolution?: string;
  metaErrorCode?: number;
  /**
   * Does this stop messages flowing TODAY?
   *
   * The card leads with the blocking ones and files the rest under "worth
   * knowing". Without this every signal Meta emits arrived at the same weight -
   * an unregistered number sat in the same flat list as a SIP calling notice,
   * and the customer could not tell which one was the reason nothing worked.
   */
  blocking?: boolean;
}

export type RepairAction =
  /** Re-subscribe our app to the WABA's webhooks. */
  | "RESUBSCRIBE_WEBHOOKS"
  /** Re-read every field from Meta and refresh the stored snapshot. */
  | "REFRESH_STATUS"
  /**
   * Ask Meta to send the business's history, for a Coexistence number that was
   * onboarded before the pipeline knew to ask.
   *
   * Exists because the request is once-only and time-boxed: numbers connected
   * while the step was missing are still eligible for up to 24 hours after
   * onboarding, and this is the only way to claim that window without making
   * the customer offboard in the WhatsApp Business app and start again.
   */
  | "REQUEST_HISTORY_SYNC";

export interface NumberHealthReport {
  numberId: string;
  phoneNumberId: string;
  displayPhoneNumber?: string | null;
  verifiedName?: string | null;
  state: WhatsAppNumberState;
  /** Overall verdict, derived from the checks below rather than stored. */
  ready: boolean;
  /**
   * The two halves of "does this number work", separately, because they fail
   * separately and a number can genuinely be doing one and not the other.
   *
   * A number that receives customer messages IS connected and IS doing work,
   * even while Meta blocks outbound over a billing problem on the WABA. Folding
   * both into one verdict reported that number as "0 working, 1 needs
   * attention" to a customer whose inbox was filling up.
   */
  receiving: boolean;
  sending: boolean;
  checks: HealthCheck[];
  /** Repairs we can genuinely perform. Empty when there is nothing to try. */
  availableRepairs: RepairAction[];
  /**
   * Meta has the number but it was never registered for Cloud API, so it can
   * receive and cannot send (error 141000, "finish the OTP authentication").
   *
   * Surfaced as its own flag because it is the one blocked state the CUSTOMER
   * can clear from inside GOTCHA - resume runs the register step, with their
   * two-step PIN if the number has one. Everything else in a blocked report is
   * resolved in Meta's own settings.
   */
  needsRegistration: boolean;
  /**
   * Problems only the customer can resolve. Separated from `availableRepairs`
   * so the UI never offers a button that cannot work; offering one and having
   * it fail is worse than saying plainly that this one is theirs to fix.
   */
  customerActions: HealthCheck[];
  lastCheckedAt?: Date | null;
  /** Meta's raw health response. Rendered as-is in the details panel. */
  healthSnapshot?: MetaHealthStatus | null;
}

// ─── Client construction ─────────────────────────────────────

/**
 * Build a Meta client from the number's own stored token.
 *
 * Reads `ChannelAccount.credentials`, which is per number by design (see
 * onboarding.service `upsertNumberRecord`). So a health check for one number
 * cannot be affected by, or affect, another number's credentials.
 */
async function clientForNumber(
  number: WhatsAppNumber,
): Promise<MetaWhatsAppClient | null> {
  const channel = await prisma.channelAccount.findUnique({
    where: { id: number.channelAccountId },
    select: { credentials: true },
  });
  if (!channel) return null;
  try {
    const creds = decryptCredentials(channel.credentials as any);
    const token = creds?.accessToken;
    if (typeof token !== "string" || !token) return null;
    return new MetaWhatsAppClient({ accessToken: token });
  } catch {
    // A credential blob we cannot decrypt is a real, reportable condition, not
    // something to crash the health page over.
    return null;
  }
}

// ─── Reporting ───────────────────────────────────────────────

/**
 * WhatsApp Business calling over SIP. GOTCHA does not offer it, so Meta's
 * complaints about it are noise on every single number: two of the five red
 * crosses a customer saw were "configure SIP using {PHONE_NUMBER_ID}/settings",
 * which is not a thing they can act on and not a thing they asked for. Still in
 * the raw snapshot under Details for support.
 */
// Matched by isCallingError (shared whatsapp/messaging-health): the 138xxx calling family, or text about calling or SIP.

/** "Not linked to your WhatsApp account" - the number was never registered. */
const NOT_REGISTERED = 141000;

function healthEntitiesToChecks(health: MetaHealthStatus | null | undefined): HealthCheck[] {
  if (!health?.entities) return [];
  const out: HealthCheck[] = [];
  for (const entity of health.entities) {
    if (entity.can_send_message === "AVAILABLE") continue;
    for (const err of entity.errors || []) {
      if (isCallingError(err)) continue;
      out.push({
        id: err.error_code === NOT_REGISTERED ? "REGISTRATION" : "MESSAGING",
        label: entityLabel(entity.entity_type),
        status: entity.can_send_message === "BLOCKED" ? "FAIL" : "WARN",
        detail: err.error_description,
        metaSolution: err.possible_solution,
        metaErrorCode: err.error_code,
        blocking: entity.can_send_message === "BLOCKED",
      });
    }
  }
  return out;
}

function entityLabel(type?: string): string {
  switch (type) {
    case "BUSINESS":
      return "Business verification";
    case "PHONE_NUMBER":
      return "Phone number";
    case "MESSAGE_TEMPLATE":
      return "Message templates";
    case "WABA":
      return "WhatsApp account";
    default:
      return "WhatsApp";
  }
}


/**
 * What the CHANNEL's status should be, given the number's condition.
 *
 * A channel is connected when it can carry traffic: registered with Meta and
 * subscribed for delivery. Whether Meta currently permits OUTBOUND is a
 * separate question, and a separate warning.
 *
 * Both call sites used to write `state === "CONNECTED" ? "CONNECTED" :
 * "PENDING"`, and a number is DEGRADED whenever Meta blocks sending - so a
 * number that was registered, subscribed and delivering customer messages into
 * the inbox marked its channel PENDING because of a payment method on the
 * WhatsApp account. Every surface that reads ChannelAccount then reported the
 * channel as not connected, and the Channels page offered "Connect WhatsApp"
 * to a customer whose WhatsApp was already working.
 */
export function channelStatusForNumber(number: {
  state: WhatsAppNumberState;
  webhookSubscribed: boolean;
  messagingStatus?: string | null;
}): "CONNECTED" | "PENDING" | "ERROR" | "DISCONNECTED" {
  if (number.state === "DISCONNECTED") return "DISCONNECTED";
  if (number.state === "FAILED") return "ERROR";
  const registered = number.messagingStatus !== "PENDING";
  // ACTION_REQUIRED means the customer still owes us a step; the channel is not
  // carrying anything yet whatever the other flags say.
  if (number.state === "ACTION_REQUIRED" || number.state === "ONBOARDING") return "PENDING";
  return number.webhookSubscribed && registered ? "CONNECTED" : "PENDING";
}

/**
 * Build the report from what is already stored.
 *
 * Deliberately does NOT call Meta: the numbers list renders many of these at
 * once, and a page that fans out one Graph request per number per render would
 * be slow and would burn the customer's rate budget for no new information.
 * `refreshNumberHealth` is the explicit "go and look again" path.
 */
/**
 * A block that stops only what the BUSINESS starts (Omer, 2026-11-30: the generic "blocking this number" read as if
 * nothing worked, while replies inside the 24-hour window kept going). The cause is Meta's own: a payment or billing
 * problem on the WhatsApp account (141006, "This will block business initiated conversations"; 131042) stops business-initiated conversations only. Wording pending Omer's
 * OK, so it is served only with WA_BLOCKED_WORDING=business_initiated.
 */
export const WA_BLOCKED_BUSINESS_INITIATED = {
  he: "וואטסאפ חוסם כרגע מהמספר הזה פתיחת שיחות ביוזמת העסק מחוץ לחלון 24 השעות. תשובות ללקוחות שכתבו לכם ב־24 השעות האחרונות ממשיכות לעבוד. הסיבה מ־Meta מופיעה למטה.",
  en: "WhatsApp is currently blocking this number from starting conversations outside the 24-hour window. Replies to customers who wrote to you in the last 24 hours keep working. Meta's reason is shown below.",
} as const;
const BUSINESS_INITIATED_CAUSE = /payment|billing|credit line|business[- ]initiated/i;
/**
 * True only when every error on a blocked entity is that cause (SIP calling notices aside): an unregistered number
 * (141000) blocked beside a payment method stops everything, and the generic sentence stays.
 */
export function blockedByBusinessInitiatedCause(health: MetaHealthStatus | null | undefined): boolean {
  let payment = 0;
  for (const e of health?.entities ?? []) {
    if (e.can_send_message !== "BLOCKED") continue;
    for (const err of e.errors ?? []) {
      if (isCallingError(err)) continue;
      if (err.error_code === 141006 || err.error_code === 131042 || BUSINESS_INITIATED_CAUSE.test(`${err.error_description ?? ""} ${err.possible_solution ?? ""}`)) payment++;
      else return false;
    }
  }
  return payment > 0;
}

export function buildHealthReport(number: WhatsAppNumber): NumberHealthReport {
  const checks: HealthCheck[] = [];
  const health = (number.healthSnapshot as MetaHealthStatus | null) ?? null;

  // 1. Connected
  checks.push({
    id: "CONNECTED",
    label: "Connected to WhatsApp",
    status:
      number.state === "CONNECTED" || number.state === "DEGRADED"
        ? "PASS"
        : number.state === "DISCONNECTED"
          ? "FAIL"
          : "WARN",
    detail:
      number.state === "ACTION_REQUIRED"
        ? "Waiting for you to finish one step."
        : number.state === "FAILED"
          ? number.lastError || "Setup did not finish."
          : undefined,
  });

  // 2. Messaging, straight from Meta's own verdict
  // Messaging only, from the stored snapshot when there is one (2026-12-01: 138024, calling via SIP, made every prod
  // number BLOCKED while messages flowed); a row stored before this reads right at once.
  const canSend = (messagingCanSend(health) ?? number.canSendMessage) as typeof number.canSendMessage;
  const blockedByCause = canSend === "BLOCKED" && process.env.WA_BLOCKED_WORDING === "business_initiated" && blockedByBusinessInitiatedCause(health);
  checks.push({
    id: "MESSAGING",
    label: "Messaging enabled",
    status:
      canSend === "AVAILABLE"
        ? "PASS"
        : canSend === "LIMITED"
          ? "WARN"
          : canSend === "BLOCKED"
            ? "FAIL"
            : "UNKNOWN",
    detail:
      canSend === "LIMITED"
        ? "WhatsApp is limiting how many messages this number can send."
        : canSend === "BLOCKED"
          ? (blockedByCause ? WA_BLOCKED_BUSINESS_INITIATED.en : "WhatsApp is blocking this number from sending messages.")
          : canSend == null
            ? "Not checked yet."
            : undefined,
    ...(blockedByCause ? { detailHe: WA_BLOCKED_BUSINESS_INITIATED.he } : {}),
  });

  // 3. Webhooks. The load-bearing one: without it nothing arrives, however
  // healthy everything else looks.
  //
  // A subscription is necessary and NOT sufficient. WhatsApp does not deliver
  // anything for a number that was never registered for Cloud API, so reporting
  // "Receiving incoming messages ✓" off the subscription alone told a customer
  // their messages were arriving when nothing could reach them. The two facts
  // are now both required before this claims to pass.
  const registered = number.messagingStatus !== "PENDING";
  checks.push({
    id: "WEBHOOKS",
    label: "Receiving incoming messages",
    status: number.webhookSubscribed && registered ? "PASS" : "FAIL",
    detail: !number.webhookSubscribed
      ? number.webhookOverrideUri
        ? "Another platform is currently receiving this number's messages."
        : "Incoming messages are not being delivered to GOTCHA."
      : !registered
        ? "Nothing can arrive until this number finishes registration."
        : undefined,
  });

  // 4. Verification
  checks.push({
    id: "VERIFICATION",
    label: "Number verified",
    status:
      number.codeVerificationStatus === "VERIFIED"
        ? "PASS"
        : number.codeVerificationStatus == null
          ? "UNKNOWN"
          : "FAIL",
    detail:
      number.codeVerificationStatus === "EXPIRED"
        ? "The verification on this number has expired and needs redoing."
        : number.codeVerificationStatus === "NOT_VERIFIED"
          ? "This number has not been verified with WhatsApp yet."
          : undefined,
  });

  // 5. Quality. Never a FAIL on its own: a RED rating is a warning about
  // customer behaviour, not a broken connection, and showing it as a failure
  // would send people hunting for a technical fault that does not exist.
  checks.push({
    id: "QUALITY",
    label: "Quality rating",
    status:
      number.qualityRating === "GREEN"
        ? "PASS"
        : number.qualityRating === "RED" || number.qualityRating === "YELLOW"
          ? "WARN"
          : "UNKNOWN",
    detail:
      number.qualityRating === "RED"
        ? "Recipients have been blocking or reporting messages from this number. WhatsApp may limit it."
        : number.qualityRating === "YELLOW"
          ? "Message quality has dipped. Keep an eye on it."
          : undefined,
  });

  checks.push(...healthEntitiesToChecks(health));

  const needsRegistration =
    checks.some((c) => c.metaErrorCode === NOT_REGISTERED) || number.messagingStatus === "PENDING";

  // Blocking = messages do not flow. Webhooks down means nothing arrives;
  // BLOCKED means nothing can be sent. A quality dip or an unapproved display
  // name is worth knowing and is not why the number is not working.
  for (const c of checks) {
    if (c.blocking != null) continue;
    c.blocking =
      (c.id === "WEBHOOKS" && c.status === "FAIL") ||
      (c.id === "MESSAGING" && c.status === "FAIL") ||
      (c.id === "CONNECTED" && c.status === "FAIL");
  }

  const customerActions = checks.filter(
    (c) => c.status !== "PASS" && (c.metaSolution != null || c.id === "VERIFICATION"),
  );

  const availableRepairs: RepairAction[] = [];
  if (!number.webhookSubscribed && !number.webhookOverrideUri) {
    availableRepairs.push("RESUBSCRIBE_WEBHOOKS");
  }
  availableRepairs.push("REFRESH_STATUS");

  const receiving = number.webhookSubscribed && registered && number.state !== "DISCONNECTED";
  const sending = canSend === "AVAILABLE" || canSend === "LIMITED";
  const ready = receiving && canSend === "AVAILABLE";

  return {
    numberId: number.id,
    phoneNumberId: number.phoneNumberId,
    displayPhoneNumber: number.displayPhoneNumber,
    verifiedName: number.verifiedName,
    state: number.state,
    ready,
    receiving,
    sending,
    checks,
    availableRepairs,
    needsRegistration,
    customerActions,
    lastCheckedAt: number.lastHealthCheck,
    healthSnapshot: health,
  };
}

/**
 * Go and look again: re-read every field and Meta's health for ONE number.
 *
 * Also re-derives the number's state, so a number that recovered on Meta's side
 * stops being reported as degraded without anyone having to press repair.
 */
export async function refreshNumberHealth(numberId: string): Promise<NumberHealthReport | null> {
  const number = await prisma.whatsAppNumber.findUnique({ where: { id: numberId } });
  if (!number) return null;

  const client = await clientForNumber(number);
  if (!client) {
    await prisma.whatsAppNumber.update({
      where: { id: numberId },
      data: {
        state: "DEGRADED",
        lastError: "GOTCHA's access to this number needs renewing. Reconnect it.",
        lastHealthCheck: new Date(),
      },
    });
    const reloaded = await prisma.whatsAppNumber.findUniqueOrThrow({ where: { id: numberId } });
    return buildHealthReport(reloaded);
  }

  // Number fields
  const phone = await client.getPhoneNumber(number.phoneNumberId);
  if (phone.ok) {
    const p = phone.value;
    await prisma.whatsAppNumber.update({
      where: { id: numberId },
      data: {
        displayPhoneNumber: p.display_phone_number ?? undefined,
        verifiedName: p.verified_name ?? undefined,
        platformType: p.platform_type ?? undefined,
        isOnBizApp: p.is_on_biz_app === true,
        messagingStatus: p.status ?? undefined,
        codeVerificationStatus: p.code_verification_status ?? undefined,
        nameStatus: p.name_status ?? undefined,
        qualityRating: p.quality_rating ?? undefined,
        throughputLevel: p.throughput?.level ?? undefined,
        messagingLimitTier: p.messaging_limit_tier ?? undefined,
        webhookOverrideUri: p.webhook_configuration?.override_callback_uri ?? null,
      },
    });
  }

  // Webhook subscription, read back rather than assumed.
  const ourAppId = process.env.META_APP_ID || "";
  const subs = await client.listSubscribedApps(number.wabaId);
  if (subs.ok) {
    const subscribed = subs.value.some((s) => s.whatsapp_business_api_data?.id === ourAppId);
    await prisma.whatsAppNumber.update({
      where: { id: numberId },
      data: {
        webhookSubscribed: subscribed,
        webhookVerifiedAt: subscribed ? new Date() : null,
      },
    });
  }

  await checkNumberHealth(numberId, client);

  const refreshed = await prisma.whatsAppNumber.findUniqueOrThrow({ where: { id: numberId } });
  const report = buildHealthReport(refreshed);

  // Re-derive state from current evidence. A number that recovered should say
  // so without needing a repair.
  const nextState: WhatsAppNumberState =
    refreshed.state === "DISCONNECTED" || refreshed.state === "ACTION_REQUIRED"
      ? refreshed.state
      : report.ready
        ? "CONNECTED"
        : "DEGRADED";

  if (nextState !== refreshed.state) {
    await prisma.whatsAppNumber.update({
      where: { id: numberId },
      data: {
        state: nextState,
        lastError: report.ready ? null : refreshed.lastError,
      },
    });
    await prisma.channelAccount.update({
      where: { id: refreshed.channelAccountId },
      data: {
        connectionStatus: channelStatusForNumber({
          state: nextState,
          webhookSubscribed: refreshed.webhookSubscribed,
          messagingStatus: refreshed.messagingStatus,
        }),
      },
    });
    report.state = nextState;
    report.ready = nextState === "CONNECTED" && report.ready;
  }

  return report;
}

// ─── Repair ──────────────────────────────────────────────────

export interface RepairResult {
  action: RepairAction;
  succeeded: boolean;
  /** Plain sentence for the customer. */
  message: string;
  report?: NumberHealthReport;
}

/**
 * Attempt one repair on ONE number.
 *
 * Every action here is scoped to the number it is called for. Re-subscribing
 * webhooks is the only action that touches a WABA-level asset, and it is
 * additive: subscribing an already-subscribed app is a no-op at Meta, so it
 * cannot disturb a sibling number that is already working.
 */
export async function repairNumber(
  numberId: string,
  action: RepairAction,
): Promise<RepairResult> {
  const number = await prisma.whatsAppNumber.findUnique({ where: { id: numberId } });
  if (!number) {
    return { action, succeeded: false, message: "That number is no longer connected." };
  }

  const client = await clientForNumber(number);
  if (!client) {
    return {
      action,
      succeeded: false,
      message:
        "GOTCHA's access to this number has expired. Reconnect the number to restore it.",
    };
  }

  if (action === "REQUEST_HISTORY_SYNC") {
    if (!number.isOnBizApp) {
      return {
        action,
        succeeded: false,
        message: "Only a number that runs in the WhatsApp Business app has history to import.",
      };
    }
    const done = await prisma.whatsAppNumberEvent.findFirst({
      where: { numberId, step: "REQUEST_HISTORY_SYNC", outcome: "SUCCESS" },
      select: { id: true },
    });
    if (done) {
      return {
        action,
        succeeded: false,
        message: "History was already requested for this connection. WhatsApp allows it only once.",
      };
    }

    const contacts = await client.requestSmbSync(number.phoneNumberId, "smb_app_state_sync");
    await prisma.whatsAppNumberEvent.create({
      data: {
        numberId,
        step: "REQUEST_CONTACT_SYNC",
        outcome: contacts.ok ? "SUCCESS" : "FAILED",
        message: contacts.ok ? null : contacts.error.message,
        metaErrorCode: contacts.ok ? null : (contacts.error.code ?? null),
      },
    });

    const history = await client.requestSmbSync(number.phoneNumberId, "history");
    await prisma.whatsAppNumberEvent.create({
      data: {
        numberId,
        step: "REQUEST_HISTORY_SYNC",
        outcome: history.ok ? "SUCCESS" : "FAILED",
        message: history.ok ? null : history.error.message,
        metaErrorCode: history.ok ? null : (history.error.code ?? null),
        detail: history.ok ? null : (history.error.redactedBody() as any),
      },
    });

    return {
      action,
      succeeded: history.ok,
      message: history.ok
        ? "Asked WhatsApp for this number's history. It arrives in the background over the next few minutes."
        : "WhatsApp would not start the history transfer. The 24 hour window after connecting may have closed, in which case importing history means disconnecting in the WhatsApp Business app and connecting again.",
    };
  }

  if (action === "RESUBSCRIBE_WEBHOOKS") {
    const sub = await client.subscribeApp(number.wabaId);
    if (!sub.ok) {
      await prisma.whatsAppNumberEvent.create({
        data: {
          numberId,
          step: "REPAIR_WEBHOOKS",
          outcome: "FAILED",
          message: sub.error.message,
          metaErrorCode: sub.error.code ?? null,
          detail: sub.error.redactedBody() as any,
        },
      });
      return {
        action,
        succeeded: false,
        message: sub.error.isPermissionError
          ? "GOTCHA no longer has permission to receive messages for this number. Reconnect it."
          : "WhatsApp would not restore message delivery for this number just now.",
      };
    }

    await prisma.whatsAppNumberEvent.create({
      data: { numberId, step: "REPAIR_WEBHOOKS", outcome: "SUCCESS" },
    });

    // Confirm by reading it back before claiming success.
    const report = await refreshNumberHealth(numberId);
    const fixed = report?.checks.find((c) => c.id === "WEBHOOKS")?.status === "PASS";
    await getRedis().del(`channel_account:WHATSAPP:${number.phoneNumberId}`);
    return {
      action,
      succeeded: Boolean(fixed),
      message: fixed
        ? "Message delivery is working again."
        : "WhatsApp accepted the request but is not delivering messages yet. Try again shortly.",
      report: report ?? undefined,
    };
  }

  const report = await refreshNumberHealth(numberId);
  return {
    action,
    succeeded: true,
    message: report?.ready
      ? "Everything is working."
      : "Status refreshed. See the details below for what still needs attention.",
    report: report ?? undefined,
  };
}

// ─── Disconnect ──────────────────────────────────────────────

export interface DisconnectResult {
  succeeded: boolean;
  message: string;
  /** True when webhooks were left alone because siblings still need them. */
  webhooksPreserved: boolean;
}

/**
 * Disconnect ONE number without touching any other.
 *
 * The subtlety that makes this correct: **Meta subscribes webhooks per WABA,
 * not per number.** So the obvious implementation - unsubscribe on disconnect -
 * would silence every OTHER number the tenant has on that same WABA. That is
 * precisely the cross-number damage Phase 8 forbids, and it is invisible in
 * testing unless a tenant happens to have two numbers on one WABA.
 *
 * So we unsubscribe only when this is the last connected number on the WABA.
 * Otherwise the subscription stays and the number is disconnected on our side
 * alone, which is correct: with no ChannelAccount row, its inbound messages are
 * discarded by the router.
 *
 * We deliberately do NOT call `deregister`. Deregistration frees the number for
 * the WhatsApp Business app but throws away its Cloud API registration, and
 * re-registering demands the two-step PIN again. That is a destructive,
 * hard-to-reverse act, and it is the customer's to choose, not a side effect of
 * clicking Remove.
 */
export async function disconnectNumber(
  numberId: string,
  tenantId: string,
): Promise<DisconnectResult> {
  const number = await prisma.whatsAppNumber.findFirst({
    where: { id: numberId, tenantId },
  });
  if (!number) {
    return { succeeded: false, message: "That number is not connected here.", webhooksPreserved: false };
  }

  // Any sibling still live on the same WABA?
  const siblings = await prisma.whatsAppNumber.count({
    where: {
      wabaId: number.wabaId,
      id: { not: numberId },
      state: { notIn: ["DISCONNECTED", "FAILED"] },
    },
  });

  let webhooksPreserved = true;
  if (siblings === 0) {
    const client = await clientForNumber(number);
    if (client) {
      const res = await client.unsubscribeApp(number.wabaId);
      webhooksPreserved = !res.ok;
      await prisma.whatsAppNumberEvent.create({
        data: {
          numberId,
          step: "UNSUBSCRIBE_WEBHOOKS",
          outcome: res.ok ? "SUCCESS" : "FAILED",
          message: res.ok ? "Last number on this account; unsubscribed." : res.error.message,
          metaErrorCode: res.ok ? null : (res.error.code ?? null),
        },
      });
    }
  } else {
    await prisma.whatsAppNumberEvent.create({
      data: {
        numberId,
        step: "UNSUBSCRIBE_WEBHOOKS",
        outcome: "SKIPPED",
        message: `${siblings} other connected number(s) share this WhatsApp account; subscription left in place.`,
      },
    });
  }

  // ── Remove the rows, do not just mark them ──
  //
  // A row left behind as DISCONNECTED still counts as "known" to the asset
  // inspector, which builds its map from every whatsapp_numbers row with no
  // state filter. The number therefore came back as `connectedToThisTenant`,
  // the flow selector chose RECONNECT instead of COEXISTENCE, and the picker
  // reported "all your numbers are already connected" with no button. A
  // customer who disconnected could never re-onboard the same number - and
  // never get a history sync, which Meta only grants on a fresh onboarding.
  //
  // Conversations and any history import SURVIVE this. Both foreign keys were
  // changed from Cascade to SetNull in 20260818150000 precisely so that
  // removing a channel cannot erase the business's record of what was said on
  // it. What does go is the number's own lifecycle: its events, its inbound
  // exclusions and the channel row itself.
  // Deleting the channel row is the whole operation. The number, its events and
  // its inbound exclusions cascade from it; conversations and any history
  // import are detached rather than deleted, by the SetNull foreign keys.
  //
  // Deliberately NOT counting what survived first: that is a scan of the
  // messages table on a path a customer waits on, to produce a number for a log
  // line. The guarantee lives in the schema and in the test that exercises it.
  await prisma.channelAccount.delete({ where: { id: number.channelAccountId } });

  await getRedis().del(`channel_account:WHATSAPP:${number.phoneNumberId}`);

  console.log(
    `[whatsapp] removed number=${numberId} phoneNumberId=${number.phoneNumberId} ` +
      `wabaId=${number.wabaId} conversationsRetained=true`,
  );

  return {
    succeeded: true,
    message: siblings
      ? "Number removed. Your conversations are kept, and your other WhatsApp numbers are unaffected."
      : "Number removed. Your conversations with it are kept.",
    webhooksPreserved,
  };
}
