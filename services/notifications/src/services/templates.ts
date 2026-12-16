/**
 * Notification templates per SystemEventType.
 *
 * Templates render to a {title, body} pair used both for in-app rows and
 * the email subject + body, in ONE language: the recipient's (their own
 * override, else the workspace's). Each template writes both languages as
 * separate texts and renderTemplate picks one. They used to be glued into one
 * body with a "- Hebrew -" divider and an English-only title, so every reader
 * saw both languages at once (2026-10-08).
 *
 * Templates are pure functions of `event.data` - no I/O. The dispatcher
 * passes `event.data` straight through; missing fields show "n/a".
 */

import type { SystemEvent, SystemEventType } from "./event-emitter.service";
import type { TemplateLocale } from "./platform-whatsapp";

export interface RenderedTemplate {
  /** Short, used as in-app `title` and email `subject`. */
  title: string;
  /** Plain-text body. The email worker wraps this in HTML. */
  body: string;
  /** Optional dashboard link - used as `link` on the InAppNotification row. */
  link?: string;
}

interface Text { title: string; body: string }
interface Bilingual { en: Text; he: Text; link?: string }
type TemplateFn = (event: SystemEvent, viewerId?: string) => Bilingual;

const safe = (v: unknown, fallback = "n/a"): string => {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return fallback; }
};
// The app opens a conversation in the inbox (/inbox?c=<id>); /conversations/<id> never existed there.
const convLink = (e: SystemEvent) => (e.metadata.conversationId ? `/inbox?c=${encodeURIComponent(String(e.metadata.conversationId))}` : undefined);
/** "on WhatsApp" / "בוואטסאפ": the channel as a place, with its preposition. */
const ON_CHANNEL: Record<string, { en: string; he: string }> = {
  WHATSAPP: { en: "on WhatsApp", he: "בוואטסאפ" },
  INSTAGRAM: { en: "on Instagram", he: "באינסטגרם" },
  MESSENGER: { en: "on Messenger", he: "במסנג'ר" },
  EMAIL: { en: "by email", he: "באימייל" },
  GMAIL: { en: "on Gmail", he: "ב-Gmail" },
  OUTLOOK: { en: "on Outlook", he: "ב-Outlook" },
  SLACK: { en: "on Slack", he: "ב-Slack" },
  VOICE: { en: "by phone", he: "בטלפון" },
  WEBCHAT: { en: "on the website chat", he: "בצ'אט באתר" },
  SHOPIFY_LIVE_CHAT: { en: "on the Shopify chat", he: "בצ'אט של Shopify" },
};
/** A storefront visitor's placeholder name ("Shopper on x.myshopify.com") said as people say it. */
const customerName = (raw: string, locale: TemplateLocale): string => {
  const shopper = /^(signed-in )?shopper on \S+$/i.exec(raw.trim());
  if (!shopper) return raw.trim();
  return shopper[1] ? (locale === "he" ? "קונה מחובר באתר" : "a signed-in website shopper") : (locale === "he" ? "קונה באתר" : "a website shopper");
};
/** "The conversation with Dana on WhatsApp"; empty when the event names neither. */
function whichConversation(e: SystemEvent, locale: TemplateLocale): string {
  const name = safe(e.data.customerName, "");
  const on = ON_CHANNEL[safe(e.data.channel, "").toUpperCase()]?.[locale] ?? "";
  if (!name && !on) return "";
  if (locale === "he") return `השיחה${name ? ` עם ${customerName(name, "he")}` : ""}${on ? ` ${on}` : ""}.`;
  return `The conversation${name ? ` with ${customerName(name, "en")}` : ""}${on ? ` ${on}` : ""}.`;
}

/** GOTCHA is feminine in Hebrew; a person's gender is unknown, so "העביר/ה". */
const isGotcha = (name: string) => /^gotcha$/i.test(name.trim());

/** What a media message is called when it has no words of its own. */
const MEDIA_LABEL: Record<string, { en: string; he: string }> = {
  image: { en: "Photo", he: "תמונה" },
  video: { en: "Video", he: "סרטון" },
  audio: { en: "Voice message", he: "הודעה קולית" },
  document: { en: "Document", he: "מסמך" },
  sticker: { en: "Sticker", he: "מדבקה" },
  location: { en: "Location", he: "מיקום" },
};

const TEMPLATES: Record<SystemEventType, TemplateFn> = {
  // One customer message, for its assignee's phone: who wrote as the title,
  // their words as the body (in whatever language they wrote them). A photo
  // with no caption is named in the reader's language, not as the "[Image]"
  // placeholder the channel stored.
  "message.inbound": (e) => {
    const raw = safe(e.data.customerName, "");
    const kind = safe(e.data.previewKind, "text");
    const media = MEDIA_LABEL[safe(e.data.messageType, "")];
    const preview = safe(e.data.preview, "");
    const said = (locale: TemplateLocale) => (kind === "media" ? media?.[locale] ?? preview : preview);
    return {
      en: { title: raw ? `New message from ${customerName(raw, "en")}` : "New message", body: said("en") },
      he: { title: raw ? `הודעה חדשה: ${customerName(raw, "he")}` : "הודעה חדשה", body: said("he") },
      link: convLink(e),
    };
  },

  // Never a tool's raw name: the request is said by its own summary. A plan
  // proposed in Home is said as who asked, in the reader's words ("you" when
  // it assigns to them); "GOTCHA asks to run propose_plan" was wrong twice.
  "tool.approval_required": (e, viewerId) => {
    const id = safe(e.data.approvalRequestId, "");
    const link = id ? `/approvals?id=${id}` : e.metadata.conversationId ? `/inbox?c=${encodeURIComponent(String(e.metadata.conversationId))}` : "/approvals";
    const plan = e.data.plan as { steps?: unknown; requester?: { userId?: string; name?: string } | null; source?: string | null } | undefined;
    if (plan) {
      const said = planSummaryFor(plan.steps, viewerId) ?? safe(e.data.summary, "");
      const mine = !!viewerId && plan.requester?.userId === viewerId;
      const name = safe(plan.requester?.name, "");
      const bar = plan.source === "command_bar";
      const heWhere = bar ? "בשורת הפקודה" : "ב-Home";
      const enWhere = bar ? "in the command bar" : "in Home";
      return {
        en: { title: "Approval needed", body: `${mine ? "You asked" : name ? `${name} asked` : "Someone on the team asked"} GOTCHA ${enWhere}${said ? `: ${said}` : ""}` },
        he: { title: "נדרש אישור", body: `${mine ? "ביקשת" : name ? `${name} ביקש/ה` : "מישהו מהצוות ביקש/ה"} מ-GOTCHA ${heWhere}${said ? `: ${said}` : ""}` },
        link,
      };
    }
    const summary = safe(e.data.summary, "");
    const flow = safe(e.data.requestedBy, "").startsWith("flow:");
    return {
      en: { title: "Approval needed", body: `${flow ? "An automation" : "GOTCHA"} is asking for approval${summary ? `: ${summary}` : " for an action"}` },
      he: { title: "נדרש אישור", body: `${flow ? "אוטומציה מבקשת" : "GOTCHA מבקשת"} אישור${summary ? `: ${summary}` : " לפעולה"}` },
      link,
    };
  },

  "lead.created": (e) => {
    const name = safe(e.data.name, "");
    const value = safe(e.data.valueEstimate, "");
    return {
      en: { title: `New lead: ${name || "Unnamed lead"}`, body: `A new lead was created${value ? ` with estimated value ${value}` : ""}.` },
      he: { title: `ליד חדש${name ? `: ${name}` : ""}`, body: `נוצר ליד חדש${name ? `: ${name}` : ""}${value ? ` (ערך משוער ${value})` : ""}.` },
      link: "/customers",
    };
  },

  "meeting.scheduled": (e) => {
    const at = safe(e.data.startAt ?? e.data.scheduledFor, "");
    return {
      en: { title: `Meeting scheduled${at ? ` for ${at}` : ""}`, body: `A meeting was successfully scheduled${at ? ` for ${at}` : ""}.` },
      he: { title: "נקבעה פגישה", body: at ? `נקבעה פגישה ל-${at}.` : "" },
      link: convLink(e),
    };
  },

  "discount.applied": (e) => {
    const amount = safe(e.data.amount ?? e.data.percent, "");
    return {
      en: { title: `Discount applied${amount ? `: ${amount}` : ""}`, body: `A discount was applied to a customer order.${amount ? ` Amount: ${amount}.` : ""}` },
      he: { title: `הוחלה הנחה${amount ? `: ${amount}` : ""}`, body: `הוחלה הנחה על הזמנה של לקוח.${amount ? ` סכום: ${amount}.` : ""}` },
      link: convLink(e),
    };
  },

  // "Finished", not "succeeded": a broadcast completes when every recipient
  // reaches a terminal state, and failures are terminal. Reporting only the
  // sent count would read as success to someone whose send half failed.
  "broadcast.completed": (e) => {
    const name = safe(e.data.name, "");
    const sent = safe(e.data.sentCount, "0");
    const failed = safe(e.data.failedCount, "0");
    const hadFailures = String(failed) !== "0";
    return {
      en: {
        title: `${name || "Your campaign"}: finished`,
        body: `${name || "Your campaign"} has finished sending. ${sent} delivered${hadFailures ? `, ${failed} failed` : ""}.`,
      },
      he: {
        title: `הקמפיין ${name ? `${name} ` : ""}הסתיים`,
        body: `הקמפיין ${name ? `${name} ` : ""}סיים לשלוח. נשלחו: ${sent}${hadFailures ? `, נכשלו: ${failed}` : ""}.`,
      },
      link: "/broadcasts",
    };
  },

  // Fires only on a transfer to a different agent. The `assignedBy` name is
  // what makes this actionable - "a conversation was assigned to you" without
  // saying by whom is a task with no context.
  // Two senders reach this: a person reassigning (assignedByName), and a
  // department transfer where the system chose by lowest workload and there is
  // no "by" at all (departmentName). Naming the department in the second case
  // matters - otherwise the notification cannot say why this landed on you.
  // The conversation service sends "Unknown" when the conversation had no
  // previous agent: that is no name, never a person called Unknown.
  "conversation.assigned": (e) => {
    const rawBy = safe(e.data.assignedByName, "");
    const by = rawBy === "Unknown" ? "" : rawBy;
    const dept = safe(e.data.departmentName, "");
    return {
      // The body says which conversation; it never repeats the title. Nothing to add: empty.
      en: {
        title: by ? `${by} assigned you a conversation` : dept ? `A conversation was routed to you in ${dept}` : "A conversation was assigned to you",
        body: whichConversation(e, "en"),
      },
      he: {
        title: by ? `${by} ${isGotcha(by) ? "העבירה" : "העביר/ה"} אליך שיחה` : dept ? `שיחה נותבה אליך במחלקת ${dept}` : "שיחה הועברה אליך",
        body: whichConversation(e, "he"),
      },
      link: convLink(e),
    };
  },

  // Worded as a CHECK, not as monitoring. The underlying write happens when
  // someone tests the connection and the failure looked like auth, so saying
  // "stopped responding" would claim both a watcher we do not run and an
  // outage we did not observe.
  // Copy approved by Omer 2026-12-15. The kinds match GET /api/integrations/health.
  "integration.alert": (e) => {
    const name = safe(e.data.displayName ?? e.data.name ?? e.data.slug, "");
    const kind = String(e.data.kind ?? "");
    const en = kind === "quota"
      ? { title: `${name || "A connected system"}: usage limit reached`, body: `${name || "A connected system"} says your plan's usage limit is used up, so GOTCHA cannot use it until the limit resets or the plan is raised.` }
      : kind === "auth"
        ? { title: `${name || "A connected system"}: reconnect needed`, body: `${name || "A connected system"} rejected GOTCHA's access, so it cannot be used until it is reconnected.` }
        : { title: `${name || "A connected system"}: calls are failing`, body: `Most calls to ${name || "a connected system"} in the last hours failed. Check the connection.` };
    // Omer approved 2026-12-15 (neutral Hebrew). "ל" joins a Latin name with U+2011, as the frontend does.
    const lamed = !name ? "למערכת המחוברת" : /^[A-Za-z0-9]/.test(name) ? `ל\u2011${name}` : `ל${name}`;
    const he = kind === "quota"
      ? { title: `${name || "מערכת מחוברת"}: מכסת השימוש נגמרה`, body: `מכסת השימוש בתוכנית של ${name || "המערכת המחוברת"} נגמרה, ולכן הפעולות מולה מושהות עד שהמכסה תתחדש או שהתוכנית תורחב.` }
      : kind === "auth"
        ? { title: `${name || "מערכת מחוברת"}: צריך לחבר מחדש`, body: `הגישה של GOTCHA ${lamed} נדחתה, ולכן הפעולות מושהות עד שתחברו מחדש.` }
        : { title: `${name || "מערכת מחוברת"}: הפעולות נכשלות`, body: `רוב הפעולות מול ${name || "המערכת המחוברת"} בשעות האחרונות נכשלו. כדאי לבדוק את החיבור.` };
    // The same place as the Home card's Fix (Supervisor 2026-12-15); the systems page only when the slug is unknown.
    const slug = String(e.data.slug ?? "").toLowerCase();
    const link = /^[a-z0-9_-]{1,40}$/.test(slug) ? `/studio/capabilities?system=${slug}` : "/settings/systems";
    return { en, he, link };
  },

  "integration.check_failed": (e) => {
    const name = safe(e.data.displayName ?? e.data.slug, "");
    const reason = safe(e.data.reason, "");
    return {
      en: {
        title: `${name || "A connected system"}: connection check failed`,
        body: `We checked ${name || "a connected system"} and it rejected our credentials, so GOTCHA cannot use it until it is reconnected.${reason ? ` Reported: ${reason}` : ""}`,
      },
      he: {
        title: `בדיקת החיבור ${name ? `ל-${name} ` : ""}נכשלה`,
        body: `בדקנו את החיבור${name ? ` ל-${name}` : ""} וההתחברות נדחתה. GOTCHA לא תוכל להשתמש בו עד שיחובר מחדש.${reason ? ` דווח: ${reason}` : ""}`,
      },
      link: "/settings/systems",
    };
  },

  // The counterpart to refund.issued / discount.applied / meeting.scheduled.
  // Only reaches here for failure === "errored" - a refusal never emits - so
  // the body may say the action was attempted, which a refusal could not.
  // The provider's own reason is shown verbatim: a paraphrased vendor error is
  // a worse debugging aid than an ugly one.
  "tool.action_failed": (e) => {
    const kind = safe(e.data.kind, "action");
    const label =
      kind === "refund" ? "A refund" : kind === "discount" ? "A discount" : kind === "meeting" ? "A meeting booking" : "An action";
    const heLabel =
      kind === "refund" ? "ההחזר" : kind === "discount" ? "ההנחה" : kind === "meeting" ? "קביעת הפגישה" : "הפעולה";
    const reason = safe(e.data.reason, "");
    return {
      en: { title: `${label} did not go through`, body: `${label} was attempted and failed, so it did NOT happen.${reason ? ` Reported: ${reason}` : ""}` },
      he: { title: `${heLabel} לא בוצע${kind === "refund" ? "" : "ה"}`, body: `הניסיון לבצע את ${heLabel} נכשל, ולכן לא בוצע דבר.${reason ? ` דווח: ${reason}` : ""}` },
      link: convLink(e),
    };
  },

  "refund.issued": (e) => {
    const amount = safe(e.data.amount, "");
    return {
      en: { title: `Refund issued${amount ? `: ${amount}` : ""}`, body: `A refund was issued.${amount ? ` Amount: ${amount}.` : ""}` },
      he: { title: `בוצע החזר${amount ? `: ${amount}` : ""}`, body: amount ? `בוצע החזר בסך ${amount}.` : "" },
      link: convLink(e),
    };
  },

  "conversation.waiting": (e) => {
    const minutes = Number(e.data.minutes);
    const m = Number.isFinite(minutes) && minutes > 0 ? minutes : null;
    return {
      // No minutes: the title says it all (a body never repeats its title).
      en: { title: "A customer is waiting for a reply", body: m ? `A customer has been waiting ${m} minutes for a reply.` : "" },
      he: { title: "לקוח ממתין למענה", body: m ? `לקוח ממתין כבר ${m} דקות למענה.` : "" },
      link: convLink(e),
    };
  },

  "conversation.escalated": (e) => {
    const reason = safe(e.data.reason, "");
    // Order verification could not deliver a code (2026-12-04): the customer was NOT told of any hand-over,
    // so the alert says what to do.
    // A chat with no live agent ("none", 2026-12-09): nothing was handed over, nobody was assigned, and the customer was
    // not promised a call back; the AI keeps answering. The alert says so.
    if (reason === "no_person:asked_for_person") {
      return {
        en: { title: "A customer asked for a person", body: "On a chat set to no live agent, a customer asked to talk to a person. GOTCHA keeps answering; you can reply in the conversation yourself." },
        he: { title: "לקוח ביקש לדבר עם נציג", body: "בצ'אט שמוגדר ללא נציג אנושי, לקוח ביקש לדבר עם נציג. GOTCHA ממשיכה לענות, ואפשר להיכנס לשיחה ולענות בעצמך." },
        link: convLink(e),
      };
    }
    if (reason === "no_person:damaged_item") {
      return {
        en: { title: "A customer reported a damaged item", body: "On a chat set to no live agent, a customer reported a damaged or broken item. GOTCHA keeps answering; you can reply in the conversation yourself." },
        he: { title: "לקוח דיווח על מוצר פגום", body: "בצ'אט שמוגדר ללא נציג אנושי, לקוח דיווח על מוצר פגום או שבור. GOTCHA ממשיכה לענות, ואפשר להיכנס לשיחה ולענות בעצמך." },
        link: convLink(e),
      };
    }
    if (reason === "order_verification_undeliverable") {
      return {
        en: { title: "An order verification code could not be sent", body: "A customer asked for order details, and the verification code could not be delivered. Reply to them in the conversation." },
        he: { title: "לא ניתן היה לשלוח קוד אימות להזמנה", body: "לקוח ביקש פרטים על הזמנה, ולא ניתן היה לשלוח לו קוד אימות. אפשר לענות לו בשיחה." },
        link: convLink(e),
      };
    }
    return {
      en: { title: "Conversation escalated", body: `A conversation was escalated to a human. Reason: ${reason || "human handoff requested"}.` },
      he: { title: "שיחה הועברה לנציג", body: `שיחה הועברה לנציג אנושי.${reason ? ` סיבה: ${reason}.` : ""}` },
      link: convLink(e),
    };
  },

  "high_value_lead.detected": (e) => {
    const value = safe(e.data.valueEstimate, "");
    const name = safe(e.data.name, "");
    return {
      en: { title: `High-value lead detected: ${name || "Unnamed lead"}`, body: `A high-value lead was detected (estimated ${value || "high"}).` },
      he: { title: `ליד בעל ערך גבוה${name ? `: ${name}` : ""}`, body: `זוהה ליד בעל ערך גבוה${name ? `: ${name}` : ""}${value ? ` (ערך משוער ${value})` : ""}.` },
      link: "/customers",
    };
  },

  "payment.failed": (e) => {
    const reason = safe(e.data.reason, "");
    return {
      en: { title: "Payment failed", body: `A customer payment failed.${reason ? ` Reason: ${reason}.` : ""}` },
      he: { title: "תשלום נכשל", body: `תשלום של לקוח נכשל.${reason ? ` סיבה: ${reason}.` : ""}` },
      link: convLink(e),
    };
  },

  "system.error.critical": (e) => {
    const msg = safe(e.data.message, "");
    return {
      en: { title: "Critical system error", body: `A critical system error was reported: ${msg || "Unknown error"}` },
      he: { title: "שגיאת מערכת קריטית", body: `דווחה שגיאת מערכת קריטית${msg ? `: ${msg}` : ""}.` },
      // The sysadmin console (/system); there is no /system/health page.
      link: "/system",
    };
  },

  // ── Billing · subscription · AI Units ──────────────────────────────────────
  "subscription.trial_started": (e) => {
    const ends = safe(e.data.trialEndsAt, "");
    return {
      en: { title: "Your free trial has started", body: `Your 14-day trial is active${ends ? ` until ${ends}` : ""}. Your card will be charged automatically when it ends.` },
      he: { title: "תקופת הניסיון החלה", body: `תקופת הניסיון בת 14 הימים פעילה${ends ? ` עד ${ends}` : ""}. בסופה הכרטיס יחויב אוטומטית.` },
      link: "/settings/billing",
    };
  },
  "subscription.trial_ending": (e) => {
    const ends = safe(e.data.trialEndsAt, "");
    return {
      en: { title: `Your trial ends ${ends || "soon"}`, body: `Your trial ends ${ends || "soon"} and your first charge will run automatically.` },
      he: { title: ends ? `תקופת הניסיון מסתיימת ב-${ends}` : "תקופת הניסיון מסתיימת בקרוב", body: `תקופת הניסיון מסתיימת${ends ? ` ב-${ends}` : " בקרוב"} והחיוב הראשון יבוצע אוטומטית.` },
      link: "/settings/billing",
    };
  },
  "subscription.activated": (e) => {
    const plan = safe(e.data.planKey, "");
    return {
      en: { title: "Subscription active", body: `Your ${plan ? `${plan} ` : ""}subscription is active.` },
      he: { title: "המנוי פעיל", body: `המנוי שלך פעיל${plan ? ` (${plan})` : ""}.` },
      link: "/settings/billing",
    };
  },
  "subscription.plan_changed": (e) => {
    const to = safe(e.data.to, "");
    const when = safe(e.data.when, "");
    const atEnd = when === "period_end";
    return {
      en: {
        title: `Plan change ${when === "immediate" ? "applied" : "scheduled"}`,
        body: `Your plan will change to ${to}${atEnd ? " at the end of the current billing period" : " now"}.`,
      },
      he: {
        title: when === "immediate" ? "תוכנית המנוי שונתה" : "שינוי תוכנית נקבע",
        body: `תוכנית המנוי תשתנה${to ? ` ל-${to}` : ""}${atEnd ? " בסוף תקופת החיוב הנוכחית" : " עכשיו"}.`,
      },
      link: "/settings/billing",
    };
  },
  "subscription.canceled": (e) => {
    const at = safe(e.data.effectiveAt, "");
    return {
      en: { title: "Subscription cancellation scheduled", body: `Your subscription will end${at ? ` on ${at}` : " at the end of the current period"}. You can resume anytime before then.` },
      he: { title: "ביטול המנוי נקבע", body: `המנוי יסתיים${at ? ` ב-${at}` : " בסוף התקופה הנוכחית"}. אפשר לחדש אותו עד אז.` },
      link: "/settings/billing",
    };
  },
  "subscription.resumed": () => ({
    en: { title: "Subscription resumed", body: "Your subscription will continue as normal." },
    he: { title: "המנוי חודש", body: "המנוי שלך ימשיך כרגיל." },
    link: "/settings/billing",
  }),
  "subscription.suspended": (e) => {
    const reason = safe(e.data.reason, "");
    return {
      en: { title: "Subscription suspended", body: `AI features are paused due to a billing issue${reason ? ` (${reason})` : ""}. Update your payment method to restore service.` },
      he: { title: "המנוי הושעה", body: `תכונות ה-AI מושהות בגלל בעיית חיוב${reason ? ` (${reason})` : ""}. עדכנו את אמצעי התשלום כדי לחדש את השירות.` },
      link: "/settings/billing",
    };
  },
  "subscription.past_due": () => ({
    en: { title: "Payment overdue", body: "We couldn't renew your subscription. We'll retry shortly - please check your payment method." },
    he: { title: "התשלום באיחור", body: "לא הצלחנו לחדש את המנוי. ננסה שוב בקרוב; כדאי לבדוק את אמצעי התשלום." },
    link: "/settings/billing",
  }),
  "invoice.issued": (e) => {
    const amount = safe(e.data.amount, "");
    return {
      en: { title: "New invoice", body: `A new invoice was issued${amount ? ` (${amount})` : ""}.` },
      he: { title: "חשבונית חדשה", body: `הונפקה חשבונית חדשה${amount ? ` (${amount})` : ""}.` },
      link: "/settings/billing/invoices",
    };
  },
  "invoice.paid": (e) => {
    const amount = safe(e.data.amount, "");
    return {
      en: { title: "Payment received", body: `Your payment${amount ? ` of ${amount}` : ""} was received. Thank you!` },
      he: { title: "התשלום התקבל", body: `התשלום${amount ? ` בסך ${amount}` : ""} התקבל. תודה!` },
      link: "/settings/billing/invoices",
    };
  },
  "payment_method.expiring": (e) => {
    const last4 = safe(e.data.last4, "");
    return {
      en: { title: "Card expiring soon", body: `Your card${last4 ? ` ending ${last4}` : ""} is expiring. Update it to avoid service interruption.` },
      he: { title: "תוקף הכרטיס עומד לפוג", body: `תוקף הכרטיס${last4 ? ` שמסתיים ב-${last4}` : ""} עומד לפוג. עדכנו אותו כדי למנוע הפסקת שירות.` },
      link: "/settings/billing",
    };
  },
  "credit.threshold": (e) => {
    const pct = safe(e.data.pct, "");
    return {
      en: { title: `AI Units: ${pct}% used`, body: `You've used ${pct}% of your monthly AI Units. Buy more or enable auto-purchase to avoid interruption.` },
      he: { title: `ניצלתם ${pct}% מיחידות ה-AI`, body: `ניצלתם ${pct}% מיחידות ה-AI החודשיות. אפשר לרכוש עוד או להפעיל רכישה אוטומטית.` },
      link: "/settings/billing/credits",
    };
  },
  "credit.exhausted": () => ({
    en: { title: "AI Units exhausted", body: "Your AI Units are used up. AI features are paused until you add more; the rest of the platform works normally." },
    he: { title: "יחידות ה-AI נגמרו", body: "יחידות ה-AI נגמרו. תכונות ה-AI מושהות עד שיתווספו עוד; שאר המערכת פועלת כרגיל." },
    link: "/settings/billing/credits",
  }),
  "credit.auto_purchase_succeeded": (e) => {
    const units = safe(e.data.units, "");
    return {
      en: { title: "Auto-purchase successful", body: `${units ? `${units} ` : ""}AI Units were added automatically.` },
      he: { title: "הרכישה האוטומטית הצליחה", body: `נוספו${units ? ` ${units}` : ""} יחידות AI אוטומטית.` },
      link: "/settings/billing/credits",
    };
  },
  "credit.auto_purchase_failed": () => ({
    en: { title: "Auto-purchase failed", body: "We couldn't auto-purchase AI Units. Please check your payment method." },
    he: { title: "הרכישה האוטומטית נכשלה", body: "לא הצלחנו לרכוש יחידות AI אוטומטית. בדקו את אמצעי התשלום." },
    link: "/settings/billing/credits",
  }),
  "credit.auto_purchase_ceiling_reached": (e) => {
    const ceiling = safe(e.data.ceiling, "");
    return {
      en: { title: "Auto-purchase monthly limit reached", body: `Auto-purchase hit your monthly spend limit${ceiling ? ` (${ceiling})` : ""}. Buy AI Units manually to continue.` },
      he: { title: "הרכישה האוטומטית הגיעה לתקרה", body: `הרכישה האוטומטית הגיעה לתקרת ההוצאה החודשית${ceiling ? ` (${ceiling})` : ""}. אפשר לרכוש יחידות AI ידנית.` },
      link: "/settings/billing/credits",
    };
  },

  // The body's wording is fixed (Omer, 2026-11-22) and is said whole; the
  // title is its opening words. The name and the address are the person's own.
  "member.joined_by_domain": (e) => {
    const name = safe(e.data.name, "");
    const email = safe(e.data.email, "");
    const who = name && email ? `${name} (${email})` : name || email;
    return {
      en: {
        title: "A new user joined your organization",
        body: `A new user joined your organization through your email domain${who ? `: ${who}` : ""}`,
      },
      he: {
        title: "משתמש חדש הצטרף לארגון",
        body: `משתמש חדש הצטרף לארגון דרך דומיין האימייל שלכם${who ? `: ${who}` : ""}`,
      },
      link: "/settings/people",
    };
  },
};

/** One language: the recipient's. English when the locale is anything else. */
export function renderTemplate(event: SystemEvent, locale: TemplateLocale = "en", viewerId?: string): RenderedTemplate {
  const fn = TEMPLATES[event.type];
  // Fallback for unknown event types - shouldn't happen but stay safe. No raw
  // event name or data: those are internal, and the title says it all.
  const t: Bilingual = fn
    ? fn(event, viewerId)
    : { en: { title: "New notification", body: "" }, he: { title: "התראה חדשה", body: "" } };
  const text = locale === "he" ? t.he : t.en;
  return { title: text.title, body: text.body, ...(t.link ? { link: t.link } : {}) };
}

/**
 * A plan's steps for this reader: an assignment to them is "you", to anyone
 * else by name (the third twin of lib/plan-summary in ai and conversation;
 * keep them in step).
 */
function planSummaryFor(steps: unknown, viewerId: string | undefined): string | null {
  if (!Array.isArray(steps) || !steps.length) return null;
  const said = (steps as any[]).map((st) => {
    const forAssignee = typeof st?.summaryForAssignee === "string" ? st.summaryForAssignee : null;
    if (forAssignee && viewerId && st?.target?.assigneeId === viewerId) return forAssignee;
    return typeof st?.summary === "string" ? st.summary : "";
  }).filter(Boolean);
  return said.length ? said.join("; ") : null;
}

/** The old divider: rows written before 2026-10-08 hold both languages in one body. */
const OLD_DIVIDER = /\n{1,2}- Hebrew -\n/;
/** A stored body in the reader's language: an old two-language body is cut at its divider. */
export function oneLanguage(body: string, locale: TemplateLocale): string {
  const m = OLD_DIVIDER.exec(body);
  if (!m) return body;
  return (locale === "he" ? body.slice(m.index + m[0].length) : body.slice(0, m.index)).trim();
}
