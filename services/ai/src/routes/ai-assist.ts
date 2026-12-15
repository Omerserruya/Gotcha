import { Router, Request, Response } from "express";
import * as crypto from "crypto";
import {
  requireInternalKey,
  prisma,
  authenticate,
  resolveTenant,
  requireActiveTenant,
  requireRole,
  resolveConversationLocale,
  resolveEffectiveLocale,
  requireEntitlement,
  getRedis,
  requireVisibleConversation,
  requireSystemAdmin,
} from "@chatcenter/shared";
import * as aiService from "../services/ai-assist.service";
import { runDeduped } from "../services/copilot-dedup.service";
import * as copilotChat from "../services/copilot-chat.service";
import { ownerLanguage } from "../services/business-language";
import { questionLanguage } from "../lib/reader-locale";
import {
  generateAndStore,
  readStoredSuggestions,
  latestInboundId,
  isGenerating,
  isCopilotConversation,
  type ModeFields,
} from "../services/copilot-suggestions.service";
import { getCustomerMemory } from "../services/customer-memory.service";
import { getAiActivity } from "../services/ai-activity.service";
import { generateResponse, getDefaultModel } from "../services/ai.service";
import { generateAllAgentConfigs, generateAgentConfig } from "../services/agent-config-generator";
import { getConversationIntelligence, getConversationReplay } from "../services/conversation-intelligence.service";
import { analyzeConversationOnClose } from "../services/conversation-analysis.service";
import { getToolsForTenant, executeTool, getToolExecutions } from "../services/tool-execution.service";
import { executeAdapterTool, loadConnection } from "../services/connectors/integration-framework";
import { wooStoreDetails } from "../services/connectors/woocommerce.adapter";
import { getCrmAdapter } from "../services/connectors/crm-adapter-resolver";
import { scoreAgent, getAgentScore } from "../services/agent-performance.service";
import { generateFollowup } from "../services/followup-generator.service";
import { buildCustomerState } from "../services/customer-state.service";
import { getPolicy, setPolicy, validatePolicyPatch, PolicyValidationError } from "../services/policy.service";
import voiceRouter from "./ai-assist-voice";
import multer from "multer";
import { parseFile, resolveMimeType } from "../services/file-parser.service";
import { buildAgentPrompt } from "../services/prompt-builder.service";
import { computeBehaviorState } from "../services/behavior-engine.service";
import { discoverBusiness, withoutWideDashes } from "../services/business-discovery.service";
import { extractOnboarding, withoutControlChars, type ExtractKind } from "../services/onboarding-extract.service";
import { prefillWidget, previewWidget, previewResponse } from "../services/widget-prefill.service";
import { goLiveEmployee, GoLiveRefused, resyncEmployeePolicies } from "../services/onboarding-employee.service";
import { testOnboardingEmployee, EmployeeTestRefused } from "../services/onboarding-employee-test.service";
import { previewAnswer, previewQuestions, PREVIEW_STATUSES, QUESTION_MAX, type PreviewLocale } from "../services/onboarding-preview.service";
import { tuneEmployeeChat } from "../services/employee-tuning.service";

const router = Router();

// ─── Business Discovery (Onboarding Intelligence Engine) ───
// The deep 5-domain website scan that produces the Business Intelligence
// Report + first recommendation (Bible Part II). The auth onboarding route
// fetches the pages + detects signals (no LLM) and calls this with the admin
// JWT forwarded - this is the one place onboarding is allowed to make an LLM
// call. Best-effort: returns { ok:false } on a scan miss so the caller can
// fall back to the shallow understanding and never block onboarding.
router.post("/discover-business", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { domain, locale, pages, signals, businessType } = req.body as {
      domain?: string;
      locale?: string;
      pages?: Array<{ url: string; text: string }>;
      signals?: import("../services/business-discovery.service").DiscoverySignals;
      businessType?: string;
    };
    if (!domain || !Array.isArray(pages) || pages.length === 0) {
      res.status(400).json({ error: "domain and pages are required" });
      return;
    }
    const report = await discoverBusiness({
      tenantId: req.tenantId!,
      domain,
      locale,
      pages: pages.filter((p) => p && typeof p.text === "string").slice(0, 20),
      signals: signals || {},
      businessType,
    });
    if (!report) {
      res.json({ data: { ok: false } });
      return;
    }
    res.json({ data: { ok: true, report } });
  } catch (err) {
    console.error("Discover business error:", err);
    res.status(500).json({ error: "Failed to run business discovery" });
  }
});

// Onboarding v2: structured facts for one kind (policies terms, FAQ pairs,
// profile and contact, brand) from the pages the scan read. Called by the auth
// scan job with the internal key; returns { ok: false } when the model gave
// nothing usable, never invented content. See onboarding-extract.service.
// "guides" (2026-12-15): the size, care and buying guides the scan used to store whole, now read for their facts.
const EXTRACT_KINDS = new Set<ExtractKind>(["policies", "faq", "profile", "brand", "guides"]);
router.post("/onboarding-extract", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { kind, locale, pages } = req.body as { kind?: ExtractKind; locale?: string; pages?: Array<{ url: string; title?: string; text: string }> };
    if (!kind || !EXTRACT_KINDS.has(kind) || !Array.isArray(pages) || pages.length === 0) {
      res.status(400).json({ error: "kind and pages are required", code: "BAD_REQUEST" });
      return;
    }
    const result = await extractOnboarding({ tenantId: req.tenantId!, kind, locale, pages });
    res.json({ data: result ? { ok: true, result } : { ok: false } });
  } catch (err: any) {
    console.error("Onboarding extract error:", err?.message ?? err);
    res.status(500).json({ error: "Extraction failed", code: "EXTRACT_FAILED" });
  }
});

// The console's widget preview (Omer, 2026-11-11): any site, platform admin
// only, NOTHING written. Auth reads the page and its brand candidates (the
// same extractor as the scan); this runs the same vetting and vision call as
// the fill (platform-paid) and answers the widget it would produce.
router.post("/widget-prefill/preview", authenticate, requireSystemAdmin(), async (req: Request, res: Response) => {
  try {
    const authUrl = (process.env.AUTH_SERVICE_URL || "http://auth:4001").replace(/\/$/, "");
    const r = await fetch(`${authUrl}/api/system/widget-brand-candidates`, {
      method: "POST",
      headers: { Authorization: String(req.headers.authorization || ""), "Content-Type": "application/json" },
      body: JSON.stringify({ url: (req.body as any)?.url }),
      signal: AbortSignal.timeout(45_000),
    });
    const body: any = await r.json().catch(() => null);
    if (!r.ok || !body?.data) {
      const code = body?.code ?? "SITE_UNREACHABLE";
      res.status(r.status === 400 || r.status === 403 || r.status === 401 ? r.status : 422).json({ error: body?.error ?? "The site could not be read", code });
      return;
    }
    const read = body.data;
    const preview = await previewWidget({
      tenantId: (req as any).user?.tenantId ?? "platform",
      authorization: "",
      domain: read.url,
      language: read.candidates?.language === "he" || read.candidates?.language === "en" ? read.candidates.language : null,
      logos: Array.isArray(read.candidates?.logos) ? read.candidates.logos : [],
      heroes: Array.isArray(read.candidates?.heroes) ? read.candidates.heroes : [],
      colors: Array.isArray(read.candidates?.colors) ? read.candidates.colors : [],
      context: read.context ?? {},
    });
    res.json({ data: previewResponse(read, preview) });
  } catch (err: any) {
    console.error("Widget prefill preview error:", err?.message ?? err);
    res.status(422).json({ error: "The preview could not be made", code: "PREVIEW_FAILED" });
  }
});

// Onboarding: the website widget designed from the merchant's own site
// (2026-11-11). Auth's scan sends the deterministic brand candidates and what
// it learned; this fills ONLY the fields still at their defaults and copies the
// chosen images into our media store. Never refused for a weak read: the
// answer says what was filled ("done"), that nothing was ("none"), or that a
// step failed ("failed"), and the widget keeps its defaults in both of those.
router.post("/widget-prefill", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as any;
    const urls = (v: unknown) => (Array.isArray(v) ? v : []).filter((c: any) => c && typeof c.url === "string" && c.url.length <= 2048).slice(0, 6);
    const domain = typeof b.domain === "string" ? b.domain.slice(0, 300) : "";
    if (!domain) { res.status(400).json({ error: "domain is required", code: "BAD_REQUEST" }); return; }
    const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.slice(0, max) : null);
    const result = await prefillWidget({
      tenantId: req.tenantId!,
      authorization: String(req.headers.authorization || ""),
      domain,
      language: b.language === "he" || b.language === "en" ? b.language : null,
      logos: urls(b.logos),
      heroes: urls(b.heroes),
      colors: (Array.isArray(b.colors) ? b.colors : []).filter((c: any) => c && typeof c.hex === "string").slice(0, 6),
      context: {
        businessName: str(b.context?.businessName, 120),
        summary: str(b.context?.summary, 800),
        products: str(b.context?.products, 500),
        voice: str(b.context?.voice, 400),
        tone: str(b.context?.tone, 300),
        greetingExample: str(b.context?.greetingExample, 300),
      },
    });
    res.json({ data: result });
  } catch (err: any) {
    console.error("Widget prefill error:", err?.message ?? err);
    res.json({ data: { status: "failed", filled: {}, reason: "error" } });
  }
});

// The website scan's store details (2026-12-15): the CONNECTED WooCommerce store's own address and currency, read
// with its keys here (the connection lives in this service). Called by auth's scan with the internal key.
// { data: null } when there is no connected store or it cannot answer; never an error for that.
router.get("/store-details", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const conn = await loadConnection({ tenantId: req.tenantId!, slug: "woocommerce" });
    if (!conn || conn.status !== "CONNECTED") { res.json({ data: null }); return; }
    const details = await wooStoreDetails(conn.credentials, conn.config ?? {});
    res.json({ data: details ? { platform: "woocommerce", ...details } : null });
  } catch (err: any) {
    console.error("Store details error:", err?.message ?? err);
    res.json({ data: null });
  }
});

// Onboarding v2: the text of ONE file the owner gives when their site blocks
// automatic reading (PDF, DOCX, TXT, MD; 5MB). Text only: auth runs the same
// extraction the scan runs and writes the knowledge. Called by auth's
// POST /api/onboarding/learned/upload with the internal key.
export const ONBOARDING_FILE_MAX = 5 * 1024 * 1024;
const ONBOARDING_FILE_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/x-markdown",
]);
const onboardingFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: ONBOARDING_FILE_MAX, files: 1 } }).single("file");
router.post("/onboarding-file-text", authenticate, resolveTenant, requireRole("ADMIN"), (req: Request, res: Response) => {
  onboardingFile(req, res, async (err: any) => {
    if (err) {
      const tooLarge = err?.code === "LIMIT_FILE_SIZE";
      res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? "File too large" : "Bad upload", code: tooLarge ? "FILE_TOO_LARGE" : "BAD_UPLOAD" });
      return;
    }
    const file = (req as any).file as { buffer: Buffer; mimetype: string; originalname: string } | undefined;
    if (!file) {
      res.status(400).json({ error: "A file is required", code: "FILE_REQUIRED" });
      return;
    }
    const mime = resolveMimeType(file.mimetype, file.originalname);
    if (!ONBOARDING_FILE_TYPES.has(mime)) {
      res.status(415).json({ error: "PDF, DOCX, TXT or MD only", code: "UNSUPPORTED_TYPE" });
      return;
    }
    let text: string;
    try {
      text = withoutControlChars(await parseFile(file.buffer, mime));
    } catch {
      res.status(422).json({ error: "The file could not be read", code: "UNREADABLE_FILE" });
      return;
    }
    if (!text.trim()) {
      res.status(422).json({ error: "No text in this file", code: "NOTHING_FOUND" });
      return;
    }
    res.json({ data: { filename: file.originalname.slice(0, 200), text } });
  });
});

// Onboarding v2 go-live: hire (or update) the first employee from what the scan
// learned, give it every knowledge base and the platform's READ order tools,
// route the channels to it and set it live. Idempotent. Called by auth's
// POST /api/onboarding/go-live with the internal key; sends nothing.
router.post("/onboarding-employee", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { employeeName, actor } = (req.body ?? {}) as { employeeName?: string; actor?: string };
    const result = await goLiveEmployee({
      tenantId: req.tenantId!,
      actor: typeof actor === "string" ? actor : null,
      employeeName: typeof employeeName === "string" ? employeeName : null,
    });
    res.json({ data: result });
  } catch (err: any) {
    if (err instanceof GoLiveRefused) {
      res.status(409).json({ error: "Cannot go live yet", code: err.code });
      return;
    }
    console.error("Onboarding go-live error:", err?.message ?? err);
    res.status(500).json({ error: "Go-live failed", code: "GO_LIVE_FAILED" });
  }
});

// Onboarding v2: after a policy edit, paste or upload, rewrite the go-live
// employee's "Store policy" lines from the current policies (never over a
// studio edit). Called by auth's /learned routes with the internal key.
router.post("/onboarding-employee-policies", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const actor = (req.body ?? {}).actor;
    const sync = await resyncEmployeePolicies({ tenantId: req.tenantId!, actor: typeof actor === "string" ? actor : null });
    res.json({ data: { sync } });
  } catch (err: any) {
    console.error("Onboarding employee policy sync error:", err?.message ?? err);
    res.status(500).json({ error: "Policy sync failed", code: "POLICY_SYNC_FAILED" });
  }
});

// Onboarding Movement 8 - chat with the recommended employee before deploy.
// ── Onboarding 00h preview (see onboarding-preview.service) ───────────────
//
// ADMIN only, in a workspace still being set up or ACTIVE. 20 a minute per
// tenant across both routes' answers, and a question length cap: a preview,
// not a free chat. Nothing becomes business state.

const PREVIEW_PER_MINUTE = 20;

async function previewTenantOk(req: Request, res: Response): Promise<boolean> {
  const t = await prisma.tenant.findUnique({ where: { id: req.tenantId! }, select: { status: true } });
  if (!t || !PREVIEW_STATUSES.has(String(t.status))) {
    res.status(403).json({ error: "Not available for this workspace", code: "TENANT_STATUS" });
    return false;
  }
  return true;
}

/** Seconds to wait, or null when allowed. Fixed one-minute window per tenant. */
export async function previewRateLimit(tenantId: string, now = Date.now()): Promise<number | null> {
  const windowStart = Math.floor(now / 60_000);
  const key = `onboarding-preview:${tenantId}:${windowStart}`;
  const redis = getRedis();
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, 65);
  if (n > PREVIEW_PER_MINUTE) return Math.max(1, 60 - Math.floor((now / 1000) % 60));
  return null;
}

const previewLocale = (v: unknown): PreviewLocale => (String(v ?? "").toLowerCase().startsWith("he") ? "he" : "en");

router.get("/onboarding-preview-questions", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    if (!(await previewTenantOk(req, res))) return;
    res.json({ data: await previewQuestions(req.tenantId!, previewLocale(req.query.locale)) });
  } catch (err) {
    console.error("[onboarding-preview] questions failed:", err);
    res.status(500).json({ error: "Failed to load preview questions" });
  }
});

router.post("/onboarding-preview-answer", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!question) { res.status(422).json({ error: "Write a question", code: "QUESTION_REQUIRED" }); return; }
    if (question.length > QUESTION_MAX) { res.status(422).json({ error: "The question is too long", code: "QUESTION_TOO_LONG", max: QUESTION_MAX }); return; }
    if (!(await previewTenantOk(req, res))) return;
    const wait = await previewRateLimit(req.tenantId!);
    if (wait !== null) {
      res.setHeader("Retry-After", String(wait));
      res.status(429).json({ error: "Too many questions. Try again in a moment.", code: "PREVIEW_RATE_LIMITED", retryAfterSeconds: wait });
      return;
    }
    const locale = previewLocale(req.body?.locale ?? (/[\u0590-\u05FF]/.test(question) ? "he" : "en"));
    const data = await previewAnswer({ tenantId: req.tenantId!, userId: (req as any).user?.userId ?? null, question, locale });
    res.json({ data });
  } catch (err: any) {
    if (err?.name === "AiUnitsExhaustedError") {
      res.status(402).json({ error: "AI is not available for this workspace right now", code: err.reason });
      return;
    }
    console.error("[onboarding-preview] answer failed:", err);
    res.status(500).json({ error: "Failed to answer" });
  }
});

// Onboarding v2 step 4: ask the go-live employee one question through the REAL
// runtime, sandboxed - read-only order tools, store reads as the asking admin,
// nothing sent, nothing kept but the sandbox's 2 messages. The answer goes
// back to the caller only. Same tenant gate and rate limit as the preview.
router.post("/onboarding-employee-test", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const question = typeof req.body?.question === "string" ? req.body.question.trim() : "";
    if (!question) { res.status(422).json({ error: "Write a question", code: "QUESTION_REQUIRED" }); return; }
    if (question.length > QUESTION_MAX) { res.status(422).json({ error: "The question is too long", code: "QUESTION_TOO_LONG", max: QUESTION_MAX }); return; }
    const userId = (req as any).user?.userId as string | undefined;
    // A person asks; the internal service identity has no one to act for.
    if (!userId || (req as any).user?.isInternal) { res.status(403).json({ error: "Only a signed-in admin can test", code: "ADMIN_ONLY" }); return; }
    if (!(await previewTenantOk(req, res))) return;
    const wait = await previewRateLimit(req.tenantId!);
    if (wait !== null) {
      res.setHeader("Retry-After", String(wait));
      res.status(429).json({ error: "Too many questions. Try again in a moment.", code: "PREVIEW_RATE_LIMITED", retryAfterSeconds: wait });
      return;
    }
    const data = await testOnboardingEmployee({ tenantId: req.tenantId!, userId, question });
    res.json({ data });
  } catch (err: any) {
    if (err instanceof EmployeeTestRefused) {
      const error = err.code === "AI_PAUSED" ? "AI answers are paused for this workspace"
        : err.code === "NO_ANSWER" ? "The employee did not answer"
        : "The employee is not live yet";
      res.status(409).json({ error, code: err.code, ...(err.reason ? { reason: err.reason } : {}) });
      return;
    }
    console.error("[onboarding-employee-test] failed:", err?.message ?? err);
    res.status(500).json({ error: "The test could not run", code: "EMPLOYEE_TEST_FAILED" });
  }
});

router.post("/onboarding-employee-chat", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const { name, role, locale, context, persona, messages } = req.body as {
      name?: string; role?: string; locale?: string;
      context?: { business?: string; industry?: string; summary?: string; brandVoice?: string; goal?: string };
      persona?: import("../services/employee-tuning.service").EmployeePersona;
      messages?: Array<{ role: "user" | "assistant"; content: string }>;
    };
    if (!Array.isArray(messages) || messages.length === 0) {
      res.status(400).json({ error: "messages are required" });
      return;
    }
    const result = await tuneEmployeeChat({
      tenantId: req.tenantId!,
      name: (name || "").slice(0, 120) || "Your AI Employee",
      role: role || "customer_support",
      locale,
      context,
      persona: persona || {},
      messages: messages.filter((m) => m && typeof m.content === "string").slice(-10),
    });
    // The reply and the tuned persona are shown in onboarding and stored on
    // the discovery row: no wide dash in either (same rule as the scan).
    res.json({ data: { ok: true, ...withoutWideDashes(result) } });
  } catch (err) {
    console.error("Employee tuning chat error:", err);
    res.status(500).json({ error: "Failed to chat with the employee" });
  }
});

// ─── Config Generation Endpoints (called during onboarding - tenant may not be active yet) ───

router.post("/generate-configs", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    await generateAllAgentConfigs(req.tenantId!);
    const agents = await prisma.aIAgent.findMany({
      where: { tenantId: req.tenantId! },
    });
    res.json({
      data: {
        agentsConfigured: agents.length,
        agents: agents.map(a => ({
          id: a.id,
          name: a.name,
          role: a.role,
          status: a.status,
          // descriptionPreview removed - description column dropped per spec.
          hasIdentity: !!a.identity,
          hasGoals: !!a.goals,
          hasTone: !!a.toneConfig,
          hasBehavioral: !!a.behavioral,
        })),
      },
    });
  } catch (err) {
    console.error("Generate all configs error:", err);
    res.status(500).json({ error: "Failed to generate configurations" });
  }
});

router.post("/generate-config/:departmentId", authenticate, resolveTenant, requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const departmentId = req.params.departmentId as string;
    const dept = await prisma.department.findFirst({
      where: { id: departmentId, tenantId: req.tenantId! },
    });
    if (!dept) {
      res.status(404).json({ error: "Department not found" });
      return;
    }
    await generateAgentConfig(req.tenantId!, departmentId);
    res.json({ data: { departmentId, status: "generated" } });
  } catch (err) {
    console.error("Generate config error:", err);
    res.status(500).json({ error: "Failed to generate configuration" });
  }
});

// ─── Intent Classification (internal, called by incoming-worker) ───

router.post("/intent", requireInternalKey, async (req: Request, res: Response) => {
  try {
    const { message, intent, intents, tenantId } = req.body;
    // Accept both shapes:
    //   Batch (preferred): { message, intents: ["sales","support",...] }
    //     → returns { data: { matches: string[] } } AND { match, intent }
    //       (single-intent back-compat when exactly one intent was checked)
    //   Single (legacy):   { message, intent: "sales" }
    //     → returns { data: { match: boolean } } plus `matches` array for new callers.
    if (!message || (!intent && (!Array.isArray(intents) || intents.length === 0))) {
      res.status(400).json({ error: "message is required, plus `intent` (string) or `intents` (string[])" });
      return;
    }

    const intentList: string[] = Array.isArray(intents) && intents.length > 0
      ? intents.filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim())
      : [intent].filter((x: any) => typeof x === "string" && x.trim()).map((x: string) => x.trim());

    let matches: string[] = [];
    try {
      // Ask the LLM once: which of these intents does the message match?
      // Output contract: a JSON array of matching intent strings (may be empty).
      // We use a tight system prompt + low temperature to keep it deterministic.
      const aiResponse = await generateResponse({
        tenantId: tenantId || "system",
        messages: [
          {
            role: "system",
            content:
              `You classify a customer message against a finite list of intents.\n` +
              `Return ONLY a JSON array of the intents from the list that clearly apply.\n` +
              `Example: intents=["sales","support","billing"], message about pricing → ["sales"].\n` +
              `If none apply, return [].\n\n` +
              `Intents: ${JSON.stringify(intentList)}`,
          },
          { role: "user", content: message },
        ],
        temperature: 0,
        maxTokens: 64,
        metadata: { type: "intent_batch", count: intentList.length },
      });

      const raw = (aiResponse.content ?? "").trim();
      // Strip code fences / trailing junk if any.
      const jsonStart = raw.indexOf("[");
      const jsonEnd = raw.lastIndexOf("]");
      if (jsonStart >= 0 && jsonEnd >= jsonStart) {
        const slice = raw.slice(jsonStart, jsonEnd + 1);
        try {
          const parsed = JSON.parse(slice);
          if (Array.isArray(parsed)) {
            matches = parsed
              .filter((v) => typeof v === "string")
              .map((v: string) => v.trim())
              .filter((v) => intentList.includes(v));
          }
        } catch {
          // ignore parse errors - fallthrough to keyword heuristic below
        }
      }
      if (matches.length === 0 && raw && !raw.startsWith("[")) {
        // Some models answer with plain text. Recover a single-intent reply
        // if it looks like one of our intents.
        const lower = raw.toLowerCase();
        matches = intentList.filter((i) => lower.includes(i.toLowerCase()));
      }
      console.log(`[intent] batch message="${String(message).substring(0, 50)}" intents=${JSON.stringify(intentList)} matches=${JSON.stringify(matches)}`);
    } catch (err: any) {
      // AI unavailable - keyword fallback per intent.
      const msgLower = String(message).toLowerCase();
      matches = intentList.filter((i) => msgLower.includes(i.toLowerCase()));
      console.log(`[intent] AI unavailable (${err.message}); keyword fallback matches=${JSON.stringify(matches)}`);
    }

    // Shape the response for both old and new callers:
    //   - Legacy single-intent callers read `data.match` (boolean)
    //   - New batch callers read `data.matches` (string[])
    if (intent && !Array.isArray(intents)) {
      res.json({
        data: {
          match: matches.includes(intent),
          intent,
          matches, // harmless extra field for forward-compat
        },
      });
      return;
    }
    res.json({ data: { matches } });
  } catch (err) {
    console.error("Intent classification error:", err);
    res.status(500).json({ error: "Failed to classify intent" });
  }
});

// ─── Voice stream handler (internal auth, no tenant session required) ───

router.use("/voice", voiceRouter);

// ─── Main AI Routes (require active tenant) ─────────────────

router.use(authenticate, resolveTenant, requireActiveTenant());
// Every /:conversationId route below answers only for a conversation this
// viewer may see (the inbox's rule, shared); 404 otherwise.
router.param("conversationId", requireVisibleConversation);

// Tools registry - MUST be before /:conversationId routes
router.get("/tools/registry", requireRole("ADMIN"), async (req: Request, res: Response) => {
  try {
    const tools = await getToolsForTenant(req.tenantId!);
    res.json({ data: tools });
  } catch (err) { console.error("Tools registry error:", err); res.status(500).json({ error: "Failed to get tools" }); }
});

// Static routes BEFORE parameterized routes
router.get("/config", async (req: Request, res: Response) => {
  try {
    const config = await aiService.getTenantCopilotConfig(req.tenantId!);
    res.json({ data: config });
  } catch (err) { console.error("AI config error:", err); res.status(500).json({ error: "Failed to get config" }); }
});

// ─── Compose: AI-assisted message drafting ──────────────────
// Drafts a single outbound message from a natural-language instruction.
// Used by: template editor, scheduled-message composer, inbox input,
// and the Command Center. Returns plain text (no JSON).
router.post("/compose", async (req: Request, res: Response) => {
  try {
    const {
      instruction,
      surface = "inbox",
      conversationId,
      channel,
      locale,
      currentDraft,
      asTemplate = false,
    } = req.body || {};

    if (!instruction || typeof instruction !== "string" || !instruction.trim()) {
      res.status(400).json({ error: "instruction is required" });
      return;
    }

    const sys: string[] = [
      "You are a senior customer-engagement copywriter inside ChatCenter.",
      "Draft the text of a single outbound message from the operator's instruction.",
      "Output ONLY the message body - no JSON, no surrounding quotes, no prefaces like 'Here is…', no sign-off disclaimers.",
      "Keep it natural, clear, and on-brand. Do not invent facts, prices, dates, links, names, or order numbers that were not provided.",
    ];
    if (channel) sys.push(`The message will be sent via ${channel}. Match the medium's conventions (short, no markdown on WhatsApp/SMS).`);
    if (asTemplate) {
      sys.push("This draft is for a message TEMPLATE. Use placeholders like {{1}}, {{2}} for per-recipient variables (names, amounts, dates). Number from {{1}}.");
    } else {
      sys.push("Do NOT use placeholder syntax like {{1}}. Write concrete finished text.");
    }
    const langMap: Record<string, string> = {
      he: "Hebrew", ar: "Arabic", es: "Spanish", fr: "French",
      de: "German", pt: "Portuguese", ru: "Russian", zh: "Chinese", ja: "Japanese",
    };
    if (locale && langMap[locale]) sys.push(`Write the message in ${langMap[locale]}.`);

    const blocks: string[] = [];

    if (surface === "inbox" && conversationId) {
      const conversation = await prisma.conversation.findFirst({
        where: { id: conversationId, tenantId: req.tenantId! },
      });
      if (conversation) {
        const msgs = await prisma.message.findMany({
          where: { conversationId, tenantId: req.tenantId! },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: { direction: true, body: true, senderName: true },
        });
        const transcript = msgs
          .reverse()
          .filter((m: any) => m.body?.trim())
          .map((m: any) => `${m.direction === "INBOUND" ? "Customer" : (m.senderName || "Agent")}: ${m.body}`)
          .join("\n");
        if (transcript) blocks.push(`## Recent conversation\n${transcript}`);
        if (conversation.customerName) blocks.push(`## Customer name\n${conversation.customerName}`);
      }
    }

    if (currentDraft && typeof currentDraft === "string" && currentDraft.trim()) {
      blocks.push(`## Current draft (refine - keep what works, rewrite what's off)\n${currentDraft.trim()}`);
    }

    blocks.push(`## Operator instruction\n${instruction.trim()}`);

    const result = await generateResponse({
      tenantId: req.tenantId!,
      sessionId: conversationId,
      messages: [
        { role: "system", content: sys.join("\n") },
        { role: "user", content: blocks.join("\n\n") },
      ],
      temperature: 0.7,
      maxTokens: 512,
      metadata: { type: "compose", conversationId },
    });

    // Strip accidental surrounding quotes or code fences.
    const text = (result.content || "")
      .trim()
      .replace(/^```[a-z]*\s*|\s*```$/gi, "")
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();

    res.json({ data: { text, surface } });
  } catch (err: any) {
    console.error("AI compose error:", err);
    res.status(500).json({ error: err?.message || "Failed to compose message" });
  }
});

// Chat Copilot is sold separately from the core inbox, so the suggestion
// endpoints are gated rather than merely hidden in the UI.
//
// ★ READING SUGGESTIONS NEVER CALLS THE MODEL. They are generated when a
// customer message arrives in a conversation a person answers (debounced), or
// when an agent presses "Try again" (POST .../refresh below), and stored. This
// GET used to run the model on every open - old app and v2 alike - which was a
// usage_logs row and metered AI units per open for an unchanged transcript.
// See services/copilot-suggestions.service.ts.

/**
 * The read shape. `{data, copilotMode}` is the old app's contract and is
 * unchanged; the rest is additive.
 *   stale       a customer message exists that these suggestions do not
 *               answer yet (a generation is running, or none ever ran)
 *   generating  a generation is scheduled or running now; the screen will
 *               get `copilot.suggestions.updated` when it lands
 */
async function readSuggestionsPayload(tenantId: string, convId: string): Promise<{ status: number; body: any }> {
  const conversation = await prisma.conversation.findFirst({
    where: { id: convId, tenantId },
    select: { id: true, departmentId: true },
  });
  if (!conversation) return { status: 404, body: { error: "Conversation not found" } };

  const [stored, latest] = await Promise.all([
    readStoredSuggestions(tenantId, convId),
    latestInboundId(tenantId, convId),
  ]);
  const generating = isGenerating(tenantId, convId);

  if (!stored) {
    // A DB read, not a model call: the "not configured" stub the panel has
    // always shown when there is no AI Employee.
    const copilotConfig = await aiService.getEffectiveCopilotConfig(tenantId, (conversation as any).departmentId);
    if (!copilotConfig) {
      return {
        status: 200,
        body: { data: [{ id: "no-config", text: "No AI Employee configured.", confidence: 0, type: "info" }], copilotMode: "READY_MESSAGE" },
      };
    }
    return {
      status: 200,
      body: {
        data: [],
        copilotMode: copilotConfig.copilotMode || "READY_MESSAGE",
        basedOnMessageId: null,
        generatedAt: null,
        stale: latest !== null,
        generating,
      },
    };
  }
  return {
    status: 200,
    body: {
      data: stored.suggestions,
      copilotMode: stored.copilotMode,
      basedOnMessageId: stored.basedOnMessageId,
      generatedAt: stored.generatedAt,
      stale: latest !== null && latest !== stored.basedOnMessageId,
      generating,
    },
  };
}

router.get("/:conversationId/suggestions", requireEntitlement("ai.copilot"), async (req: Request, res: Response) => {
  const convId = req.params.conversationId as string;
  const tenantId = req.tenantId!;
  try {
    const out = await readSuggestionsPayload(tenantId, convId);
    console.log(JSON.stringify({
      tag: "copilot.suggestions.read", tenantId, conversationId: convId, status: out.status,
      stale: out.body?.stale ?? null, generating: out.body?.generating ?? null,
    }));
    res.status(out.status).json(out.body);
  } catch (err: any) {
    console.error("AI suggestions read error:", err);
    if (!res.headersSent) res.status(500).json({ error: "Failed to get suggestions" });
  }
});

/** Per-conversation cooldown and per-agent budget for "Try again". */
const REFRESH_COOLDOWN_SECONDS = Number(process.env.COPILOT_REFRESH_COOLDOWN_SECONDS || 15);
const REFRESH_PER_USER_LIMIT = Number(process.env.COPILOT_REFRESH_PER_USER_LIMIT || 20);
const REFRESH_PER_USER_WINDOW_SECONDS = 600;

/**
 * Returns null when allowed, or the seconds to wait. Redis, so the limit holds
 * across restarts and is the same for every tab. Fails OPEN on a Redis error:
 * the alternative blocks an agent's explicit request over an infrastructure
 * hiccup, and the per-request cost is bounded by runDeduped either way.
 */
async function refreshRateLimit(tenantId: string, convId: string, userId: string | undefined): Promise<number | null> {
  try {
    const redis = getRedis();
    const convKey = `copilot:refresh:conv:${tenantId}:${convId}`;
    const ok = await redis.set(convKey, "1", "EX", REFRESH_COOLDOWN_SECONDS, "NX");
    if (ok !== "OK") {
      const ttl = await redis.ttl(convKey);
      return ttl > 0 ? ttl : REFRESH_COOLDOWN_SECONDS;
    }
    if (userId) {
      const userKey = `copilot:refresh:user:${tenantId}:${userId}`;
      const n = await redis.incr(userKey);
      if (n === 1) await redis.expire(userKey, REFRESH_PER_USER_WINDOW_SECONDS);
      if (n > REFRESH_PER_USER_LIMIT) {
        const ttl = await redis.ttl(userKey);
        return ttl > 0 ? ttl : REFRESH_PER_USER_WINDOW_SECONDS;
      }
    }
    return null;
  } catch (err: any) {
    console.warn("[copilot-suggestions] rate limit check failed (allowing):", err?.message ?? err);
    return null;
  }
}

// The agent's explicit "Try again". The only on-demand way to spend tokens on
// suggestions. Answers with the same shape as the GET, after generating.
router.post("/:conversationId/suggestions/refresh", requireEntitlement("ai.copilot"), async (req: Request, res: Response) => {
  const requestInstanceId =
    (req.header("x-request-instance-id") || crypto.randomBytes(12).toString("hex")).slice(0, 64);
  const convId = req.params.conversationId as string;
  const tenantId = req.tenantId!;
  const startedAt = Date.now();
  try {
    const exists = await prisma.conversation.findFirst({
      where: { id: convId, tenantId },
      select: { id: true, status: true, channel: true, assignedAgentId: true, isHandedOver: true, handledBy: true, chatbotNodeId: true, assignedAiAgentId: true },
    });
    if (!exists) { res.status(404).json({ error: "Conversation not found" }); return; }

    // The same rule as the inbound trigger: a conversation the AI employee, a
    // flow or the sandbox answers gets no suggestions, asked for or not. The
    // read shape is unchanged; `skipped` says why nothing was generated.
    if (!isCopilotConversation(exists as unknown as ModeFields)) {
      const out = await readSuggestionsPayload(tenantId, convId);
      console.log(JSON.stringify({ tag: "copilot.suggestions.refresh", tenantId, conversationId: convId, requestInstanceId, skipped: "ai_or_closed" }));
      res.status(out.status).json(out.status === 200 ? { ...out.body, skipped: "ai_or_closed" } : out.body);
      return;
    }

    const wait = await refreshRateLimit(tenantId, convId, req.user?.userId);
    if (wait !== null) {
      res.setHeader("Retry-After", String(wait));
      res.status(429).json({ error: "Suggestions were just refreshed. Try again in a moment.", code: "REFRESH_RATE_LIMITED", retryAfterSeconds: wait });
      return;
    }

    const localeOverride = (req.body?.locale as string) || (req.query.locale as string) || undefined;
    const outcome = await runDeduped({
      key: `${tenantId}:${convId}`,
      requestInstanceId,
      fn: async () => {
        await generateAndStore(tenantId, convId, "refresh", { localeOverride, fallbackUserId: req.user?.userId });
        return readSuggestionsPayload(tenantId, convId);
      },
    });
    console.log(JSON.stringify({
      tag: "copilot.suggestions.refresh", tenantId, conversationId: convId, requestInstanceId,
      dedupReason: outcome.reason, totalMs: Date.now() - startedAt, status: outcome.result.status,
    }));
    if ((req as any).aborted || res.headersSent) return;
    res.status(outcome.result.status).json(outcome.result.body);
  } catch (err: any) {
    console.error("AI suggestions refresh error:", err);
    if (!res.headersSent) res.status(500).json({ error: "Failed to refresh suggestions" });
  }
});

/**
 * GET /:conversationId/ai-activity?limit=20 - the AI's recent steps in this
 * conversation (tool, labelKey, status, timings), newest first, without the
 * tool's arguments or result. Live updates: `ai.activity.updated` on conv:{id}.
 */
router.get("/:conversationId/ai-activity", async (req: Request, res: Response) => {
  try {
    const tenantId = req.tenantId!;
    const convId = req.params.conversationId as string;
    const exists = await prisma.conversation.findFirst({ where: { id: convId, tenantId }, select: { id: true } });
    if (!exists) { res.status(404).json({ error: "Conversation not found" }); return; }
    const limit = Number(req.query.limit) || 20;
    res.json({ data: await getAiActivity(tenantId, convId, limit) });
  } catch (err: any) {
    console.error("ai-activity read error:", err?.message ?? err);
    res.status(500).json({ error: "Failed to read AI activity" });
  }
});

/**
 * GET /:conversationId/customer-memory - what GOTCHA remembers about this
 * customer, exactly as the AI is given it (services/customer-memory.service.ts:
 * the prompt renders from the same loaders). A read; never calls a model.
 */
router.get("/:conversationId/customer-memory", async (req: Request, res: Response) => {
  try {
    const memory = await getCustomerMemory(req.tenantId!, req.params.conversationId as string);
    if (!memory) { res.status(404).json({ error: "Conversation not found" }); return; }
    res.json({ data: memory });
  } catch (err: any) {
    console.error("customer-memory read error:", err?.message ?? err);
    res.status(500).json({ error: "Failed to read customer memory" });
  }
});

// Gated on communication.crm_summaries - the SAME key as the background
// pipeline, and deliberately NOT ai.copilot. Foundation denies Copilot and
// grants summaries; gating this route on ai.copilot would break exactly the
// plan combination the product sells.
router.get("/:conversationId/summary", requireEntitlement("communication.crm_summaries"), async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const conversation = await prisma.conversation.findFirst({ where: { id: convId, tenantId: req.tenantId! } });
    if (!conversation) { res.status(404).json({ error: "Conversation not found" }); return; }

    const messages = await prisma.message.findMany({
      where: { conversationId: convId, tenantId: req.tenantId! },
      orderBy: { createdAt: "asc" },
      select: { direction: true, body: true, senderName: true, createdAt: true },
    });

    const copilotConfig = await aiService.getEffectiveCopilotConfig(req.tenantId!, (conversation as any).departmentId);

    if (!copilotConfig) {
      res.json({ data: { summary: "AI summarization not configured." }, copilotMode: "READY_MESSAGE" });
      return;
    }

    // The AI summary is agent-facing - should track the SYSTEM language,
    // not the customer's. Per-agent override wins; otherwise tenant
    // default; otherwise "en". Explicit query-string override still
    // honored for ad-hoc preview.
    const localeOverride = (req.query.locale as string) || undefined;
    const locale = localeOverride ?? (await resolveEffectiveLocale({
      tenantId: req.tenantId!,
      userId: req.user?.userId,
    }).catch(() => null))?.effective;
    const context: aiService.ConversationContext = {
      tenantId: req.tenantId!, conversationId: conversation.id,
      customerName: conversation.customerName || undefined,
      messages: messages.map((m: any) => ({
        direction: m.direction, body: m.body, senderName: m.senderName || undefined, createdAt: m.createdAt.toISOString(),
      })),
      copilotConfig,
      locale,
    };
    const summary = await aiService.summarizeConversation(context);
    res.json({ data: { summary }, copilotMode: copilotConfig.copilotMode || "READY_MESSAGE" });
  } catch (err) { console.error("AI summary error:", err); res.status(500).json({ error: "Failed to get summary" }); }
});

// ─── Copilot side chat (CHAT mode) ───────────────────────────
//
// A private conversation between the agent and the Copilot about this
// customer conversation; see services/copilot-chat.service.ts. The thread is
// stored per agent on the server: GET reads it, POST adds one exchange, DELETE
// starts over. The client's `history` is ignored: it was the old panel's, and a
// client-held history let anyone script the Copilot's previous answers.
//
// Paid feature, like the suggestions. Read-only tools; an answer may carry a
// `draft`, which reaches the composer only through "use as reply" in the UI.

/** The transcript the side chat reasons over: the newest messages, oldest first. */
const SIDE_CHAT_TRANSCRIPT = 50;

router.get("/:conversationId/chat", requireEntitlement("ai.copilot"), async (req: Request, res: Response) => {
  try {
    const turns = await copilotChat.readThread(req.tenantId!, req.params.conversationId as string, req.user!.userId);
    res.json({ data: { turns, maxTurns: copilotChat.MAX_TURNS } });
  } catch (err: any) {
    console.error("copilot chat read error:", err?.message ?? err);
    res.status(500).json({ error: "Failed to read the Copilot chat" });
  }
});

router.delete("/:conversationId/chat", requireEntitlement("ai.copilot"), async (req: Request, res: Response) => {
  try {
    await copilotChat.clearThread(req.tenantId!, req.params.conversationId as string, req.user!.userId);
    res.json({ data: { turns: [] } });
  } catch (err: any) {
    console.error("copilot chat clear error:", err?.message ?? err);
    res.status(500).json({ error: "Failed to clear the Copilot chat" });
  }
});

router.post("/:conversationId/chat", requireEntitlement("ai.copilot"), async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const convId = req.params.conversationId as string;
  const userId = req.user!.userId;
  let release: (() => Promise<void>) | null = null;
  try {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message) { res.status(400).json({ error: "message is required", code: "MESSAGE_REQUIRED" }); return; }
    if (message.length > copilotChat.MAX_MESSAGE_CHARS) {
      res.status(400).json({ error: `message is longer than ${copilotChat.MAX_MESSAGE_CHARS} characters`, code: "MESSAGE_TOO_LONG" });
      return;
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id: convId, tenantId },
      include: {
        department: { select: { id: true, name: true } },
        assignedAgent: { select: { name: true } },
      },
    });
    if (!conversation) { res.status(404).json({ error: "Conversation not found" }); return; }

    const copilotConfig = await aiService.getEffectiveCopilotConfig(tenantId, (conversation as any).departmentId);
    if (!copilotConfig) {
      res.status(400).json({ error: "No AI Employee configured. Set up an AI Employee in AI Studio.", code: "NO_AI_EMPLOYEE" });
      return;
    }

    release = await copilotChat.acquireRound(tenantId, convId, userId);
    if (!release) {
      res.status(409).json({ error: "The Copilot is still answering your previous message.", code: "COPILOT_CHAT_BUSY" });
      return;
    }

    const [recent, thread, draftLocale] = await Promise.all([
      prisma.message.findMany({
        where: { conversationId: convId, tenantId },
        orderBy: { createdAt: "desc" },
        take: SIDE_CHAT_TRANSCRIPT,
        select: { direction: true, body: true, senderName: true, createdAt: true },
      }),
      copilotChat.readThread(tenantId, convId, userId),
      // A draft is for the customer, so it is in the CUSTOMER's language.
      resolveConversationLocale({ tenantId, conversationId: convId, fallbackUserId: userId }).catch(() => undefined),
    ]);
    // The Copilot answers the business's person: in the language they wrote in, else their own setting, else the
    // business's (2026-11-26, Omer: "There's no AI employee on this conversation..." in English to a Hebrew owner).
    // Never the page's locale, never English by default. Drafts for the customer keep the customer's (draftLocale).
    const agentLocale = questionLanguage(message) ?? (await ownerLanguage(tenantId, userId, prisma));

    const answer = await aiService.chatWithAgentStructured({
      tenantId,
      conversationId: conversation.id,
      customerName: conversation.customerName || undefined,
      messages: recent.reverse().map((m: any) => ({
        direction: m.direction, body: m.body, senderName: m.senderName || undefined, createdAt: m.createdAt.toISOString(),
      })),
      copilotConfig,
      locale: agentLocale,
      agentMessage: message,
      chatHistory: copilotChat.asModelHistory(thread),
      sidePanel: { draftLocale: draftLocale || undefined },
      customerData: {
        externalId: conversation.customerExternalId,
        name: conversation.customerName || undefined,
        channel: conversation.channel,
        status: conversation.status,
        department: (conversation as any).department?.name || undefined,
        assignedAgent: (conversation as any).assignedAgent?.name || undefined,
        createdAt: conversation.createdAt.toISOString(),
        lastMessageAt: conversation.lastMessageAt?.toISOString() || undefined,
        isHandedOver: conversation.isHandedOver,
      },
    });

    // Names and sizes only: the words stay in the agent's thread.
    prisma.auditLog.create({
      data: {
        tenantId, actorType: "user", actorId: userId, action: "ai.copilot_chat",
        targetType: "conversation", targetId: convId,
        metadata: {
          toolsCalled: answer.toolsCalled, hasDraft: !!answer.draft, failed: !!answer.failed,
          messageChars: message.length, threadTurns: thread.length,
        },
      },
    }).catch((err: any) => console.warn("[copilot-chat] audit failed:", err?.message));

    // A failed round is shown, not stored: it would be history the model then
    // reads as something it said.
    if (answer.failed) {
      res.status(502).json({ error: answer.text, code: "COPILOT_CHAT_FAILED" });
      return;
    }

    const agentTurn = copilotChat.newTurn("agent", message);
    const copilotTurn = copilotChat.newTurn("copilot", answer.text, answer.draft);
    const turns = await copilotChat.appendTurns(tenantId, convId, userId, [agentTurn, copilotTurn]);
    res.json({
      data: {
        // `reply` is the old panel's field.
        reply: answer.text,
        text: answer.text,
        ...(answer.draft ? { draft: answer.draft } : {}),
        turn: copilotTurn,
        turns,
      },
    });
  } catch (err) {
    console.error("AI chat error:", err);
    if (!res.headersSent) res.status(500).json({ error: "Failed to get AI response" });
  } finally {
    if (release) await release().catch(() => undefined);
  }
});

// Get effective copilot config for a department (SYSTEM_ADMIN only)
router.get("/prompt/:departmentId", requireRole("SYSTEM_ADMIN"), async (req: Request, res: Response) => {
  try {
    const config = await aiService.getEffectiveCopilotConfig(
      req.tenantId!,
      req.params.departmentId as string,
    );
    if (!config) {
      res.status(404).json({ error: "No copilot configuration found for this department" });
      return;
    }
    const behaviorState = computeBehaviorState({
      mode: "copilot",
      identity: { hasContact: false, contactLifecycle: null, priorConversationCount: 0 },
      request: { lastMessage: "", messageCount: 0 },
    });
    const systemPrompt = buildAgentPrompt({
      behaviorState,
      agent: config.agent,
    });
    res.json({
      data: {
        systemPrompt,
        model: config.model,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        copilotMode: config.copilotMode,
      },
    });
  } catch (err) {
    console.error("Get assembled prompt error:", err);
    res.status(500).json({ error: "Failed to get copilot config" });
  }
});

// ─── Conversation Intelligence & Replay ─────────────────────

router.get("/:conversationId/intelligence", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const intelligence = await getConversationIntelligence(req.tenantId!, convId);
    res.json({ data: intelligence });
  } catch (err) { console.error("Intelligence error:", err); res.status(500).json({ error: "Failed to get conversation intelligence" }); }
});

router.post("/:conversationId/analyze", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    // A person asked: analysed now (the cap and the up-to-date check do not
    // apply; the real-conversation rule does).
    const outcome = await analyzeConversationOnClose(req.tenantId!, convId, { trigger: "manual", force: true });
    if (outcome === "not_found") { res.status(404).json({ error: "Conversation not found" }); return; }
    const intelligence = await getConversationIntelligence(req.tenantId!, convId);
    res.json({ data: intelligence, outcome });
  } catch (err) { console.error("Analyze error:", err); res.status(500).json({ error: "Failed to analyze conversation" }); }
});

router.get("/:conversationId/replay", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const replay = await getConversationReplay(req.tenantId!, convId);
    res.json({ data: replay });
  } catch (err) { console.error("Replay error:", err); res.status(500).json({ error: "Failed to get conversation replay" }); }
});

// ─── Tool Execution ──────────────────────────────────────────

router.get("/:conversationId/tools", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const executions = await getToolExecutions(req.tenantId!, convId);
    res.json({ data: executions });
  } catch (err) { console.error("Tool executions error:", err); res.status(500).json({ error: "Failed to get tool executions" }); }
});

router.post("/:conversationId/tools/execute", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const { tenantToolId, input } = req.body;
    if (!tenantToolId) { res.status(400).json({ error: "tenantToolId is required" }); return; }
    const execution = await executeTool({
      tenantId: req.tenantId!,
      conversationId: convId,
      tenantToolId,
      input: input || {},
      triggeredBy: (req as any).user?.id || "agent",
    });
    res.json({ data: execution });
  } catch (err: any) {
    console.error("Tool execute error:", err);
    if (err.message === "Tool not found") { res.status(404).json({ error: err.message }); return; }
    res.status(500).json({ error: "Failed to execute tool" });
  }
});

/**
 * Bridge endpoint for adapter-framework providers (HubSpot, Salesforce,
 * Monday, etc.) - they aren't HTTP-catalog tools, so the shared CRM client
 * in `packages/shared/lib/crm.ts` reaches them through this endpoint.
 *
 * Body: { toolFunctionName: "hubspot.search_with_criteria", args: {...} }
 *
 * Returns the adapter result (whatever shape the provider's execute()
 * function returns) on `data.output`, mirroring the catalog-tool execute
 * envelope so callers can treat both paths uniformly.
 */
router.post("/:conversationId/adapter-tools/execute", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const { toolFunctionName, args } = req.body;
    if (typeof toolFunctionName !== "string" || !toolFunctionName.includes(".")) {
      res.status(400).json({ error: "toolFunctionName must be 'provider.tool'" });
      return;
    }
    const result = await executeAdapterTool({
      tenantId: req.tenantId!,
      conversationId: convId === "system" ? undefined : convId,
      toolFunctionName,
      args: args || {},
    });
    if (!result.ok) {
      res.json({ data: { ok: false, error: result.reason } });
      return;
    }
    res.json({ data: { ok: true, output: result.result } });
  } catch (err: any) {
    console.error("Adapter tool execute error:", err);
    res.status(500).json({ error: "Failed to execute adapter tool" });
  }
});

// ─── Uniform CRM identity lookup ─────────────────────────────
// Search the connected system-of-record by email/phone through the
// CRMAdapter.findCustomer interface. Unlike the per-vendor catalog
// `lead_search`/`contact_search` tools (which only Zoho-style providers
// register), this covers EVERY source-of-truth integration connectable at
// onboarding - HubSpot, Salesforce, Zoho, Shopify, Fireberry, Airtable -
// through one code path. Shared's searchLeads/searchContacts fall back here
// for providers that don't expose the catalog search tools.
router.post("/:conversationId/crm/find", async (req: Request, res: Response) => {
  try {
    const { phone, email, external_id } = req.body || {};
    if (!phone && !email && !external_id) {
      res.json({ data: { ok: true, contacts: [] } });
      return;
    }
    const adapter = await getCrmAdapter(req.tenantId!);
    if (adapter.capabilities?.is_stub) {
      res.json({ data: { ok: false, reason: "no_crm_configured", contacts: [] } });
      return;
    }
    const result = await adapter.findCustomer({ phone, email, external_id });
    res.json({
      data: { ok: result.ok, contacts: result.contacts ?? [], reason: result.reason },
    });
  } catch (err: any) {
    console.error("CRM find error:", err);
    res.status(500).json({ error: "Failed to search CRM" });
  }
});

// ─── Agent Scoring ───────────────────────────────────────────

router.get("/:conversationId/score", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const score = await getAgentScore(req.tenantId!, convId);
    if (!score) {
      res.status(404).json({ error: "No agent assigned to this conversation" });
      return;
    }
    res.json({ data: score });
  } catch (err) {
    console.error("Get agent score error:", err);
    res.status(500).json({ error: "Failed to get agent score" });
  }
});

router.post("/:conversationId/score", async (req: Request, res: Response) => {
  try {
    const convId = req.params.conversationId as string;
    const score = await scoreAgent(req.tenantId!, convId);
    if (!score) {
      res.status(404).json({ error: "No agent assigned to this conversation" });
      return;
    }
    res.json({ data: score });
  } catch (err) {
    console.error("Score agent error:", err);
    res.status(500).json({ error: "Failed to score agent" });
  }
});

// F8.4 - business policy admin API (UI-neutral)
router.get(
  "/policy",
  authenticate,
  resolveTenant,
  requireActiveTenant(),
  async (req: Request, res: Response) => {
    const policy = await getPolicy(req.tenantId!);
    res.json({ data: policy });
  },
);
router.put(
  "/policy",
  authenticate,
  resolveTenant,
  requireActiveTenant(),
  requireRole("ADMIN"),
  async (req: Request, res: Response) => {
    try {
      // Validated before it is merged. This used to spread `req.body` straight
      // into the stored JSON, and the lists in that JSON are composed verbatim
      // into the AI's system prompt - so an unbounded, untyped write here was
      // arbitrary text reaching the model on every future turn.
      const patch = validatePolicyPatch(req.body ?? {});
      const policy = await setPolicy(req.tenantId!, patch);
      res.json({ data: policy });
    } catch (err) {
      if (err instanceof PolicyValidationError) {
        res.status(400).json({ error: err.message, field: err.field });
        return;
      }
      console.error("policy update error:", err);
      res.status(500).json({ error: "Failed to update policy" });
    }
  },
);

// F7.2/F7.5 - compact customer state object (decisions, summaries, tags)
router.get(
  "/customer-state/:contactId",
  authenticate,
  resolveTenant,
  requireActiveTenant(),
  async (req: Request, res: Response) => {
    try {
      const state = await buildCustomerState(req.tenantId!, String(req.params.contactId));
      if (!state) return res.status(404).json({ error: "Contact not found" });
      return res.json({ data: state });
    } catch (err) {
      console.error("customer-state error:", err);
      return res.status(500).json({ error: "Failed to build customer state" });
    }
  },
);

// F6.3 - generate a contextual follow-up for a stale conversation
router.post(
  "/:conversationId/followup",
  authenticate,
  resolveTenant,
  requireActiveTenant(),
  async (req: Request, res: Response) => {
    try {
      const result = await generateFollowup(req.tenantId!, String(req.params.conversationId));
      if (!result) return res.json({ data: null, reason: "nothing useful to send" });
      return res.json({ data: result });
    } catch (err: any) {
      console.error("followup generator error:", err);
      return res.status(500).json({ error: "Failed to generate follow-up" });
    }
  },
);

export default router;
