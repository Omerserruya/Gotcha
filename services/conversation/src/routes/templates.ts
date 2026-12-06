import { Router, Request, Response } from "express";
import { prisma, authenticate, resolveTenant, requireActiveTenant, requireOnboardingOrActiveTenant, requireRole, decryptCredentials, assertPublicUrl, metaGraphBaseUrl, resolveVoicePublicUrl, AppOriginError, resolvePrimaryWhatsAppAccount } from "@chatcenter/shared";
import { REMOVAL_LINE, hasRemovalLine } from "@chatcenter/shared/src/lib/marketing-optout";
import { normalizeWebchatConfig } from "@chatcenter/shared/src/lib/webchat-widget";
import { REQUIRED_TEMPLATES, REQUIRED_ROLES, ORDER_CODE_EXPIRY_MINUTES, draftFields, stateOf, languagesFor, requiredRolesFor, type RequiredRole, type TemplateLanguage } from "../lib/required-templates";

const router = Router();

const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
const META_APP_ID = process.env.META_APP_ID || process.env.FACEBOOK_APP_ID || "";

/**
 * Upload a media file to Meta via the Resumable Upload API and return the
 * `h` handle suitable for `example.header_handle` on template submission.
 *
 * Two-step protocol:
 *   1. POST /{APP_ID}/uploads?file_name=…&file_length=…&file_type=…   → upload session id
 *   2. POST /{upload-session-id}  with body = file bytes              → handle
 *
 * Returns null (with a console.warn) on any failure so the caller can fall
 * back to submitting without the example - Meta will still reject media
 * templates without it, but the failure is at the Meta layer and surfaced
 * by the existing 400 path rather than throwing here.
 */
async function uploadMediaForTemplateExample(
  url: string,
  accessToken: string,
): Promise<string | null> {
  if (!META_APP_ID) {
    console.warn("[meta-template-upload] META_APP_ID not configured");
    return null;
  }
  try {
    // 1. Download the example file. SSRF guard: `url` is the tenant-supplied
    // template media example (headerContent); block private/metadata targets
    // at DNS resolution before fetching.
    await assertPublicUrl(url);
    const fileRes = await fetch(url);
    if (!fileRes.ok) {
      console.warn("[meta-template-upload] download failed", url, fileRes.status);
      return null;
    }
    const ab = await fileRes.arrayBuffer();
    const buf = Buffer.from(ab);
    const guessedType = fileRes.headers.get("content-type") || guessMimeFromUrl(url);
    const fileName = (() => {
      try {
        const u = new URL(url);
        const n = u.pathname.split("/").filter(Boolean).pop();
        return n || "example";
      } catch {
        return "example";
      }
    })();

    // 2. Open the upload session.
    const sessionQs = new URLSearchParams({
      file_name: fileName,
      file_length: String(buf.length),
      file_type: guessedType,
      access_token: accessToken,
    });
    const sessRes = await fetch(`${FB_API_URL}/${META_APP_ID}/uploads?${sessionQs.toString()}`, {
      method: "POST",
    });
    const sessJson = (await sessRes.json()) as any;
    if (!sessRes.ok || !sessJson?.id) {
      console.warn("[meta-template-upload] open session failed", sessJson);
      return null;
    }
    const sessionId = String(sessJson.id);

    // 3. Stream the bytes (single chunk - example files are small).
    const upRes = await fetch(`${FB_API_URL}/${sessionId}`, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${accessToken}`,
        file_offset: "0",
      },
      body: buf,
    });
    const upJson = (await upRes.json()) as any;
    if (!upRes.ok || !upJson?.h) {
      console.warn("[meta-template-upload] upload failed", upJson);
      return null;
    }
    return String(upJson.h);
  } catch (err) {
    console.warn("[meta-template-upload] threw:", (err as { message?: string })?.message);
    return null;
  }
}

function guessMimeFromUrl(url: string): string {
  const ext = (url.split("?")[0]?.split(".").pop() || "").toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "mp4") return "video/mp4";
  if (ext === "mov") return "video/quicktime";
  if (ext === "pdf") return "application/pdf";
  return "application/octet-stream";
}

async function resolveWabaCreds(tenantId: string, template: { channelAccountId: string | null }) {
  const channelAccount = template.channelAccountId
    ? await prisma.channelAccount.findFirst({
        where: {
          id: template.channelAccountId,
          tenantId,
          channel: "WHATSAPP",
          isActive: true,
          connectionStatus: "CONNECTED",
        },
      })
    : // Unbound: the tenant's primary number, not whichever row came first;
      // with two WABAs that was the wrong business account.
      (await resolvePrimaryWhatsAppAccount(tenantId, { where: { connectionStatus: "CONNECTED" }, db: prisma })).account;
  if (!channelAccount) return { error: "No connected WhatsApp channel found for this template" as const };
  const creds = decryptCredentials(channelAccount.credentials as any);
  const accessToken = creds?.accessToken;
  const wabaId = creds?.wabaId;
  if (!accessToken || !wabaId) return { error: "WhatsApp channel missing credentials" as const };
  return { channelAccount, accessToken, wabaId };
}

async function deleteMetaTemplate(wabaId: string, accessToken: string, name: string, hsmId?: string | null) {
  const qs = new URLSearchParams({ name });
  if (hsmId) qs.set("hsm_id", hsmId);
  const url = `${FB_API_URL}/${wabaId}/message_templates?${qs.toString()}`;
  const res = await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${accessToken}` } });
  const data: any = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Meta's refusal as the screen shows it: its own words (error_user_msg, else message), verbatim, with its codes. */
export function metaRefusal(data: any): { error: "meta_error"; message: string; metaCode: number | null; metaSubcode: number | null } {
  const e = data?.error ?? {};
  return { error: "meta_error", message: String(e.error_user_msg || e.message || "Meta refused the request."), metaCode: typeof e.code === "number" ? e.code : null, metaSubcode: typeof e.error_subcode === "number" ? e.error_subcode : null };
}

/** Edit a template already at Meta (POST /{template-id}): its components, and its category when it changed. */
async function editMetaTemplate(accessToken: string, metaTemplateId: string, payload: { components: any[]; category?: string }) {
  const res = await fetch(`${FB_API_URL}/${encodeURIComponent(metaTemplateId)}`, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const data: any = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function normalizeMetaName(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 512);
}

/** Extract `{{var}}` placeholder keys from a Meta template text in order
 *  of appearance. Duplicates are collapsed (Meta wants one example per
 *  unique placeholder). */
function extractPlaceholders(text: string): string[] {
  const re = /\{\{\s*([\w-]+)\s*\}\}/g;
  const seen = new Set<string>();
  const order: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const key = m[1];
    if (!seen.has(key)) {
      seen.add(key);
      order.push(key);
    }
  }
  return order;
}

/** Build the Meta `example` object for a component that contains placeholders.
 *  Picks positional format when the placeholders are all numeric ({{1}}),
 *  named-params format otherwise ({{first_name}}). */
function buildExample(
  text: string,
  declaredVariables: Array<{ key?: string; sample?: string }> | undefined,
  scope: "header" | "body",
): Record<string, unknown> | null {
  const keys = extractPlaceholders(text);
  if (keys.length === 0) return null;

  const sampleByKey = new Map<string, string>();
  if (Array.isArray(declaredVariables)) {
    for (const v of declaredVariables) {
      if (v && typeof v.key === "string") {
        sampleByKey.set(v.key, v.sample && String(v.sample).trim() ? String(v.sample) : `sample_${v.key}`);
      }
    }
  }
  const sampleFor = (key: string): string =>
    sampleByKey.get(key) || (/^\d+$/.test(key) ? `sample_${key}` : `sample_${key}`);

  const allNumeric = keys.every((k) => /^\d+$/.test(k));

  if (allNumeric) {
    // Positional: {{1}}, {{2}} → example.body_text = [[v1, v2]] (or header_text = [v1, ...]).
    const sortedKeys = [...keys].sort((a, b) => Number(a) - Number(b));
    const values = sortedKeys.map((k) => sampleFor(k));
    if (scope === "header") return { header_text: values };
    return { body_text: [values] };
  }

  // Named params (newer Meta format).
  const namedParams = keys.map((k) => ({ param_name: k, example: sampleFor(k) }));
  if (scope === "header") return { header_text_named_params: namedParams };
  return { body_text_named_params: namedParams };
}

/**
 * An AUTHENTICATION template's components (2026-12-04, order_code): Meta writes the text itself, so
 * there is no body text, only the security line, the expiry footer and the one-time-password button.
 */
export function authenticationComponents(template: any): any[] {
  const btn = (Array.isArray(template.buttons) ? template.buttons : []).find((b: any) => String(b?.type ?? "").toUpperCase() === "OTP");
  return [
    { type: "BODY", add_security_recommendation: true },
    { type: "FOOTER", code_expiration_minutes: ORDER_CODE_EXPIRY_MINUTES },
    { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE", ...(btn?.text ? { text: String(btn.text).slice(0, 25) } : {}) }] },
  ];
}

function buildMetaComponents(template: any, mediaHeaderHandle?: string | null) {
  if (String(template.category ?? "").toUpperCase() === "AUTHENTICATION") return authenticationComponents(template);
  const components: any[] = [];
  const declaredVars = Array.isArray(template.variables) ? template.variables : [];

  if (template.headerType && template.headerType !== "NONE") {
    if (template.headerType === "TEXT") {
      const headerText = template.headerContent || "";
      const headerExample = buildExample(headerText, declaredVars, "header");
      components.push({
        type: "HEADER",
        format: "TEXT",
        text: headerText,
        ...(headerExample ? { example: headerExample } : {}),
      });
    } else {
      // MEDIA headers - Meta requires example.header_handle with a handle
      // from the Resumable Upload API. The caller uploads the example URL
      // (stored on the template's headerContent) before calling us and
      // passes the resulting handle here.
      components.push({
        type: "HEADER",
        format: template.headerType,
        ...(mediaHeaderHandle ? { example: { header_handle: [mediaHeaderHandle] } } : {}),
      });
    }
  }

  const bodyText = template.body || "";
  const bodyExample = buildExample(bodyText, declaredVars, "body");
  components.push({
    type: "BODY",
    text: bodyText,
    ...(bodyExample ? { example: bodyExample } : {}),
  });

  if (template.footer) components.push({ type: "FOOTER", text: template.footer });

  // BUTTONS - Meta accepts up to 3 buttons in a template. QUICK_REPLY is
  // the common case for "tap to re-open the 24h window" flows; URL and
  // PHONE_NUMBER are also supported. Mixed types are NOT allowed: all
  // QUICK_REPLY OR all URL/PHONE_NUMBER (Meta enforces this and will
  // reject mixed sets at registration time).
  const rawButtons = Array.isArray(template.buttons) ? template.buttons : [];
  const buttons = rawButtons
    .filter((b: any) => b && typeof b === "object" && typeof b.text === "string" && b.text.trim())
    .slice(0, 3)
    .map((b: any) => {
      const text = String(b.text).trim();
      const type = String(b.type || "QUICK_REPLY").toUpperCase();
      if (type === "URL") {
        // A URL with a {{1}} suffix needs an example full URL, or Meta rejects
        // the template (the missed-call callback button, B1).
        const url = String(b.url || "").trim();
        return { type: "URL", text, url, ...(url.includes("{{1}}") && typeof b.example === "string" && b.example ? { example: [b.example] } : {}) };
      }
      if (type === "PHONE_NUMBER" || type === "PHONE") {
        return { type: "PHONE_NUMBER", text, phone_number: String(b.phoneNumber || b.phone_number || "").trim() };
      }
      return { type: "QUICK_REPLY", text };
    });
  if (buttons.length > 0) {
    components.push({ type: "BUTTONS", buttons });
  }
  return components;
}

router.get("/", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { channel, channelAccountId, status, category, page, limit } = req.query;
    const pageNum = page ? parseInt(page as string, 10) : 1;
    const limitNum = limit ? parseInt(limit as string, 10) : 50;
    const skip = (pageNum - 1) * limitNum;

    const where: any = { tenantId: req.tenantId! as string };
    if (channel) where.channel = channel;
    if (channelAccountId) where.channelAccountId = channelAccountId;
    if (status) where.status = status;
    if (category) where.category = category;

    const [items, total] = await Promise.all([
      prisma.messageTemplate.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        skip,
        take: limitNum,
      }),
      prisma.messageTemplate.count({ where }),
    ]);

    res.json({ data: items, total, page: pageNum, limit: limitNum });
  } catch (err) {
    console.error("List templates error:", err);
    res.status(500).json({ error: "Failed to list templates" });
  }
});

// ─── Required templates per WhatsApp number (B9, 2026-10-13) ───────────────
//
// Registered above "/:id" so it can never swallow these paths.

async function whatsappAccount(tenantId: string, channelAccountId: unknown) {
  if (typeof channelAccountId !== "string" || !channelAccountId) return null;
  return prisma.channelAccount.findFirst({
    where: { id: channelAccountId, tenantId, channel: "WHATSAPP" },
    select: { id: true, connectionStatus: true, isActive: true },
  });
}

/** Is the missed-call message in use: a voice number forwarding to an agent and calling back agent-first? */
async function voiceMissedCallInUse(tenantId: string): Promise<boolean> {
  const v = await prisma.voiceChannel.findFirst({
    where: { inboundMode: "FORWARD_TO_AGENT" as any, outboundMode: "AGENT_FIRST" as any, parent: { tenantId } },
    select: { id: true },
  });
  return !!v;
}

/**
 * Is the website widget's "leave your number" on, on THIS number (W2)? The widget's settings live on the
 * workspace's web chat; the option is in use when the WhatsApp handoff is on, the option is on, and it
 * names this number.
 */
export async function websitePhoneHandoffOn(tenantId: string, channelAccountId: string): Promise<boolean> {
  const webchat = await prisma.channelAccount.findFirst({
    where: { tenantId, channel: "WEBCHAT" as any },
    orderBy: { createdAt: "asc" },
    select: { credentials: true },
  });
  if (!webchat) return false;
  const wa = normalizeWebchatConfig(webchat.credentials).ux.whatsapp;
  return wa.enabled && wa.phoneHandoff && wa.channelAccountId === channelAccountId;
}

/** This number already has a website_handoff template (W2), in any state. */
async function handoffTemplateExists(tenantId: string, channelAccountId: string): Promise<boolean> {
  const row = await prisma.messageTemplate.findFirst({
    where: { tenantId, channel: "WHATSAPP" as any, name: REQUIRED_TEMPLATES.website_handoff.name, channelAccountId },
    select: { id: true },
  });
  return !!row;
}

/**
 * Is order verification on for any of the workspace's AI employees (2026-12-04)? It is kept in
 * AIAgent.interactiveMessages.orderVerification.enabled (the ai service writes it).
 */
export async function orderVerificationOn(tenantId: string): Promise<boolean> {
  const agents = await prisma.aIAgent.findMany({ where: { tenantId }, select: { interactiveMessages: true } });
  return agents.some((a: any) => (a.interactiveMessages as any)?.orderVerification?.enabled === true);
}

/** The workspace already has an order_code template on this number or unbound, in any state (no dead end). */
async function orderCodeTemplateExists(tenantId: string, channelAccountId: string): Promise<boolean> {
  const row = await prisma.messageTemplate.findFirst({
    where: { tenantId, channel: "WHATSAPP" as any, name: REQUIRED_TEMPLATES.order_code.name, OR: [{ channelAccountId }, { channelAccountId: null }] },
    select: { id: true },
  });
  return !!row;
}

/** The public voice address, or null when it is not configured (production without VOICE_PUBLIC_URL). */
function voiceOrigin(): string | null {
  try { return resolveVoicePublicUrl(); } catch (e) { if (e instanceof AppOriginError) return null; throw e; }
}

/** The required templates of one number, each with its state. */
// Read is onboarding-reachable (the channels step shows a new number's
// required templates); submitting them to Meta still needs the paid product.
router.get("/required", authenticate, resolveTenant, requireOnboardingOrActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId! as string;
    const account = await whatsappAccount(tenantId, req.query.channelAccountId);
    if (!account) { res.status(404).json({ error: "WhatsApp number not found", code: "NUMBER_NOT_FOUND" }); return; }
    // ?language=he|en picks the language; without it, the workspace's.
    const asked = req.query.language;
    if (asked !== undefined && asked !== "he" && asked !== "en") {
      res.status(400).json({ error: "language must be he or en", code: "BAD_LANGUAGE" }); return;
    }
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } });
    const defaultLanguage = languagesFor(tenant?.defaultLocale)[0];
    const languages: TemplateLanguage[] = asked ? [asked as TemplateLanguage] : [defaultLanguage];
    // missed_call only while a voice number uses it (B1).
    // website_handoff on the number the widget's "leave your number" uses while it is on (W2), and on a
    // number that already has the template in any state: a rejected one stays listed after the option
    // is switched off, so the person can fix it and switch the option on again (no dead end).
    const roles = requiredRolesFor({
      voiceMissedCall: await voiceMissedCallInUse(tenantId),
      websitePhoneHandoff: (await websitePhoneHandoffOn(tenantId, account.id)) || (await handoffTemplateExists(tenantId, account.id)),
      // order_code while order verification is on, and on a number that already has it in any state.
      orderVerification: (await orderVerificationOn(tenantId)) || (await orderCodeTemplateExists(tenantId, account.id)),
    });
    const origin = voiceOrigin();
    const names = roles.map((r) => REQUIRED_TEMPLATES[r].name);
    const existing = await prisma.messageTemplate.findMany({
      where: { tenantId, channel: "WHATSAPP" as any, name: { in: names }, OR: [{ channelAccountId: account.id }, { channelAccountId: null }] },
    });
    const items = roles.flatMap((role) =>
      languages.map((language) => {
        // This number's own row first, else an unbound one.
        const rows = existing.filter((t: any) => t.name === REQUIRED_TEMPLATES[role].name && t.language === language);
        const t: any = rows.find((x: any) => x.channelAccountId === account.id) ?? rows[0] ?? null;
        const urlRole = REQUIRED_TEMPLATES[role].buttonKind === "URL";
        const suggestion = urlRole && !origin ? { body: REQUIRED_TEMPLATES[role].text[language].body, buttons: [] } : draftFields(role, language, undefined, origin ?? undefined);
        return {
          role,
          // Required because a feature in use sends it (missed_call), not always.
          conditional: !!REQUIRED_TEMPLATES[role].when,
          name: REQUIRED_TEMPLATES[role].name,
          language,
          category: REQUIRED_TEMPLATES[role].category,
          // Meta fixes its text (authentication): shown, not editable.
          editable: REQUIRED_TEMPLATES[role].category !== "AUTHENTICATION",
          state: stateOf(t),
          templateId: t?.id ?? null,
          reason: t?.rejectionReason ?? null,
          body: t?.body ?? suggestion.body,
          buttons: t?.buttons ?? suggestion.buttons,
        };
      }),
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      data: {
        channelAccountId: account.id,
        connectionStatus: account.connectionStatus,
        // Meta accepts a template only from a connected number.
        canSubmit: account.connectionStatus === "CONNECTED" && account.isActive,
        languages,
        defaultLanguage,
        items,
      },
    });
  } catch (err) {
    console.error("Required templates error:", err);
    res.status(500).json({ error: "Failed to list required templates" });
  }
});

/**
 * Approve (or edit) one required template: saved as a DRAFT on this number,
 * and submitted to Meta only when `submit` is true and the number is
 * connected. An approved or pending one is not changed here (Outreach >
 * templates edits it).
 */
router.post("/required", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId! as string;
    const { channelAccountId, role, language, body, button, submit } = (req.body ?? {}) as {
      channelAccountId?: string; role?: string; language?: string; body?: string; button?: string | null; submit?: boolean;
    };
    if (!REQUIRED_ROLES.includes(role as RequiredRole)) { res.status(400).json({ error: "Unknown role", code: "UNKNOWN_ROLE" }); return; }
    if (language !== "he" && language !== "en") { res.status(400).json({ error: "language must be he or en", code: "BAD_LANGUAGE" }); return; }
    if (body !== undefined && (typeof body !== "string" || !body.trim() || body.length > 1024)) {
      res.status(400).json({ error: "body must be 1-1024 characters", code: "BAD_BODY" }); return;
    }
    const account = await whatsappAccount(tenantId, channelAccountId);
    if (!account) { res.status(404).json({ error: "WhatsApp number not found", code: "NUMBER_NOT_FOUND" }); return; }

    let origin: string | undefined;
    if (REQUIRED_TEMPLATES[role as RequiredRole].buttonKind === "URL") {
      origin = voiceOrigin() ?? undefined;
      if (!origin) { res.status(409).json({ error: "The server has no public voice address (VOICE_PUBLIC_URL), so the callback button has nowhere to point", code: "VOICE_PUBLIC_URL_MISSING" }); return; }
    }
    const fields = draftFields(role as RequiredRole, language as TemplateLanguage, { body, button }, origin);
    const current = await prisma.messageTemplate.findFirst({
      where: { tenantId, channel: "WHATSAPP" as any, channelAccountId: account.id, name: fields.name, language: fields.language },
    });
    if (current && (current.status === "APPROVED" || current.status === "PENDING_APPROVAL")) {
      res.status(409).json({ error: "Already submitted; edit it in Outreach > templates", code: "ALREADY_SUBMITTED", data: current }); return;
    }
    const saved = current
      ? await prisma.messageTemplate.update({ where: { id: current.id }, data: { body: fields.body, buttons: fields.buttons as any, variables: fields.variables as any, category: fields.category } })
      : await prisma.messageTemplate.create({ data: { tenantId, channelAccountId: account.id, ...fields, buttons: fields.buttons as any, variables: fields.variables as any, status: "DRAFT" } as any });

    if (!submit) { res.status(current ? 200 : 201).json({ data: saved, submitted: false }); return; }
    if (account.connectionStatus !== "CONNECTED" || !account.isActive) {
      res.status(409).json({ error: "The number is still connecting; the template is saved and can be submitted once it is connected", code: "NUMBER_NOT_CONNECTED", data: saved }); return;
    }
    const out = await submitTemplateToMeta(tenantId, saved.id);
    res.status(out.status).json({ ...out.body, submitted: out.status === 200 });
  } catch (err) {
    console.error("Save required template error:", err);
    res.status(500).json({ error: "Failed to save the template" });
  }
});

/**
 * Read this number's templates from Meta (GET /{waba}/message_templates) into
 * our rows: statuses and Meta ids for the ones we know, new rows for the ones
 * made elsewhere (WhatsApp Manager). Nothing is written to Meta.
 */
router.post("/sync", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId! as string;
    const account = await whatsappAccount(tenantId, req.body?.channelAccountId);
    if (!account) { res.status(404).json({ error: "WhatsApp number not found", code: "NUMBER_NOT_FOUND" }); return; }
    const resolved = await resolveWabaCreds(tenantId, { channelAccountId: account.id });
    if ("error" in resolved) { res.status(409).json({ error: resolved.error, code: "NUMBER_NOT_CONNECTED" }); return; }
    const out = await syncTemplatesFromMeta(tenantId, account.id, resolved.wabaId, resolved.accessToken);
    res.json({ data: out });
  } catch (err) {
    console.error("Template sync error:", err);
    res.status(500).json({ error: "Failed to read templates from Meta" });
  }
});

const META_STATUS: Record<string, "APPROVED" | "PENDING_APPROVAL" | "REJECTED"> = {
  APPROVED: "APPROVED",
  PENDING: "PENDING_APPROVAL",
  IN_APPEAL: "PENDING_APPROVAL",
  REJECTED: "REJECTED",
  PAUSED: "REJECTED",
  DISABLED: "REJECTED",
};

/** Exported for tests: the Meta list in, our rows out. */
export async function syncTemplatesFromMeta(tenantId: string, channelAccountId: string, wabaId: string, accessToken: string) {
  let url: string | null = `${FB_API_URL}/${wabaId}/message_templates?fields=id,name,language,status,category,components,rejected_reason&limit=100`;
  let created = 0, updated = 0, seen = 0, skipped = 0;
  for (let page = 0; url && page < 20; page++) {
    const r: any = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    const json: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(json?.error?.message || `Meta answered ${r.status}`);
    for (const t of (json.data ?? []) as any[]) {
      seen++;
      const status = META_STATUS[String(t.status)];
      if (!status || !t.name || !t.language) { skipped++; continue; }
      const comps: any[] = Array.isArray(t.components) ? t.components : [];
      const bodyText = comps.find((c) => c.type === "BODY")?.text ?? "";
      const header = comps.find((c) => c.type === "HEADER");
      const footer = comps.find((c) => c.type === "FOOTER")?.text ?? null;
      const buttons = (comps.find((c) => c.type === "BUTTONS")?.buttons ?? []).map((b: any) => ({ type: b.type, text: b.text, ...(b.url ? { url: b.url } : {}), ...(b.phone_number ? { phoneNumber: b.phone_number } : {}) }));
      const reason = status === "APPROVED" ? null : t.status !== "REJECTED" && status === "REJECTED" ? `[${t.status}] ${t.rejected_reason && t.rejected_reason !== "NONE" ? t.rejected_reason : ""}`.trim() : (t.rejected_reason && t.rejected_reason !== "NONE" ? String(t.rejected_reason) : null);
      const mine = await prisma.messageTemplate.findFirst({
        where: { tenantId, channel: "WHATSAPP" as any, language: t.language, OR: [{ metaTemplateId: String(t.id) }, { name: t.name, channelAccountId }, { name: t.name, channelAccountId: null }] },
      });
      if (mine) {
        await prisma.messageTemplate.update({ where: { id: mine.id }, data: { status, metaTemplateId: String(t.id), rejectionReason: reason, category: String(t.category ?? mine.category) } });
        updated++;
      } else {
        await prisma.messageTemplate.create({
          data: {
            tenantId, channelAccountId, channel: "WHATSAPP", name: t.name, language: t.language, category: String(t.category ?? "UTILITY"),
            body: bodyText, footer, buttons, status, metaTemplateId: String(t.id), rejectionReason: reason,
            headerType: header?.format ?? null, headerContent: header?.format === "TEXT" ? header.text ?? null : null,
          } as any,
        });
        created++;
      }
    }
    url = json?.paging?.next ?? null;
  }
  return { seen, created, updated, skipped };
}

router.get("/:id", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const template = await prisma.messageTemplate.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! as string },
    });
    if (!template) { res.status(404).json({ error: "Template not found" }); return; }
    res.json({ data: template });
  } catch (err) {
    console.error("Get template error:", err);
    res.status(500).json({ error: "Failed to get template" });
  }
});

/**
 * A marketing template carries the removal line in its text (opt-out model,
 * docs/product/ai-studio-skills-automations.md §6): on WhatsApp it is part of
 * the approved text, not a button, so the customer's reply "הסר" opts out.
 * Added once, in the template's language, when it is missing.
 */
export function withMarketingRemovalLine(category: unknown, body: string, language: unknown): string {
  if (String(category ?? "").toUpperCase() !== "MARKETING" || hasRemovalLine(body)) return body;
  const line = String(language ?? "").toLowerCase().startsWith("he") ? REMOVAL_LINE.he : REMOVAL_LINE.en;
  return `${String(body).replace(/\s+$/, "")}\n\n${line}`;
}

router.post("/", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const {
      name,
      body: rawBody,
      category = "general",
      language = "en",
      channel,
      channelAccountId,
      headerType,
      headerContent,
      footer,
      buttons = [],
      variables = [],
      status = "DRAFT",
    } = req.body;

    if (!name || !rawBody) {
      res.status(400).json({ error: "name and body are required" });
      return;
    }
    const body = withMarketingRemovalLine(category, String(rawBody), language);

    let resolvedChannel: string | null = channel ?? null;
    if (channelAccountId) {
      const account = await prisma.channelAccount.findFirst({
        where: { id: channelAccountId, tenantId: req.tenantId! as string },
      });
      if (!account) {
        res.status(400).json({ error: "Invalid channelAccountId" });
        return;
      }
      resolvedChannel = account.channel;
    }

    const template = await prisma.messageTemplate.create({
      data: {
        tenantId: req.tenantId! as string,
        name,
        body,
        category,
        language,
        channel: (resolvedChannel as any) ?? null,
        channelAccountId: channelAccountId ?? null,
        headerType: headerType ?? null,
        headerContent: headerContent ?? null,
        footer: footer ?? null,
        buttons,
        variables,
        status,
      },
    });

    res.status(201).json({ data: template });
  } catch (err) {
    console.error("Create template error:", err);
    res.status(500).json({ error: "Failed to create template" });
  }
});

router.patch("/:id", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const existing = await prisma.messageTemplate.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! as string },
    });
    if (!existing) { res.status(404).json({ error: "Template not found" }); return; }

    // Explicit allowlist: this route has no zod schema, so never spread raw
    // req.body into the write (would let an admin set tenantId or other
    // columns). Only the template's own editable fields are copied.
    const ALLOWED_TEMPLATE_FIELDS = [
      "name", "body", "category", "language", "channel", "channelAccountId",
      "headerType", "headerContent", "footer", "buttons", "variables", "status",
    ] as const;
    const src = (req.body ?? {}) as Record<string, unknown>;
    const data: any = {};
    for (const k of ALLOWED_TEMPLATE_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(src, k)) data[k] = src[k];
    }
    // The UI sends "" when the picker is cleared; only null is valid as
    // "unset" for the FK column. Treat both as detach.
    if (data.channelAccountId === "" || data.channelAccountId === undefined) {
      // Leave the field alone if the caller didn't touch it; explicitly clear
      // when they sent "".
      if (Object.prototype.hasOwnProperty.call(req.body, "channelAccountId") && data.channelAccountId === "") {
        data.channelAccountId = null;
      } else {
        delete data.channelAccountId;
      }
    } else if (data.channelAccountId) {
      const account = await prisma.channelAccount.findFirst({
        where: { id: data.channelAccountId, tenantId: req.tenantId! as string },
      });
      if (!account) {
        res.status(400).json({ error: "Invalid channelAccountId" });
        return;
      }
      data.channel = account.channel;
    }

    // The category or the body may change on their own: the result decides.
    if ("body" in data || "category" in data || "language" in data) {
      const nextBody = withMarketingRemovalLine(data.category ?? existing.category, String(data.body ?? existing.body), data.language ?? existing.language);
      if (nextBody !== (data.body ?? existing.body)) data.body = nextBody;
    }

    // A template already at Meta is edited there first (Omer I5, 2026-12-01): its name and language are Meta's key
    // and cannot change; its content goes to POST /{template-id}; a refusal answers 422 with Meta's own words and
    // changes nothing here. An accepted edit goes back to review (PENDING_APPROVAL; the status webhook follows).
    const atMeta = existing.channel === "WHATSAPP" && !!existing.metaTemplateId && ["APPROVED", "REJECTED"].includes(String(existing.status));
    const CONTENT = ["body", "category", "headerType", "headerContent", "footer", "buttons", "variables"] as const;
    const changes = (k: string) => k in data && JSON.stringify(data[k]) !== JSON.stringify((existing as any)[k]);
    // In review at Meta: its content cannot change here without leaving Meta's copy behind.
    if (existing.channel === "WHATSAPP" && existing.metaTemplateId && String(existing.status) === "PENDING_APPROVAL" && CONTENT.some(changes)) {
      res.status(409).json({ error: "template_in_review", message: "Meta is reviewing this template. Edit it once Meta has approved or rejected it." });
      return;
    }
    if (atMeta && CONTENT.some(changes)) {
      if (changes("name") || changes("language")) {
        res.status(422).json({ error: "template_locked_field", message: "A template already at Meta keeps its name and language. Create a new template to change them." });
        return;
      }
      const resolved = await resolveWabaCreds(req.tenantId! as string, existing);
      if ("error" in resolved) { res.status(409).json({ error: "no_whatsapp_channel", message: resolved.error }); return; }
      const next: any = { ...existing, ...data };
      let mediaHeaderHandle: string | null = null;
      if (next.headerType && next.headerType !== "NONE" && next.headerType !== "TEXT") {
        mediaHeaderHandle = await uploadMediaForTemplateExample(String(next.headerContent || "").trim(), resolved.accessToken);
        if (!mediaHeaderHandle) { res.status(400).json({ error: "Failed to upload example media to Meta. Verify the URL is publicly reachable and the file format is supported." }); return; }
      }
      let edit: { ok: boolean; status: number; data: any };
      try {
        edit = await editMetaTemplate(resolved.accessToken, String(existing.metaTemplateId), { components: buildMetaComponents(next, mediaHeaderHandle), ...(changes("category") ? { category: String(next.category).toUpperCase() } : {}) });
      } catch (metaErr: any) {
        console.error("[edit template] Meta edit threw:", metaErr?.message ?? metaErr);
        res.status(502).json({ error: "meta_unreachable", message: "Meta could not be reached. Nothing was changed; try again." });
        return;
      }
      if (!edit.ok) { res.status(422).json(metaRefusal(edit.data)); return; }
      data.status = "PENDING_APPROVAL";
    }

    const template = await prisma.messageTemplate.update({
      where: { id: existing.id },
      data,
    });

    res.json({ data: template });
  } catch (err) {
    console.error("Update template error:", err);
    res.status(500).json({ error: "Failed to update template" });
  }
});

router.delete("/:id", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const existing = await prisma.messageTemplate.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! as string },
    });
    if (!existing) { res.status(404).json({ error: "Template not found" }); return; }

    const broadcastCount = await prisma.broadcast.count({
      where: { tenantId: req.tenantId! as string, templateId: existing.id },
    });
    if (broadcastCount > 0 && req.query.force !== "true") {
      res.status(409).json({ error: "Template is used by one or more broadcasts and cannot be deleted. Add ?force=true to force delete." });
      return;
    }

    // Meta first (Omer I6, 2026-12-01): a refusal there answers 422 with Meta's own words and changes nothing here
    // (the template and its broadcasts stay); Meta's 404 (already gone there) goes on with the delete.
    let metaDeleteResult: any = null;
    if (existing.channel === "WHATSAPP" && existing.status !== "DRAFT") {
      const resolved = await resolveWabaCreds(req.tenantId! as string, existing);
      if (!("error" in resolved)) {
        let del: { ok: boolean; status: number; data: any };
        try {
          del = await deleteMetaTemplate(resolved.wabaId, resolved.accessToken, normalizeMetaName(existing.name), existing.metaTemplateId);
        } catch (metaErr: any) {
          console.error("[delete template] Meta delete threw:", metaErr?.message ?? metaErr);
          res.status(502).json({ error: "meta_unreachable", message: "Meta could not be reached. Nothing was deleted; try again." });
          return;
        }
        metaDeleteResult = { ok: del.ok, status: del.status };
        if (!del.ok && del.status !== 404) {
          res.status(422).json(metaRefusal(del.data));
          return;
        }
      }
    }

    // Unlink broadcasts before deleting
    if (broadcastCount > 0) {
      await prisma.broadcast.updateMany({
        where: { tenantId: req.tenantId! as string, templateId: existing.id },
        data: { templateId: null },
      });
    }

    await prisma.messageTemplate.delete({ where: { id: existing.id } });

    res.json({ data: { deleted: true, id: existing.id, meta: metaDeleteResult } });
  } catch (err) {
    console.error("Delete template error:", err);
    res.status(500).json({ error: "Failed to delete template" });
  }
});

router.post("/:id/duplicate", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const original = await prisma.messageTemplate.findFirst({
      where: { id: req.params.id as string, tenantId: req.tenantId! as string },
    });
    if (!original) { res.status(404).json({ error: "Template not found" }); return; }

    const copy = await prisma.messageTemplate.create({
      data: {
        tenantId: req.tenantId! as string,
        name: `${original.name} (Copy)`,
        body: withMarketingRemovalLine(original.category, original.body, original.language),
        category: original.category,
        language: original.language,
        channel: original.channel ?? null,
        headerType: original.headerType ?? null,
        headerContent: original.headerContent ?? null,
        footer: original.footer ?? null,
        buttons: original.buttons as any,
        variables: original.variables as any,
        status: "DRAFT",
      },
    });

    res.status(201).json({ data: copy });
  } catch (err) {
    console.error("Duplicate template error:", err);
    res.status(500).json({ error: "Failed to duplicate template" });
  }
});

// ─── Submit Template to Meta ────────────────────────────────
/**
 * Submit one template to Meta (POST /{waba}/message_templates). The route
 * below and the required-templates step share it. A real Meta write: on dev it
 * runs only on Omer's specific OK for that test.
 */
export async function submitTemplateToMeta(tenantId: string, templateId: string): Promise<{ status: number; body: any }> {
    const template = await prisma.messageTemplate.findFirst({
      where: { id: templateId, tenantId },
    });
    if (!template) return { status: 404, body: { error: "Template not found" } };

    if (template.status !== "DRAFT" && template.status !== "REJECTED") {
      return { status: 400, body: { error: "Only DRAFT or REJECTED templates can be submitted to Meta" } };
    }

    if (template.channel !== "WHATSAPP") {
      return { status: 400, body: { error: "Only WhatsApp templates can be submitted to Meta" } };
    }

    // An older marketing template saved before the rule: not submitted
    // without its removal line (an approved text cannot gain it later).
    if (String(template.category ?? "").toUpperCase() === "MARKETING" && !hasRemovalLine(template.body)) {
      return { status: 422, body: { error: "A marketing template must end with the removal line (להסרה השיבו הסר / Reply STOP to unsubscribe)", code: "MISSING_REMOVAL_LINE" } };
    }

    const resolved = await resolveWabaCreds(tenantId, template);
    if ("error" in resolved) return { status: 400, body: { error: resolved.error } };
    const { accessToken, wabaId } = resolved;

    const metaName = normalizeMetaName(template.name);
    if (!metaName) {
      return { status: 400, body: { error: "Template name must contain at least one letter or digit" } };
    }

    // For REJECTED resubmit: delete the existing rejected template on Meta so we can re-create with the same name
    if (template.status === "REJECTED") {
      const del = await deleteMetaTemplate(wabaId, accessToken, metaName, template.metaTemplateId);
      if (!del.ok && del.status !== 404) {
        console.warn("[submit-to-meta] prior delete non-ok:", del.status, del.data);
      }
    }

    // Media-header templates need an example handle. Upload the example
    // file (stored on headerContent for IMAGE/VIDEO/DOCUMENT) to Meta's
    // Resumable Upload API before assembling the components.
    let mediaHeaderHandle: string | null = null;
    if (
      template.headerType &&
      template.headerType !== "NONE" &&
      template.headerType !== "TEXT"
    ) {
      const exampleUrl = (template.headerContent || "").trim();
      if (!exampleUrl) {
        return { status: 400, body: {
          error: `An example media URL is required for ${template.headerType} header templates`,
        } };
      }
      mediaHeaderHandle = await uploadMediaForTemplateExample(exampleUrl, accessToken);
      if (!mediaHeaderHandle) {
        return { status: 400, body: {
          error:
            "Failed to upload example media to Meta. Verify the URL is publicly reachable and the file format is supported.",
        } };
      }
    }

    const metaPayload = {
      name: metaName,
      category: (template.category || "UTILITY").toUpperCase(),
      language: template.language || "en",
      components: buildMetaComponents(template, mediaHeaderHandle),
    };

    const metaRes = await fetch(`${FB_API_URL}/${wabaId}/message_templates`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(metaPayload),
    });

    const metaData: any = await metaRes.json();

    if (!metaRes.ok) {
      console.error("Meta template submission error:", metaData);
      return { status: 400, body: {
        error: metaData.error?.message || "Failed to submit template to Meta",
        metaError: metaData.error,
      } };
    }

    const updated = await prisma.messageTemplate.update({
      where: { id: template.id },
      data: {
        status: "PENDING_APPROVAL",
        name: metaName,
        rejectionReason: null,
        metaTemplateId: metaData?.id ? String(metaData.id) : template.metaTemplateId,
      },
    });

    return { status: 200, body: { data: updated, meta: metaData } };
}

router.post("/:id/submit-to-meta", authenticate, resolveTenant, requireActiveTenant(), requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const out = await submitTemplateToMeta(req.tenantId! as string, req.params.id as string);
    res.status(out.status).json(out.body);
  } catch (err) {
    console.error("Submit template to Meta error:", err);
    res.status(500).json({ error: "Failed to submit template to Meta" });
  }
});

export default router;
