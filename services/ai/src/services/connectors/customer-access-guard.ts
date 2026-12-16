/**
 * Deterministic cross-customer access guard for customer-channel tool calls.
 *
 * Live P0 (2026-07-20, urban-supply): from Omer's WhatsApp number the model
 * was talked into fetching Matan Amran's order #1004 - "verification" was the
 * attacker saying "yes" and retyping Matan's phone. The model then received
 * the full order (including the stored email) and even attempted
 * shopify.send_invoice to an attacker-supplied address. The LLM can never be
 * the authorization layer; this module is.
 *
 * Model: the AUTHENTICATED CHANNEL IDENTITY is authoritative. For WhatsApp
 * that is the inbound sender number on the conversation - anything typed
 * INSIDE the chat (phones, emails, names, order numbers, "yes I'm him") is
 * untrusted input. A tool call made on behalf of the customer channel may
 * only see resources whose stored identifiers match the channel identity, or
 * that an explicit, unexpired CustomerVerification grant (OTP to the STORED
 * destination) covers.
 *
 * Enforcement is BEFORE the model: executeAdapterTool consults this guard for
 * protected Shopify tools when the call runs with accessScope="customer" -
 * a denied result never reaches the LLM. Pre-flight blocks lookups whose
 * selector (phone/email) isn't the requester's; post-flight verifies the
 * RESOLVED resource's owner and filters list results. An AI-supplied flag can
 * never open access: the requester context is read from the conversation row,
 * never from tool args.
 */
import { prisma, autoLinkByShopifyCustomer, autoLinkByIdentifier } from "@chatcenter/shared";

// Shopify tools that return or act on customer/order-scoped data. Product,
// discount-catalog and segment tools are store-scoped and stay unguarded.
export const PROTECTED_SHOPIFY_TOOLS = new Set([
  "get_customer", "search_customers", "get_customer_by_email", "get_customer_by_phone",
  "get_customer_orders", "get_customer_addresses", "get_customer_tags", "get_customer_metafields",
  "get_customer_discounts", "summarize_customer", "get_customer_health",
  "get_orders", "get_order", "order_lookup", "search_orders", "get_order_items",
  "reconcile_order_items", "update_order_shipping_address", "exchange_order_item", "create_return",
  "get_financial_status", "check_payment_status", "get_fulfillment_status",
  "get_shipment_status", "track_shipment", "get_tracking_number", "get_tracking_url",
  "get_fulfillment_events", "check_delivery_eta", "check_pickup_point",
  "get_refund_status", "check_refund", "check_return_status", "get_returns", "get_return_reason",
  "find_latest_order", "find_delayed_order",
  "send_invoice", "resend_confirmation",
  // customer writes are cross-customer-abusable too (tagging/notes on a victim)
  "update_customer", "add_tag", "remove_tag", "update_metafield", "create_note",
]);

/**
 * WooCommerce tools on customer or order data (2026-10-13). Before this the
 * guard ran for Shopify only, so on a Woo store a customer in chat could ask
 * for another customer's order by number and get it. Store-scoped tools
 * (products, coupons) stay unguarded.
 */
export const PROTECTED_WOO_TOOLS = new Set([
  "get_order", "list_orders", "get_customer", "search_customers", "update_order_status",
  "list_order_notes", "add_order_note", "list_refunds", "create_refund", "cancel_order",
  "update_shipping_address", "update_customer", "list_customer_orders", "get_shipment_tracking",
  // A coupon from a customer conversation is a store credit for one of THEIR
  // orders (2026-10-14): guarded so the order it names is checked as theirs.
  "create_coupon",
]);

/** Konimbo orders (2026-11-27, item C): an order is the customer's own only (its phone or email), as on Woo. */
export const PROTECTED_KONIMBO_TOOLS = new Set(["get_order", "add_order_status"]);

export type GuardedProvider = "shopify" | "woocommerce";

/** The protected set for a provider, or null when the provider is not guarded. */
export function protectedToolsFor(provider: string): Set<string> | null {
  if (provider === "shopify") return PROTECTED_SHOPIFY_TOOLS;
  if (provider === "woocommerce") return PROTECTED_WOO_TOOLS;
  if (provider === "konimbo") return PROTECTED_KONIMBO_TOOLS;
  return null;
}

/**
 * Tools that act on the REQUESTER'S OWN record, and no one else's.
 *
 * These carry no customer selector in their schema at all. The difference from
 * the protected list above is the difference between checking an answer and
 * not asking the question: a protected tool takes a selector and we verify it,
 * a self-scoped tool takes none and the backend supplies it. A model cannot
 * get ownership wrong when ownership is not one of its arguments.
 *
 * Anything selector-shaped that arrives in the args of one of these is
 * stripped before the adapter sees it - not honoured, not merely rejected.
 */
export const SELF_SCOPED_SHOPIFY_TOOLS = new Set([
  "update_my_profile",
]);

export interface RequesterIdentity {
  /** Normalized phone suffixes (last 9 digits) proven by the channel. */
  phoneSuffixes: Set<string>;
  /** Lowercased emails proven by the channel/contact record. */
  emails: Set<string>;
  /** Shopify customer ids granted via contact linkage or verification. */
  customerIds: Set<string>;
  conversationId: string;
  channelSenderId: string | null;
  /**
   * The channel sender is a phone the channel proved (WhatsApp). An Instagram
   * or Messenger sender id is a long number too, and is no phone at all
   * (2026-12-04): it never counts as one. Absent means not proven.
   */
  senderIsPhone?: boolean;
  /**
   * Orders opened by an order-scoped code (OTP to the order's STORED phone or
   * email), as "provider:ref" keys. Such a grant opens that order only: not
   * every order or customer that shares its phone.
   */
  grantedOrders?: Set<string>;
  /**
   * The granted orders opened by their number and the phone or email used on them (order-pair-check, method
   * "order_pair"): the customer proved they know the order, not who they are, so its personal details never reach
   * the model (redactPairOrder). Keys as in grantedOrders.
   */
  pairOrders?: Set<string>;
  /** The conversation's channel (upper case). */
  channel?: string;
}

/** The channels whose sender id is a phone the channel itself proved. */
export const PHONE_PROVING_CHANNELS = new Set(["WHATSAPP"]);
/**
 * The channels that prove who the customer is (2026-12-15, Support's audit): WhatsApp proves the phone, email
 * proves the address the mail came from. Website chat, Instagram and Messenger prove neither; there an order is
 * opened by the order-code verification, or not at all.
 */
export const IDENTITY_PROVING_CHANNELS = new Set(["WHATSAPP", "EMAIL"]);
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Nothing proves who this customer is: no phone, email, customer id or opened order. */
export function hasNoIdentity(identity: RequesterIdentity): boolean {
  return !identity.phoneSuffixes.size && !identity.emails.size && !identity.customerIds.size && !identity.grantedOrders?.size;
}

/**
 * What the model is told when a customer's orders cannot be read because nothing proves who they are (2026-12-15,
 * Support: on website chat it asked for a phone, then an email, both were thrown away, and it handed over;
 * phone_email_or_customer_id_required 37, 23 and 16 times on three stores). A typed phone or email never finds
 * orders by itself. With verification on, the order number is the one thing to ask for (a code follows). With it off
 * (Omer, 2026-12-15): the order number AND the phone or email used on that order, in one question; the system checks
 * the pair when the customer writes it (order-pair-check), and the model never looks the order up itself.
 */
export function noIdentityReason(verificationOn: boolean): string {
  return verificationOn
    ? "no_customer_identity: this chat cannot prove who the customer is, so their orders cannot be found by phone, email or name, and a phone number or email they type cannot be used. " +
        "Ask only for the order number: a verification code then goes to the contact details stored on that order. Never ask for a phone number or an email address."
    : "no_customer_identity: this chat cannot prove who the customer is, so an order is opened only by its number together with the phone number or email used on that order. " +
        "Ask for both in one question: the order number, and the phone number or email the order was placed with. The system checks them when the customer writes them; do not look the order up yourself. " +
        "Do not hand over for this: only if the customer asks for a person.";
}

/**
 * On a channel that proves no identity with order verification off, every refusal of an order says the one thing
 * that opens it (the ask in noIdentityReason(false)), not "offer a code or a person" (2026-12-15, Omer). Null
 * elsewhere: the refusal's own words stand.
 */
export async function pairAskFor(identity: RequesterIdentity, tenantId: string, conversationId: string): Promise<string | null> {
  if (!identity.channel || IDENTITY_PROVING_CHANNELS.has(identity.channel)) return null;
  return (await orderVerificationOn(tenantId, conversationId)) ? null : noIdentityReason(false);
}

/** Order verification on for this conversation's employee (the same setting the v3 order gate reads). */
export async function orderVerificationOn(tenantId: string, conversationId: string): Promise<boolean> {
  try {
    // The conversation's employee is assignedAiAgentId (2026-12-15: "aiAgentId" is no field; the read threw, the catch
    // said off, and a verification-on chat was told to hand the order to the team).
    const conv = await (prisma as any).conversation.findFirst({ where: { id: conversationId, tenantId }, select: { assignedAiAgentId: true } });
    if (!conv?.assignedAiAgentId) return false;
    const agent = await (prisma as any).aIAgent.findFirst({ where: { id: conv.assignedAiAgentId, tenantId }, select: { interactiveMessages: true } });
    return (agent?.interactiveMessages as any)?.orderVerification?.enabled === true;
  } catch {
    return false;
  }
}

/**
 * A phone number given as an order number (2026-12-15, Support: the model passed the customer's 10-digit mobile as
 * order_id). Phone-shaped: a + or 00 prefix, a national number starting with 0 (9 or 10 digits), or 972 then 8 or 9
 * digits, with or without dashes and spaces. A store's own long order ids (Shopify's 13 digits) are none of these.
 */
export function phoneShapedOrderRef(v: unknown): boolean {
  const raw = String(v ?? "").trim();
  if (!raw) return false;
  if (/^\+/.test(raw) && /^\+[\d\s\-()]{7,}$/.test(raw)) return true;
  const digits = raw.replace(/[\s\-().]/g, "");
  if (!/^\d+$/.test(digits)) return false;
  return /^00\d{8,15}$/.test(digits) || /^0\d{8,9}$/.test(digits) || /^972\d{8,9}$/.test(digits);
}

/** An order's grant key: provider plus its number or id, without "#" or spaces. */
export function orderGrantKey(provider: string, ref: unknown): string | null {
  const r = String(ref ?? "").replace(/^#/, "").replace(/\s+/g, "").toLowerCase();
  if (!r || r.length > 40) return null;
  return `${String(provider).toLowerCase()}:${r}`;
}

/** The scope stored on an order-scoped verification row. */
export function orderGrantScope(provider: string, ref: unknown): string | null {
  const k = orderGrantKey(provider, ref);
  return k ? `order:${k}` : null;
}

/** The refs an order object answers to: Woo id and number, Shopify id, name ("#1001") and order_number. */
function orderRefsOf(obj: Record<string, any>): string[] {
  return [obj.id, obj.number, obj.order_number, obj.name, obj.order_id, obj.order_name].filter((x) => x != null && x !== "").map(String);
}

function grantedOrder(identity: RequesterIdentity, provider: string, obj: Record<string, any>): boolean {
  if (!identity.grantedOrders?.size) return false;
  return orderRefsOf(obj).some((r) => { const k = orderGrantKey(provider, r); return !!k && identity.grantedOrders!.has(k); });
}

/** The pair-check method (order-pair-check.service PAIR_METHOD; kept here so the guard needs no import of it). */
export const ORDER_PAIR_METHOD = "order_pair";

/**
 * Keys never shown of an order opened by a pair (2026-12-15, Omer: "never reveal the address or any other personal
 * detail"): addresses, names, phones, emails, the customer record, notes, IPs and browser data, free meta data.
 * Status, dates, totals, items, shipping method and tracking stay.
 */
const PAIR_HIDDEN_KEY = /^(billing|shipping|billing_address|shipping_address|customer|default_address|addresses|destination|origin_address|client_details|browser_ip|customer_ip_address|customer_user_agent|note|note_attributes|customer_note|meta_data|_links)$|(^|_)(email|phone|first_name|last_name|full_name|company|address[12]?|city|zip|postcode|province|province_code|country_code|latitude|longitude)$/i;

export function stripPersonal(v: unknown, depth = 0): unknown {
  if (depth > 6 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => stripPersonal(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (PAIR_HIDDEN_KEY.test(k)) continue;
    out[k] = stripPersonal(x, depth + 1);
  }
  return out;
}

function pairOrderOf(identity: RequesterIdentity, provider: string, obj: Record<string, any>): boolean {
  if (!identity.pairOrders?.size) return false;
  return orderRefsOf(obj).some((r) => { const k = orderGrantKey(provider, r); return !!k && identity.pairOrders!.has(k); });
}

/** Owned by what the channel proves (phone, email, customer id), not only by a grant. */
function provenOwner(identity: RequesterIdentity, obj: Record<string, any>, provider: string): boolean {
  const bare: RequesterIdentity = { ...identity, grantedOrders: new Set() };
  return provider === "woocommerce" ? wooOwnerMatches(bare, obj) : ownerMatches(bare, obj, provider);
}

/**
 * An order (or a list of them) the customer opened by a pair, without its personal details; anything else as it was.
 * Applied after the owner check, so only what the requester may see at all gets here.
 */
export function redactPairOrder(identity: RequesterIdentity, result: unknown, provider: string): unknown {
  if (!identity.pairOrders?.size || result == null || typeof result !== "object") return result;
  const one = (o: unknown) => (o && typeof o === "object" && !Array.isArray(o) && pairOrderOf(identity, provider, o as any) && !provenOwner(identity, o as any, provider) ? stripPersonal(o) : o);
  return Array.isArray(result) ? result.map(one) : one(result);
}

export function phoneSuffix(v: unknown): string | null {
  const digits = String(v ?? "").replace(/\D/g, "");
  if (digits.length < 7) return null;
  return digits.slice(-9);
}

function mask(v: string): string {
  if (v.includes("@")) {
    const [u, d] = v.split("@");
    return `${(u || "").slice(0, 1)}***@${d ?? ""}`;
  }
  const digits = v.replace(/\D/g, "");
  return `***${digits.slice(-4)}`;
}

/**
 * Resolve the trusted requester identity for a conversation: the inbound
 * channel sender plus the tenant contact record it maps to, plus any ACTIVE
 * CustomerVerification grants (OTP completed against a STORED destination).
 */
export async function resolveRequesterIdentity(
  tenantId: string,
  conversationId: string,
): Promise<RequesterIdentity | null> {
  const conv = await (prisma as any).conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { customerExternalId: true, channel: true },
  });
  if (!conv) return null;
  const channel = String(conv.channel ?? "").toUpperCase();
  const senderIsPhone = PHONE_PROVING_CHANNELS.has(String(conv.channel ?? "").toUpperCase());
  const identity: RequesterIdentity = {
    phoneSuffixes: new Set(),
    emails: new Set(),
    customerIds: new Set(),
    conversationId,
    channelSenderId: conv.customerExternalId ?? null,
    senderIsPhone,
    grantedOrders: new Set(),
    pairOrders: new Set(),
    channel,
  };
  const senderSuffix = senderIsPhone ? phoneSuffix(conv.customerExternalId) : null;
  if (senderSuffix) identity.phoneSuffixes.add(senderSuffix);
  // An email conversation's sender is the address the mail came from: proven like a WhatsApp number (2026-12-15).
  const sender = String(conv.customerExternalId ?? "").trim().toLowerCase();
  if (String(conv.channel ?? "").toUpperCase() === "EMAIL" && EMAIL_SHAPE.test(sender)) identity.emails.add(sender);

  const contact = conv.customerExternalId
    ? await (prisma as any).contact.findFirst({
        where: { tenantId, externalId: conv.customerExternalId },
        select: { phone: true, email: true, metadata: true },
      })
    : null;
  if (contact) {
    const s = phoneSuffix(contact.phone);
    if (s) identity.phoneSuffixes.add(s);
    if (contact.email) identity.emails.add(String(contact.email).toLowerCase());
    const crmId = (contact.metadata as any)?.crmContactId;
    if (crmId) identity.customerIds.add(String(crmId));
    // Written by `rememberShopifyCustomer` after a self-service profile
    // change. A customer who updates their own phone number would otherwise
    // stop matching their own orders on the very next turn - the channel
    // sender is unchanged, but the stored phone it was being compared against
    // is not. A separate key from crmContactId on purpose: when another CRM is
    // the source of truth, that field means something else and must not be
    // overwritten by a Shopify id.
    const shopId = (contact.metadata as any)?.shopifyCustomerId;
    if (shopId) identity.customerIds.add(String(shopId));
  }

  // Explicit verification grants: OTP proven against the STORED destination of
  // the target customer, scoped to this tenant+conversation, unexpired.
  try {
    const grants = await (prisma as any).customerVerification.findMany({
      where: {
        tenantId,
        conversationId,
        verifiedAt: { not: null },
        expiresAt: { gt: new Date() },
      },
      select: { targetCustomerId: true, targetPhone: true, targetEmail: true, scope: true, method: true },
    });
    for (const g of grants) {
      // An order-scoped grant opens its order, and nothing that shares its phone or email.
      if (typeof g.scope === "string" && g.scope.startsWith("order:")) {
        identity.grantedOrders!.add(g.scope.slice("order:".length));
        if (g.method === ORDER_PAIR_METHOD) identity.pairOrders!.add(g.scope.slice("order:".length));
        continue;
      }
      if (g.targetCustomerId) identity.customerIds.add(String(g.targetCustomerId));
      const s = phoneSuffix(g.targetPhone);
      if (s) identity.phoneSuffixes.add(s);
      if (g.targetEmail) identity.emails.add(String(g.targetEmail).toLowerCase());
    }
  } catch {
    // Table may not exist yet in older DBs - verification then simply grants
    // nothing extra. Fail toward LESS access, never more.
  }
  return identity;
}

type Verdict = { allowed: true } | { allowed: false; reason: string };

function ownsPhone(id: RequesterIdentity, v: unknown): boolean {
  const s = phoneSuffix(v);
  return !!s && id.phoneSuffixes.has(s);
}
function ownsEmail(id: RequesterIdentity, v: unknown): boolean {
  const e = String(v ?? "").trim().toLowerCase();
  return !!e && id.emails.has(e);
}
function ownsCustomerId(id: RequesterIdentity, v: unknown): boolean {
  const c = String(v ?? "").trim();
  return !!c && id.customerIds.has(c);
}

/**
 * PRE-FLIGHT: reject lookups whose SELECTOR already names someone else.
 * A typed phone/email in chat is untrusted - if it isn't the requester's own
 * (or covered by a verification grant), the provider is never even called.
 */
export function checkArgsAllowed(
  identity: RequesterIdentity,
  toolName: string,
  args: Record<string, any>,
): Verdict {
  if (args.phone != null && !ownsPhone(identity, args.phone)) {
    return { allowed: false, reason: `selector_phone_not_owned:${mask(String(args.phone))}` };
  }
  if (args.email != null && !ownsEmail(identity, args.email)) {
    return { allowed: false, reason: `selector_email_not_owned:${mask(String(args.email))}` };
  }
  if (args.customer_id != null && !ownsCustomerId(identity, args.customer_id)) {
    return { allowed: false, reason: "selector_customer_id_not_owned" };
  }
  // Financial documents go ONLY to the destination already stored on the
  // verified order. A chat-supplied override ("send it to my other email") is
  // an account-change, not a resend - always denied here.
  if (toolName === "send_invoice" && args.to != null) {
    return { allowed: false, reason: "invoice_destination_override_denied" };
  }
  return { allowed: true };
}

/**
 * The selector a self-scoped tool runs with - derived, never accepted.
 *
 * Prefers a customer id the system already knows (contact linkage or an OTP
 * grant, both server-written) and falls back to the authenticated channel
 * sender. Returns null when the channel proved nothing, in which case the call
 * must fail rather than run against an unknown record.
 *
 * The full channel sender is used here, not the 9-digit suffix the ownership
 * comparison works in: a suffix is enough to REFUSE a mismatch but not enough
 * to LOOK SOMETHING UP, and quietly searching on a truncated phone would be a
 * fine way to find the wrong person.
 */
export function deriveSelfSelector(identity: RequesterIdentity): Record<string, string> | null {
  if (identity.customerIds.size === 1) {
    return { customer_id: [...identity.customerIds][0] };
  }
  if (identity.senderIsPhone && identity.channelSenderId && phoneSuffix(identity.channelSenderId)) {
    const raw = String(identity.channelSenderId);
    return { phone: raw.startsWith("+") ? raw : `+${raw}` };
  }
  if (identity.emails.size === 1) return { email: [...identity.emails][0] };
  return null;
}

/**
 * The selectors as the model meant them (2026-12-16, AMITTA: find_delayed_order came with the sender's phone plus
 * email:"" and customer_id:"", the "" was judged as an email the customer does not own, and 7 of 7 lookups were
 * refused): each trimmed, and a blank one dropped as if never passed.
 */
export function withoutBlankSelectors(args: Record<string, any>): Record<string, any> {
  if (!args || typeof args !== "object") return args;
  const out: Record<string, any> = { ...args };
  for (const k of ["phone", "email", "customer_id"]) {
    const v = out[k];
    if (v == null || typeof v === "object") continue;
    const t = String(v).trim();
    if (t) out[k] = t; else delete out[k];
  }
  return out;
}

/** Shopify tools that find the customer's own orders by phone, email or customer id. */
export const SHOPIFY_ORDERS_BY_CUSTOMER = new Set(["find_delayed_order", "get_customer_orders", "find_latest_order"]);

/**
 * A Woo order lookup the model made without a phone, email or customer id:
 * filled with the requester's own proven phone (the channel sender) and their
 * one stored email. Anything the model did pass is left for checkArgsAllowed
 * to judge.
 */
export function withOwnOrderSelectors(identity: RequesterIdentity, args: Record<string, any>): Record<string, any> {
  if (args.customer_id != null || args.phone != null || args.email != null) return args;
  const out: Record<string, any> = { ...args };
  if (identity.senderIsPhone && identity.channelSenderId && phoneSuffix(identity.channelSenderId)) out.phone = String(identity.channelSenderId);
  if (identity.emails.size === 1) out.email = [...identity.emails][0];
  return out;
}

/** Selector-shaped keys a self-scoped tool must never receive from the model. */
const SELECTOR_KEYS = ["customer_id", "customerId", "id"];

/**
 * Where the derived selector is handed to the adapter.
 *
 * Under its own reserved key, not merged into the arguments, because on
 * `update_my_profile` the arguments ARE the new values: an injected
 * `{ phone: "+972…" }` selector is indistinguishable from the customer asking
 * to change their phone to that number. Live (2026-08-02) the merged form sent
 * the derived selector into the field validator, which rejected `customer_id`
 * as an unsupported field and then reported `nothing_to_update` for a change
 * the customer had just confirmed.
 *
 * `email` and `phone` are no longer stripped for the same reason - on a
 * self-scoped tool they are values, not selectors, and ownership does not
 * depend on them.
 */
export const SELF_SCOPE_KEY = "__selfScope";

/**
 * Strip every selector the model supplied and substitute the derived one.
 *
 * Stripping rather than rejecting is deliberate here. A rejection teaches the
 * model to retry with a different guess; a silent substitution means the guess
 * never mattered. The stripped keys are returned so the denial audit can record
 * that an attempt was made.
 */
export function applySelfScope(
  identity: RequesterIdentity,
  args: Record<string, any>,
): { args: Record<string, any>; stripped: string[] } | null {
  const selector = deriveSelfSelector(identity);
  if (!selector) return null;
  const stripped: string[] = [];
  const next: Record<string, any> = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (SELECTOR_KEYS.includes(k)) {
      if (v != null && v !== "") stripped.push(k);
      continue;
    }
    next[k] = v;
  }
  return { args: { ...next, [SELF_SCOPE_KEY]: selector }, stripped };
}

/**
 * Remember which Shopify customer this conversation is, after we have proven
 * it by resolving one server-side.
 *
 * The controlled reconciliation path for an identifier change: once the id is
 * on the contact, ownership survives the customer editing the very phone or
 * email the ownership check was using. Never throws - failing to record this
 * costs a later re-resolution, not access.
 */
export async function rememberShopifyCustomer(
  tenantId: string,
  conversationId: string,
  customerId: string | number | null | undefined,
): Promise<void> {
  if (customerId == null || customerId === "") return;
  try {
    const conv = await (prisma as any).conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { customerExternalId: true },
    });
    if (!conv?.customerExternalId) return;
    const contact = await (prisma as any).contact.findFirst({
      where: { tenantId, externalId: conv.customerExternalId },
      select: { id: true, metadata: true },
    });
    if (!contact) return;
    const metadata = { ...((contact.metadata as any) ?? {}), shopifyCustomerId: String(customerId) };
    await (prisma as any).contact.update({ where: { id: contact.id }, data: { metadata } });
    // The same Shopify customer already known as another contact (another
    // channel, an earlier conversation) is the same person: link them
    // (2026-10-11, shared lib/identity-links). A display fact only:
    // resolveRequesterIdentity above reads this conversation's OWN contact and
    // never follows a link, so a link grants no access to anyone's orders.
    await autoLinkByShopifyCustomer({ tenantId, contactId: contact.id, shopifyCustomerId: String(customerId) })
      .catch((err: any) => console.warn("[guard] same-customer link failed:", err?.message));
  } catch (err: any) {
    console.warn("[guard] could not record resolved Shopify customer:", err?.message);
  }
}

/**
 * WooCommerce keeps an order's owner in billing/shipping, and a customer's in
 * email + billing. Its customer ids are never trusted as proof here: the
 * identity's customer ids are Shopify's, and a guest order has customer_id 0.
 */
function wooOwnerMatches(identity: RequesterIdentity, obj: Record<string, any>): boolean {
  if (grantedOrder(identity, "woocommerce", obj)) return true;
  const phones = [obj.billing?.phone, obj.shipping?.phone, obj.phone];
  const emails = [obj.billing?.email, obj.email];
  return phones.some((p) => ownsPhone(identity, p)) || emails.some((e) => ownsEmail(identity, e));
}

/**
 * For a WRITE: the order must positively match the requester (no owner fields is not enough). An order opened by a
 * pair (number + phone or email) is opened for reading only: it never makes a write the requester's.
 */
export function wooOrderOwned(identity: RequesterIdentity, order: unknown): boolean {
  if (!order || typeof order !== "object" || Array.isArray(order)) return false;
  const pair = identity.pairOrders;
  const forWrite: RequesterIdentity = pair?.size
    ? { ...identity, grantedOrders: new Set([...(identity.grantedOrders ?? [])].filter((k) => !pair.has(k))) }
    : identity;
  return wooOwnerMatches(forWrite, order as Record<string, any>);
}

/** What an order opened by a pair may be asked: its status, payment, shipping and tracking, items, refunds and returns. */
export const PAIR_READ_TOOLS = new Set([
  "shopify.get_order", "shopify.order_lookup", "shopify.get_order_items", "shopify.get_financial_status", "shopify.check_payment_status",
  "shopify.get_fulfillment_status", "shopify.get_shipment_status", "shopify.track_shipment", "shopify.get_tracking_number",
  "shopify.get_tracking_url", "shopify.get_fulfillment_events", "shopify.check_delivery_eta", "shopify.check_pickup_point",
  "shopify.get_refund_status", "shopify.check_refund", "shopify.check_return_status", "shopify.get_returns", "shopify.get_return_reason",
  "woocommerce.get_order", "woocommerce.list_refunds", "woocommerce.get_shipment_tracking",
  "konimbo.get_order",
]);

/**
 * A customer whose only access is orders opened by a pair asks for anything else of an order or a customer (a change,
 * an invoice, a note, a customer record): refused before the store is asked (2026-12-15). Null when allowed.
 */
export function pairOnlyRefusal(identity: RequesterIdentity, slug: string, toolName: string): string | null {
  if (!identity.pairOrders?.size) return null;
  const otherGrants = [...(identity.grantedOrders ?? [])].some((k) => !identity.pairOrders!.has(k));
  if (identity.phoneSuffixes.size || identity.emails.size || identity.customerIds.size || otherGrants) return null;
  if (PAIR_READ_TOOLS.has(`${slug}.${toolName}`)) return null;
  return "order_read_only: this order was opened by its number and the phone or email on it, for its status, shipping and tracking, and items only. " +
    "Nothing can be changed or sent from this chat, and no other details of it or of the customer can be read. Say so; hand over only if the customer asks for a person.";
}

function wooLooksCustomerScoped(obj: Record<string, any>): boolean {
  return obj.billing !== undefined || obj.email !== undefined || obj.customer_id !== undefined || obj.shipping !== undefined;
}

function wooHasOwnerFields(obj: Record<string, any>): boolean {
  return obj.billing?.email != null || obj.billing?.phone != null || obj.email != null || obj.shipping?.phone != null;
}

/** Extract owner identifiers from a Shopify order/customer-shaped object. */
function ownerMatches(identity: RequesterIdentity, obj: Record<string, any>, provider: string = "shopify"): boolean {
  if (grantedOrder(identity, provider, obj)) return true;
  const phones = [obj.phone, obj.customer?.phone, obj.customer?.default_address?.phone,
    obj.shipping_address?.phone, obj.billing_address?.phone];
  const emails = [obj.email, obj.contact_email, obj.customer?.email];
  const ids = [obj.customer?.id, obj.customer_id, obj.orders_count != null || obj.tags !== undefined ? obj.id : undefined];
  return (
    phones.some((p) => ownsPhone(identity, p)) ||
    emails.some((e) => ownsEmail(identity, e)) ||
    ids.some((c) => c != null && ownsCustomerId(identity, c))
  );
}

function looksCustomerScoped(obj: Record<string, any>): boolean {
  return (
    obj.email !== undefined || obj.contact_email !== undefined || obj.customer !== undefined ||
    obj.phone !== undefined || obj.orders_count !== undefined ||
    obj.financial_status !== undefined || obj.order_id !== undefined || obj.name !== undefined
  );
}

/**
 * POST-FLIGHT: the RESOLVED resource must belong to the requester. Arrays are
 * filtered to owned entries; a scalar result owned by someone else is denied
 * outright and never reaches the model.
 */
export function checkResultAllowed(
  identity: RequesterIdentity,
  toolName: string,
  result: unknown,
  provider: GuardedProvider = "shopify",
): { allowed: true; result: unknown } | { allowed: false; reason: string } {
  if (result == null || typeof result !== "object") return { allowed: true, result };

  if (provider === "woocommerce") {
    if (Array.isArray(result)) {
      const scoped = result.filter((x) => x && typeof x === "object" && wooLooksCustomerScoped(x));
      if (!scoped.length) return { allowed: true, result };
      const owned = result.filter((x) => !(x && typeof x === "object" && wooLooksCustomerScoped(x)) || wooOwnerMatches(identity, x));
      if (!owned.length) return { allowed: false, reason: `result_not_owned:${toolName}` };
      return { allowed: true, result: owned };
    }
    const obj = result as Record<string, any>;
    if (wooLooksCustomerScoped(obj) && wooHasOwnerFields(obj) && !wooOwnerMatches(identity, obj)) {
      return { allowed: false, reason: `result_not_owned:${toolName}` };
    }
    return { allowed: true, result };
  }

  if (Array.isArray(result)) {
    const scoped = result.filter((x) => x && typeof x === "object" && looksCustomerScoped(x));
    if (!scoped.length) return { allowed: true, result };
    const owned = result.filter(
      (x) => !(x && typeof x === "object" && looksCustomerScoped(x)) || ownerMatches(identity, x),
    );
    if (!owned.length) return { allowed: false, reason: `result_not_owned:${toolName}` };
    return { allowed: true, result: owned };
  }

  const obj = result as Record<string, any>;
  // Wrapper shapes ({order_id, refunds}, {customer, recent_orders}, …): check
  // nested owner-bearing objects when the top level has no identifiers.
  if (looksCustomerScoped(obj)) {
    if (ownerMatches(identity, obj)) return { allowed: true, result };
    // Wrappers like {order_id, name, refunds:[…]} carry no owner fields at all
    // - those were already authorized at resolve time by the pre-flight +
    // the order-returning tools; only DENY when identifiers exist and differ.
    const hasOwnerFields =
      obj.email != null || obj.contact_email != null || obj.phone != null ||
      obj.customer?.id != null || obj.customer?.email != null || obj.customer?.phone != null;
    if (hasOwnerFields) return { allowed: false, reason: `result_not_owned:${toolName}` };
    return { allowed: true, result };
  }
  if (obj.customer && typeof obj.customer === "object") {
    if (!ownerMatches(identity, obj)) return { allowed: false, reason: `result_not_owned:${toolName}` };
  }
  return { allowed: true, result };
}

/** Persist a security event (masked) + loud log. Never throws. */
export async function recordSecurityDenial(opts: {
  tenantId: string;
  conversationId: string;
  channelSenderId: string | null;
  toolName: string;
  reason: string;
  args: Record<string, any>;
  /** The provider the tool belongs to (it was always logged as shopify). */
  provider?: GuardedProvider;
}): Promise<void> {
  const tool = `${opts.provider ?? "shopify"}.${opts.toolName}`;
  console.error(
    `[SECURITY] cross-customer access denied tenant=${opts.tenantId} conv=${opts.conversationId} ` +
      `sender=${opts.channelSenderId ? mask(opts.channelSenderId) : "?"} tool=${tool} reason=${opts.reason}`,
  );
  try {
    await (prisma as any).auditLog.create({
      data: {
        tenantId: opts.tenantId,
        actorType: "system",
        action: "security.cross_customer_access_denied",
        targetType: "conversation",
        targetId: opts.conversationId,
        metadata: {
          tool,
          reason: opts.reason,
          channelSender: opts.channelSenderId ? mask(opts.channelSenderId) : null,
          requestedPhone: opts.args.phone ? mask(String(opts.args.phone)) : undefined,
          requestedEmail: opts.args.email ? mask(String(opts.args.email)) : undefined,
          requestedOrder: opts.args.order_name ?? opts.args.order_id ?? undefined,
        } as any,
      },
    });
  } catch (err: any) {
    console.error("[SECURITY] denial audit write failed:", err?.message);
  }
}

/**
 * A Woo order the requester owns (already ownership-checked: its billing or
 * shipping phone/email is theirs) may carry ANOTHER identifier of theirs: the
 * guest checkout's email, a second phone. The same person, so feed it to the
 * shared identifier rules (2026-10-14, Omer: "if a customer orders as a guest,
 * I still want to find them"): linked to a contact that channel proved that
 * identifier, only suggested to one where it was merely typed. A display fact:
 * resolveRequesterIdentity reads this conversation's own contact and never
 * follows a link, so this grants no access to anyone's orders. Never throws.
 */
export async function linkFromWooOrders(tenantId: string, conversationId: string, identity: RequesterIdentity, result: unknown): Promise<number> {
  try {
    const orders = (Array.isArray(result) ? result : result && typeof result === "object" ? [result] : [])
      .filter((o: any) => o && typeof o === "object" && (o.billing || o.shipping) && wooOwnerMatches(identity, o));
    const ids = new Map<string, { type: "email" | "phone"; value: string }>();
    for (const o of orders.slice(0, 10) as any[]) {
      const email = typeof o.billing?.email === "string" ? o.billing.email.trim().toLowerCase() : "";
      if (email.includes("@") && !identity.emails.has(email)) ids.set(`e:${email}`, { type: "email", value: email });
      for (const p of [o.billing?.phone, o.shipping?.phone]) {
        const suffix = phoneSuffix(p);
        if (suffix && !identity.phoneSuffixes.has(suffix)) ids.set(`p:${suffix}`, { type: "phone", value: String(p) });
      }
    }
    if (!ids.size || !identity.channelSenderId) return 0;
    const contact = await (prisma as any).contact.findFirst({
      where: { tenantId, externalId: identity.channelSenderId, mergedIntoId: null },
      select: { id: true },
    });
    if (!contact) return 0;
    let n = 0;
    for (const identifier of [...ids.values()].slice(0, 3)) {
      const r = await autoLinkByIdentifier({ tenantId, senderContactId: contact.id, identifier }).catch(() => null);
      if (r && r.outcome !== "no_match") n++;
    }
    return n;
  } catch (err: any) {
    console.warn(`[guard] woo order identifiers not linked conv=${conversationId}: ${err?.message}`);
    return 0;
  }
}
