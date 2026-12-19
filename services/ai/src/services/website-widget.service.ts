/**
 * The Website widget (docs/api/website-widget-v1.md): ONE settings object over
 * the places the widget lives - the web chat account (the code snippet) and
 * every Shopify live chat account of the workspace. Stage A of
 * docs/product/website-widget.md.
 *
 * Nothing new is stored. The shared settings are written into each place's
 * own config through that place's own normaliser (WebchatConfig in
 * credentials, ShopifyLiveChatConfig in platformMeta), so both public APIs and
 * the bundle keep reading exactly what they read today. Shopify-only fields
 * (commerce, privacy, offline behaviour, the shop binding) are never touched
 * here.
 */
import {
  prisma,
  normalizeWebchatConfig,
  readShopifyLiveChatConfig,
  waMeDigits,
  getRedis,
  HANDOFF_TTL_SECONDS,
  handoffRefKey,
  newHandoffRef,
  type HandoffRecord,
  type WebchatConfig,
  type ShopifyChatUx,
  normalizeShopifyShopDomain,
  SHOPIFY_OPERATION,
  webchatSeedConfig,
  WEBCHAT_COPY,
  normalizeWhatsappPhone,
  PHONE_HANDOFF_TEMPLATE_NAME,
  waHandoffMode,
  isPaymentBlocked,
  clearPaymentBlock,
  readDurableSetting,
  writeDurableSetting,
  type WaHandoffMode,
  readSiteChatFacts,
  siteChatRefusalOf,
  siteChatStatus,
} from "@chatcenter/shared";

/** The durable setting the payment signal lives in, through the shared reader and writer. */
const SETTINGS = { read: (t: string, k: string) => readDurableSetting(t, k), write: (t: string, k: string, v: string | null, by?: string) => writeDurableSetting(t, k, v, by) };
import crypto from "crypto";
import { listChannels, saveChannelConfig } from "./shopify-live-chat.service";
import { activationSnapshot, provisionStoreChat } from "./shopify-chat-install.service";
import { loadConnection } from "./connectors/integration-framework";
import { answeringEmployee } from "./widget-assignment.service";
import { splitErrorCode } from "../lib/error-code";

export interface WidgetSettings {
  appearance: WebchatConfig["appearance"];
  ux: WebchatConfig["ux"];
  handoff: { allowHumanHandoff: boolean };
  offline: { message: string };
  /** The web chat's products (W9). Stored on the web chat only; the Shopify chat has its own. */
  commerce: WebchatConfig["commerce"];
  /** The header's name: the answering employee's, or ux.welcome.assistantName. Web chat only. */
  nameSource: WebchatConfig["nameSource"];
}

/** The settings as a webchat config sees them (the canonical projection). */
function fromWebchat(c: WebchatConfig): WidgetSettings {
  return {
    appearance: c.appearance,
    ux: c.ux,
    handoff: { allowHumanHandoff: c.behaviour.allowHumanHandoff },
    offline: { message: c.offline.message },
    commerce: c.commerce,
    nameSource: c.nameSource,
  };
}

/** A Shopify chat config, projected onto the same shape (for a workspace with no web chat yet). */
function fromShopify(platformMeta: unknown): WidgetSettings {
  const s = readShopifyLiveChatConfig(platformMeta);
  const base = normalizeWebchatConfig(null);
  return {
    appearance: {
      ...base.appearance,
      primaryColor: s.appearance.primaryColor,
      contrastColor: s.appearance.contrastColor,
      logoUrl: s.appearance.logoUrl,
      cornerRadius: s.appearance.cornerRadius,
      language: s.appearance.language as any,
      direction: s.appearance.direction as any,
      showPoweredBy: s.appearance.showPoweredBy,
    },
    ux: s.ux,
    handoff: { allowHumanHandoff: s.routing.allowHumanHandoff },
    offline: { message: s.hours.offlineMessage },
    commerce: base.commerce,
    // The Shopify chat's name is the one its merchant typed.
    nameSource: "custom",
  };
}

/**
 * The patch applied to a webchat config: normalised by the webchat
 * normaliser against the current config, so invalid values fall back.
 */
function nextWebchat(current: WebchatConfig, patch: Partial<WidgetSettings>): WebchatConfig {
  return normalizeWebchatConfig({
    v: 2,
    displayName: current.displayName,
    appearance: { ...current.appearance, ...(patch.appearance ?? {}) },
    ux: patch.ux ? deepMerge(current.ux, patch.ux) : current.ux,
    behaviour: { ...current.behaviour, ...(patch.handoff ? { allowHumanHandoff: patch.handoff.allowHumanHandoff } : {}) },
    offline: { ...current.offline, ...(patch.offline ?? {}) },
    commerce: patch.commerce
      ? { ...current.commerce, ...patch.commerce, promotions: { ...current.commerce.promotions, ...((patch.commerce as any).promotions ?? {}) } }
      : current.commerce,
    nameSource: patch.nameSource ?? current.nameSource,
  }, current);
}

function deepMerge(base: any, patch: any): any {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch ?? base;
  const out: any = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(base?.[k], v) : v;
  }
  return out;
}

/** The shared settings as a Shopify config patch: only the shared sections. */
export function shopifyPatchOf(s: Omit<WidgetSettings, "commerce" | "nameSource">): Record<string, unknown> {
  return {
    appearance: {
      primaryColor: s.appearance.primaryColor,
      contrastColor: s.appearance.contrastColor,
      logoUrl: s.appearance.logoUrl,
      cornerRadius: s.appearance.cornerRadius,
      language: s.appearance.language,
      direction: s.appearance.direction,
      showPoweredBy: s.appearance.showPoweredBy,
      // The storefront's public config still serves these three from
      // appearance; the web chat serves them from ux. Kept in step.
      avatarUrl: s.ux.welcome.avatarUrl,
      launcherIcon: s.ux.launcher.icon,
      launcherPosition: s.ux.launcher.position,
    },
    ux: s.ux,
    // The legacy welcome block is still read by older storefront code: kept
    // in step with ux.welcome, never left saying something else.
    welcome: {
      headline: s.ux.welcome.title,
      subline: s.ux.welcome.subtitle,
      assistantName: s.ux.welcome.assistantName,
      suggestedQuestions: s.ux.welcome.suggestedQuestions,
    },
    routing: { allowHumanHandoff: s.handoff.allowHumanHandoff },
    hours: { offlineMessage: s.offline.message },
  };
}

/**
 * Who answers the website channel: the "New conversation" automation that
 * matches it, else (a workspace not migrated yet) the playbook. Null when the
 * route depends on conditions, goes to a team, or nothing matches. This read
 * only the playbook until 2026-10-24, so after automations took over
 * (2026-10-22) it could name an employee the web chat no longer went to.
 */
export async function assignedEmployeeOf(tenantId: string): Promise<{ id: string; name: string } | null> {
  return (await answeringEmployee(tenantId, "WEBCHAT")).employee;
}

/**
 * The workspace's store chats that still belong to a store it holds (App Review 132211, 2026-11-22):
 * a channel retired with its store (uninstalled or replaced: DISCONNECTED) no longer feeds the widget's
 * settings, its places or its Install tab. Its conversations are untouched.
 */
async function liveStoreChannels(tenantId: string) {
  return (await listChannels(tenantId)).filter((c) => c.connectionStatus !== "DISCONNECTED");
}

/** A required template's state, as the templates screen says it (conversation lib/required-templates stateOf). */
export type PhoneHandoffTemplateState = "missing" | "draft" | "pending" | "approved" | "rejected";
export interface PhoneHandoffState {
  template: PhoneHandoffTemplateState;
  /** Meta's reason when it was rejected. */
  templateReason: string | null;
  /** A send failed for the WABA's payment in the last 24 hours (Meta 131042). */
  paymentBlocked: boolean;
  /** The number can send it now: connected, template approved, no payment failure. */
  ready: boolean;
}

/** The workspace's template language: its system language, one per workspace (as the required templates). */
async function workspaceLanguage(tenantId: string): Promise<"he" | "en"> {
  const t = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }).catch(() => null);
  return String(t?.defaultLocale ?? "").toLowerCase().startsWith("he") ? "he" : "en";
}

/** The approved-or-not template a number would send for "leave your number" (W2), and its language. */
export async function phoneHandoffTemplate(tenantId: string, channelAccountId: string): Promise<{ row: any | null; language: "he" | "en" }> {
  const language = await workspaceLanguage(tenantId);
  const rows = await prisma.messageTemplate.findMany({
    where: { tenantId, channel: "WHATSAPP" as any, name: PHONE_HANDOFF_TEMPLATE_NAME, language, OR: [{ channelAccountId }, { channelAccountId: null }] },
  });
  // This number's own row first, else an unbound one (the required-templates rule).
  const row = (rows as any[]).find((r) => r.channelAccountId === channelAccountId) ?? (rows as any[])[0] ?? null;
  return { row, language };
}

function templateStateOf(row: { status?: string } | null): PhoneHandoffTemplateState {
  if (!row) return "missing";
  switch (row.status) {
    case "APPROVED": return "approved";
    case "PENDING_APPROVAL": return "pending";
    case "REJECTED": return "rejected";
    default: return "draft";
  }
}

export async function phoneHandoffState(tenantId: string, channelAccountId: string, connected: boolean, now = new Date()): Promise<PhoneHandoffState> {
  const [{ row }, paymentBlocked] = await Promise.all([
    phoneHandoffTemplate(tenantId, channelAccountId),
    isPaymentBlocked(tenantId, channelAccountId, now, SETTINGS),
  ]);
  const template = templateStateOf(row);
  return { template, templateReason: row?.rejectionReason ?? null, paymentBlocked, ready: connected && template === "approved" && !paymentBlocked };
}

/**
 * The one state the widget gets (W2): "phone" (leave your number), "code" (the wa.me link with the
 * code, as before), "off" (no WhatsApp handoff). The WhatsApp kind of widget has no on-site chat to
 * leave a number in: it stays "code".
 */
export async function waHandoffModeFor(tenantId: string, ux: ShopifyChatUx, now = new Date()): Promise<{ mode: WaHandoffMode; target: { channelAccountId: string | null; digits: string } | null }> {
  const target = await handoffTarget(tenantId, ux);
  if (!target) return { mode: "off", target };
  // The business's choice (2026-12-02): "button" is the link always; "phone"/"both" switch "leave your number" on.
  const choice = ux.whatsapp.mode ?? null;
  const phoneOn = choice ? choice !== "button" : ux.whatsapp.phoneHandoff;
  if (!target.channelAccountId || !phoneOn || ux.kind === "whatsapp") return { mode: "code", target };
  // handoffTarget names a channel only while it is connected and has a number.
  const state = await phoneHandoffState(tenantId, target.channelAccountId, true, now).catch(() => null);
  const mode = waHandoffMode({
    codeAvailable: true,
    phoneHandoffOn: true,
    numberConnected: true,
    templateApproved: state?.template === "approved",
    paymentBlocked: state?.paymentBlocked ?? false,
    choice,
  });
  return { mode, target };
}

/** The workspace's WhatsApp numbers, for "Continue on WhatsApp", and whether each can take it. */
export async function whatsappNumbers(tenantId: string): Promise<Array<{ channelId: string; name: string; phone: string | null; available: boolean; reason?: "not_connected" | "number_unknown" }>> {
  const accounts = await prisma.channelAccount.findMany({
    where: { tenantId, channel: "WHATSAPP" as any },
    select: { id: true, displayName: true, connectionStatus: true, isActive: true, platformMeta: true },
    orderBy: { createdAt: "asc" },
  });
  if (!accounts.length) return [];
  const numbers = await (prisma as any).whatsAppNumber.findMany({
    where: { tenantId, channelAccountId: { in: accounts.map((a) => a.id) } },
    select: { channelAccountId: true, displayPhoneNumber: true },
  });
  const phoneOf = new Map<string, string | null>((numbers as any[]).map((n) => [n.channelAccountId, n.displayPhoneNumber ?? null]));
  return accounts.map((a) => {
    // An account connected before WhatsAppNumber rows existed has no row, but
    // its own platformMeta keeps the number Meta returned at connect: the same
    // fallback auth's storedPhoneNumber uses.
    const phone = phoneOf.get(a.id) ?? storedPhone(a.platformMeta);
    const connected = a.connectionStatus === "CONNECTED" && a.isActive;
    // No phone in a WhatsAppNumber row nor on the account: wa.me needs one.
    const reason = !connected ? "not_connected" as const : !waMeDigits(phone) ? "number_unknown" as const : undefined;
    return { channelId: a.id, name: a.displayName || phone || "WhatsApp", phone, available: !reason, ...(reason ? { reason } : {}) };
  });
}

function storedPhone(meta: unknown): string | null {
  const v = meta && typeof meta === "object" ? (meta as Record<string, unknown>).displayPhoneNumber : null;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** The wa.me digits the handoff opens, or null when the button must not show. */
export async function handoffTarget(tenantId: string, ux: ShopifyChatUx): Promise<{ channelAccountId: string | null; digits: string } | null> {
  if (!ux.whatsapp.enabled) return null;
  // A connected number wins: its replies reach the inbox and the handoff code
  // ties them to the website conversation.
  if (ux.whatsapp.channelAccountId) {
    const n = (await whatsappNumbers(tenantId)).find((x) => x.channelId === ux.whatsapp.channelAccountId);
    const digits = n?.available ? waMeDigits(n.phone) : null;
    if (digits) return { channelAccountId: n!.channelId, digits };
  }
  // Else a number typed by hand (2026-11-02): wa.me only, no channel behind it.
  const typed = waMeDigits(ux.whatsapp.phone ?? null);
  return typed ? { channelAccountId: null, digits: typed } : null;
}

/**
 * A new handoff code for `record`, stored for a week. Null when five random
 * codes in a row were taken (the caller answers "try again").
 */
export async function mintHandoffRef(record: HandoffRecord, random: (n: number) => Uint8Array): Promise<string | null> {
  const redis = getRedis();
  for (let i = 0; i < 5; i++) {
    const candidate = newHandoffRef(random);
    if (await redis.set(handoffRefKey(candidate), JSON.stringify(record), "EX", HANDOFF_TTL_SECONDS, "NX")) return candidate;
  }
  return null;
}

/**
 * The business's wordmark on the widget's bubble and pop-up (design 7):
 * its display name (the business profile's organizationName, else the
 * workspace name, the same rule the AI's company context uses) and its first
 * letter. Public by nature: the business's own name on its own site.
 * The initial is a whole grapheme (Hebrew, accents, emoji-safe), the first
 * letter or digit in the name, upper-cased where that means anything.
 */
export function brandFromName(raw: unknown): { name: string; initial: string } | null {
  const name = String(raw ?? "").replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!name) return null;
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name)].map((g) => g.segment);
  const first = graphemes.find((g) => /[\p{L}\p{N}]/u.test(g)) ?? graphemes[0]!;
  return { name, initial: first.toLocaleUpperCase() };
}

export async function brandOf(tenantId: string): Promise<{ name: string; initial: string } | null> {
  const profile = await (prisma as any).businessProfile.findUnique({ where: { tenantId }, select: { organizationName: true } }).catch(() => null);
  const fromProfile = brandFromName(profile?.organizationName);
  if (fromProfile) return fromProfile;
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }).catch(() => null);
  return brandFromName(tenant?.name);
}

/**
 * The workspace's CONNECTED WooCommerce store, or null (W9): the one store the
 * website widget's product cards may come from. An ERROR / DISCONNECTED
 * connection is no store: cards are not offered from a store we cannot read.
 */
export async function connectedWooStore(tenantId: string): Promise<{ storeUrl: string } | null> {
  const row = await prisma.tenantIntegration.findFirst({
    where: { tenantId, status: "CONNECTED" as any, integration: { slug: "woocommerce" } },
    select: { config: true },
  });
  const raw = (row?.config as any)?.storeUrl;
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" ? { storeUrl: `${u.origin}${u.pathname.replace(/\/+$/, "")}` } : null;
  } catch {
    return null;
  }
}

export class WidgetInputError extends Error {
  constructor(public code: string, public field: string) { super(code); }
}

/** The settings the screen shows: the web chat's, else the oldest store channel's. */
function settingsOf(webchat: { credentials: unknown } | null, shops: Array<{ config: any }>) {
  return webchat
    ? fromWebchat(normalizeWebchatConfig(webchat.credentials))
    : shops[0]
      ? fromShopify({ shopifyLiveChat: shops[0].config })
      : fromWebchat(normalizeWebchatConfig(null));
}

/**
 * The widget's shared settings as a patch for a store channel the workspace
 * did not have when they were last saved, or null when there is nothing to
 * copy (no web chat and no other store channel). A channel made by a connect
 * was created with the defaults - "Store Assistant", no avatar, no logo - while
 * the preview showed the workspace's own (prod 2026-10-30, Urban Supply).
 */
export async function widgetPatchFor(tenantId: string, exceptChannelId: string): Promise<Record<string, unknown> | null> {
  const [webchat, shops] = await Promise.all([
    prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any }, orderBy: { createdAt: "asc" } }),
    liveStoreChannels(tenantId),
  ]);
  const others = shops.filter((s) => s.id !== exceptChannelId);
  if (!webchat && !others.length) return null;
  return shopifyPatchOf(settingsOf(webchat, others));
}

export async function getWidget(tenantId: string) {
  const [webchat, shops] = await Promise.all([
    prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any }, orderBy: { createdAt: "asc" } }),
    liveStoreChannels(tenantId),
  ]);
  const settings = settingsOf(webchat, shops);
  return {
    settings,
    assignedEmployee: await assignedEmployeeOf(tenantId).catch(() => null),
    // Who answers the web chat and which automation says so ("set by
    // automation <name>"); the header shows this employee's name when
    // settings.nameSource is "employee".
    answering: await answeringEmployee(tenantId, "WEBCHAT").catch(() => ({ employee: null, automation: null })),
    // For "Continue on WhatsApp": the numbers to choose from, each with whether it can take it, and
    // whether it can send the "leave your number" template (W2).
    whatsappNumbers: await Promise.all((await whatsappNumbers(tenantId)).map(async (n) => ({
      ...n,
      phoneHandoff: await phoneHandoffState(tenantId, n.channelId, n.reason !== "not_connected").catch(() => null),
    }))),
    // What the widget offers now (W2): "phone", "code" or "off".
    waHandoffMode: (await waHandoffModeFor(tenantId, settings.ux).catch(() => ({ mode: "off" as WaHandoffMode }))).mode,
    // One site chat (2026-12-16): which chat is on, and the others to switch to.
    // A failed read leaves it null rather than failing the settings screen.
    siteChat: await siteChatStatus(prisma, tenantId).catch((e: any) => {
      console.warn("[website-widget] site chat status failed:", e?.message);
      return null;
    }),
    places: {
      code: webchat ? { channelId: webchat.id } : null,
      shopify: shops.map((s) => ({ channelId: s.id, shopDomain: s.config.shopDomain })),
    },
  };
}

/**
 * The workspace's web chat, created on the spot when it has no place at all -
 * the same row POST /api/channels/webchat/create makes: one per tenant, a
 * PENDING draft until a page loads it, seeded in the workspace's language.
 * Never refused for the plan's channel limit: the workspace's one website
 * chat is part of every plan (Omer, 2026-11-01: a widget save is never
 * refused for lack of a channel), so only a permission can refuse a save.
 *
 * A save made before the chat existed used to answer 409 WIDGET_NOT_CREATED
 * and keep nothing (prod 2026-11-01: 21 saves lost, then a WooCommerce connect
 * created the chat with the defaults, so the store showed defaults while the
 * preview showed the merchant's design).
 */
export async function ensureWebchat(tenantId: string) {
  const existing = await prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any }, orderBy: { createdAt: "asc" } });
  if (existing) return existing;
  // One site chat (2026-12-16): where the web chat may not go on (another site chat is on, or the workspace is on
  // Shopify), it is still made, switched off, so the save is kept; the owner switches in Settings.
  // A failed read keeps the old behaviour (a PENDING draft): the save is never lost over the status read.
  const refused = await readSiteChatFacts(prisma, tenantId)
    .then((facts) => siteChatRefusalOf(facts, { channel: "WEBCHAT" }))
    .catch((e: any) => {
      console.warn("[website-widget] site chat check failed, web chat made as a draft:", e?.message);
      return null;
    });
  return prisma.channelAccount.create({ data: await webchatCreateData(prisma, tenantId, { off: !!refused }) });
}

/** The row a new web chat starts as: a PENDING draft in the workspace's language, or switched off. */
export async function webchatCreateData(db: any, tenantId: string, opts: { off?: boolean } = {}) {
  const tenant = await db.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } });
  const locale = tenant?.defaultLocale;
  return {
    tenantId,
    channel: "WEBCHAT" as any,
    externalId: `widget_${crypto.randomBytes(12).toString("hex")}`,
    displayName: locale === "he" ? WEBCHAT_COPY.he.channelName : "Website Chat Widget",
    connectionStatus: (opts.off ? "DISCONNECTED" : "PENDING") as any,
    isActive: !opts.off,
    credentials: webchatSeedConfig(locale) as any,
  };
}

/**
 * Apply a partial settings object to every place. A workspace with no place
 * yet gets its web chat first (ensureWebchat), so the first save is kept.
 */
export async function putWidget(tenantId: string, patch: Partial<WidgetSettings>) {
  let [webchat, shops] = await Promise.all([
    prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any }, orderBy: { createdAt: "asc" } }),
    liveStoreChannels(tenantId),
  ]);
  if (!webchat && !shops.length) webchat = await ensureWebchat(tenantId);
  // A WhatsApp number for the handoff must be one of this workspace's.
  // A number typed by hand must be a phone number (normalised when stored).
  const typedPhone = (patch.ux as any)?.whatsapp?.phone;
  if (typeof typedPhone === "string" && typedPhone.trim() && !normalizeWhatsappPhone(typedPhone)) {
    throw new WidgetInputError("WHATSAPP_PHONE_INVALID", "ux.whatsapp.phone");
  }
  const chosen = (patch.ux as any)?.whatsapp?.channelAccountId;
  if (typeof chosen === "string" && chosen) {
    const owned = await prisma.channelAccount.findFirst({ where: { id: chosen, tenantId, channel: "WHATSAPP" as any }, select: { id: true } });
    if (!owned) throw new WidgetInputError("WHATSAPP_NUMBER_NOT_FOUND", "ux.whatsapp.channelAccountId");
  }
  // One canonical result, from the webchat normaliser, then written everywhere.
  const current = webchat
    ? normalizeWebchatConfig(webchat.credentials)
    : normalizeWebchatConfig({ v: 2, ...fromShopify({ shopifyLiveChat: shops[0]!.config }), behaviour: { allowHumanHandoff: fromShopify({ shopifyLiveChat: shops[0]!.config }).handoff.allowHumanHandoff } });
  const next = nextWebchat(current, patch);
  // The WhatsApp kind has no on-site chat: without a number that can take
  // the conversation it would be a widget that does nothing. Checked when the
  // save chooses the kind or the number, so a number that disconnects later
  // does not block saving a colour (the bootstrap then draws nothing).
  const choosing = !!patch.ux && ("kind" in (patch.ux as any) || "whatsapp" in (patch.ux as any));
  if (choosing && next.ux.kind === "whatsapp" && !(await handoffTarget(tenantId, next.ux))) {
    throw new WidgetInputError("WHATSAPP_KIND_NEEDS_NUMBER", "ux.kind");
  }
  if (webchat) {
    await prisma.channelAccount.update({ where: { id: webchat.id }, data: { credentials: next as any } });
  }
  // "Leave your number" switched on (W2): a payment failure recorded before is forgotten, so the
  // person who just fixed the WABA's payment sees it work now, not in a day.
  if (next.ux.whatsapp.phoneHandoff && !current.ux.whatsapp.phoneHandoff && next.ux.whatsapp.channelAccountId) {
    await clearPaymentBlock(tenantId, next.ux.whatsapp.channelAccountId, SETTINGS);
  }
  const shared = fromWebchat(next);
  for (const shop of shops) {
    await saveChannelConfig(shop, shopifyPatchOf(shared));
  }
  return getWidget(tenantId);
}

const HOUR = 60 * 60_000;

/** The public origin the snippet points at. */
function publicOrigin(): string {
  return String(process.env.APP_PUBLIC_URL || process.env.FRONTEND_URL || "").replace(/\/+$/, "");
}

export function snippetFor(widgetId: string, origin = publicOrigin()): string {
  const api = JSON.stringify(origin);
  return `<script>window.__chatcenter = { widgetId: ${JSON.stringify(widgetId)}, apiUrl: ${api} };</script>\n<script src=${JSON.stringify(`${origin}/widget/chatcenter-widget.js`)} charset="utf-8" async></script>`;
}

/** The shop this workspace's Core Shopify connection holds, when the storefront is funded. */
async function coreShopOf(tenantId: string): Promise<string | null> {
  const conn = await loadConnection({ tenantId, slug: "shopify", capability: SHOPIFY_OPERATION.STOREFRONT }).catch(() => null);
  return normalizeShopifyShopDomain((conn?.config as any)?.shopDomain ?? "") || null;
}

export async function installOf(tenantId: string, now = new Date()) {
  // The connected store gets its chat if the connect could not bind it then
  // (the Connector unpaid at the time), so this tab never offers an install
  // for a store that has no channel (2026-10-30).
  const coreShop = await coreShopOf(tenantId);
  if (coreShop) {
    const bound = await (prisma as any).shopifyChatInstallation.findFirst({
      where: { tenantId, shopDomain: coreShop, status: "ACTIVE" },
      select: { id: true },
    });
    if (!bound) await provisionStoreChat({ tenantId, shopDomain: coreShop }).catch(() => null);
  }
  const [webchat, allShops, installations] = await Promise.all([
    prisma.channelAccount.findFirst({ where: { tenantId, channel: "WEBCHAT" as any }, orderBy: { createdAt: "asc" } }),
    liveStoreChannels(tenantId),
    (prisma as any).shopifyChatInstallation.findMany({ where: { tenantId } }),
  ]);
  // Only the store that is connected now. A channel left from a store this
  // workspace replaced would put the wrong shop on the Install tab.
  const shops = coreShop ? allShops.filter((ch) => ch.config.shopDomain === coreShop) : allShops;
  const seen = (webchat?.platformMeta as any)?.webchatInstall ?? {};
  const shopify = [];
  for (const ch of shops) {
    const inst = (installations as any[]).find((i) => i.channelAccountId === ch.id || i.shopDomain === ch.config.shopDomain);
    const snap = inst ? await activationSnapshot(inst).catch(() => null) : null;
    const last = snap?.lastHeartbeatAt ?? (ch.config.install.lastHeartbeatAt ? new Date(ch.config.install.lastHeartbeatAt) : null);
    shopify.push({
      channelId: ch.id,
      shopDomain: ch.config.shopDomain,
      status: inst?.status === "UNINSTALLED" ? "uninstalled" : ch.config.enabled ? "active" : "not_enabled",
      // The theme's app embed loaded within a week (the diagnostics' own window).
      embedLive: !!last && now.getTime() - last.getTime() < 7 * 24 * HOUR,
      lastHeartbeatAt: last ? last.toISOString() : null,
      themeEditorUrl: snap?.themeEditorDeepLink ?? null,
    });
  }
  const woocommerce = await woocommerceInstall(tenantId);
  return {
    platforms: await commercePlatforms(tenantId, shopify, woocommerce),
    code: webchat
      ? {
          widgetId: webchat.externalId,
          snippet: snippetFor(webchat.externalId),
          status: webchat.connectionStatus === "CONNECTED" ? "live" : "not_seen",
          firstSeenAt: webchat.connectedAt ? webchat.connectedAt.toISOString() : null,
          lastSeenAt: webchat.lastHealthCheck ? webchat.lastHealthCheck.toISOString() : null,
          lastHost: typeof seen.lastHost === "string" ? seen.lastHost : null,
        }
      : null,
    shopify,
    // The plugin's sites (docs/api/woocommerce-plugin-v1.md §5); the code
    // snippet stays the way until one is connected.
    woocommerce,
  };
}

const COMMERCE_SLUGS = ["shopify", "woocommerce"] as const;
type CommercePlatform = (typeof COMMERCE_SLUGS)[number];
export type DataStatus = "connected" | "connecting" | "error" | "not_connected";
export type ChatStatus = "active" | "not_enabled" | "uninstalled" | "plugin" | "none";

/** A TenantIntegration status, as the install step needs it. */
export function dataStatusOf(row: { status: string; lastError: string | null } | null): DataStatus {
  if (!row) return "not_connected";
  if (row.status === "CONNECTED") return "connected";
  if (row.status === "PENDING" || row.status === "TESTING") return "connecting";
  // ERROR, or DISCONNECTED because something broke (a failed token refresh).
  return row.status === "ERROR" || row.lastError ? "error" : "not_connected";
}

/**
 * W11: which commerce platforms the workspace is connected to, for the
 * install step. Two facts per platform, never merged, because they can
 * disagree: `data` is the store connection the AI reads (TenantIntegration),
 * `chat` is where the widget is installed (the Shopify chat channel, the
 * WooCommerce plugin). "chat live, data broken" is a state worth showing.
 */
async function commercePlatforms(
  tenantId: string,
  shopify: Array<{ shopDomain: string | null; status: string }>,
  woocommerce: { status: "plugin" | "use_code"; sites: Array<{ siteUrl: string; status: string }> },
) {
  const rows = await prisma.tenantIntegration.findMany({
    where: { tenantId, integration: { slug: { in: [...COMMERCE_SLUGS] } } },
    select: { status: true, lastError: true, config: true, integration: { select: { slug: true } } },
  });
  const rowOf = (slug: CommercePlatform) => (rows as any[]).find((r) => r.integration?.slug === slug) ?? null;
  const errorOf = (row: any) => (row && dataStatusOf(row) === "error" ? splitErrorCode(row.lastError).lastErrorCode : null);

  const sh = rowOf("shopify");
  const shopChat: ChatStatus = shopify.some((s) => s.status === "active") ? "active"
    : shopify.some((s) => s.status === "not_enabled") ? "not_enabled"
    : shopify.some((s) => s.status === "uninstalled") ? "uninstalled"
    : "none";
  const wo = rowOf("woocommerce");
  const storeUrl = typeof (wo?.config as any)?.storeUrl === "string" ? (wo!.config as any).storeUrl as string : null;
  return [
    {
      platform: "shopify" as const,
      data: dataStatusOf(sh),
      dataErrorCode: errorOf(sh),
      chat: shopChat,
      stores: shopify.map((s) => s.shopDomain).filter((d): d is string => !!d),
    },
    {
      platform: "woocommerce" as const,
      data: dataStatusOf(wo),
      dataErrorCode: errorOf(wo),
      chat: (woocommerce.status === "plugin" ? "plugin" : "none") as ChatStatus,
      stores: [...new Set([...(storeUrl ? [storeUrl] : []), ...woocommerce.sites.filter((x) => x.status === "connected").map((x) => x.siteUrl)])],
    },
  ];
}

/**
 * The code snippet loaded on a page: last seen + host, at most hourly (it runs
 * on every page view of every visitor). One statement: the throttle is in the
 * WHERE (two visitors in the same second write once) and only the
 * `webchatInstall` key of platformMeta is replaced, never the rest of it.
 * Best-effort; never blocks the widget.
 */
export async function recordWebchatSeen(accountId: string, host: string | null, now = new Date()): Promise<boolean> {
  const since = new Date(now.getTime() - HOUR);
  const n = await prisma.$executeRaw`
    UPDATE "channel_accounts"
       SET "last_health_check" = ${now},
           "platform_meta" = CASE WHEN ${host}::text IS NULL THEN "platform_meta"
             ELSE COALESCE("platform_meta", '{}'::jsonb) || jsonb_build_object('webchatInstall', jsonb_build_object('lastHost', ${host}::text)) END
     WHERE "id" = ${accountId}
       AND ("last_health_check" IS NULL OR "last_health_check" < ${since})`;
  return n > 0;
}

/** The page's host, from the browser's own headers (never from the body). */
export function hostOf(origin: unknown, referer: unknown): string | null {
  for (const v of [origin, referer]) {
    if (typeof v !== "string" || !v) continue;
    try {
      const h = new URL(v).hostname.toLowerCase();
      if (h) return h.slice(0, 255);
    } catch { /* not a URL */ }
  }
  return null;
}

async function woocommerceInstall(tenantId: string) {
  const { sitesForInstall } = await import("./woocommerce-plugin.service");
  const sites = await sitesForInstall(tenantId).catch(() => []);
  return {
    status: sites.some((s) => s.status === "connected") ? ("plugin" as const) : ("use_code" as const),
    sites,
    downloadUrl: "/api/woocommerce-plugin/download",
  };
}
