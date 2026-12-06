import { Router, Request, Response } from "express";
import {
  authenticate,
  resolveTenant,
  requireOnboardingOrActiveTenant,
  requirePermissionOrRole,
  requireRole,
  prisma,
  writeAudit,
  AuditAction,
} from "@chatcenter/shared";
import {
  readConnectInput,
  readMonthsBack,
  connectErrorOf,
  probeGlassix,
  runningGlassixImport,
  createGlassixImport,
  resumeGlassixImport,
  glassixView,
} from "../services/glassix/service";
import { primeGlassixToken, GLASSIX_DEFAULT_MONTHS, GLASSIX_MAX_MONTHS } from "../services/glassix/import";
import { enqueueStage } from "../services/historical-intelligence";

/**
 * The Glassix import screen (2026-12-06). Mounted at /api/historical-imports/glassix, before the generic
 * /api/historical-imports router (whose /:id would take "glassix").
 *
 *   GET  /options              { defaultMonths, maxMonths, running: importId|null }
 *   POST /check                { workspace, apiKey, apiSecret, userName }  -> { ok, users }        nothing stored
 *   POST /                     { ...same, monthsBack? }                    -> 201 { data: view }    starts the copy
 *   GET  /:id                  -> { data: view }
 *   POST /:id/resume           { workspace?, apiKey?, apiSecret?, userName? } -> { data: view }   a failed copy, from its cursor
 *
 * Errors: 400 invalid_input { fields }, 400 invalid_months, 409 import_running { importId, data: { importId } }, 409 not_resumable,
 * 404 not_found, 422 auth_failed | no_api | workspace_not_found, 429 rate_limited { retryAfterSeconds },
 * 502 glassix_unavailable. The credentials are stored encrypted on the import and never returned.
 *
 * Reading is for whoever reads imports (ai:knowledge:read or ADMIN); entering a key and starting a copy is ADMIN.
 */
const router = Router();

router.use(authenticate, resolveTenant, requireOnboardingOrActiveTenant(), requirePermissionOrRole("ai:knowledge:read", "ADMIN"));

const STATUS: Record<string, number> = { auth_failed: 422, no_api: 422, workspace_not_found: 422, rate_limited: 429, glassix_unavailable: 502 };

function sendConnectError(res: Response, err: unknown): void {
  const e = connectErrorOf(err);
  res.status(STATUS[e.error] ?? 502).json(e);
}

router.get("/options", async (req: Request, res: Response) => {
  try {
    res.json({ data: { defaultMonths: GLASSIX_DEFAULT_MONTHS, maxMonths: GLASSIX_MAX_MONTHS, running: await runningGlassixImport(req.tenantId!) } });
  } catch (err: any) {
    console.error("[glassix-import] options failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

router.post("/check", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const input = readConnectInput(req.body);
  if (!input.ok) { res.status(400).json({ error: "invalid_input", fields: input.fields }); return; }
  try {
    const probe = await probeGlassix(input.creds);
    res.json({ ok: true, users: probe.users });
  } catch (err) {
    sendConnectError(res, err);
  }
});

router.post("/", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const input = readConnectInput(req.body);
  if (!input.ok) { res.status(400).json({ error: "invalid_input", fields: input.fields }); return; }
  const monthsBack = readMonthsBack(req.body?.monthsBack);
  if (monthsBack === null) { res.status(400).json({ error: "invalid_months", min: 1, max: GLASSIX_MAX_MONTHS }); return; }
  const tenantId = req.tenantId!;
  try {
    const running = await runningGlassixImport(tenantId);
    if (running) { res.status(409).json({ error: "import_running", importId: running, data: { importId: running } }); return; }
    let probe: Awaited<ReturnType<typeof probeGlassix>>;
    try {
      probe = await probeGlassix(input.creds);
    } catch (err) {
      sendConnectError(res, err);
      return;
    }
    const row = await createGlassixImport({ tenantId, creds: input.creds, monthsBack });
    primeGlassixToken(row.id, probe.token);
    await enqueueStage(tenantId, row.id, "glassix-fetch");
    await writeAudit({
      tenantId,
      actorType: "user",
      actorId: req.user!.userId,
      action: AuditAction.INTEGRATION_CREDENTIAL_UPDATED,
      targetType: "glassix_import",
      targetId: row.id,
      metadata: { provider: "glassix", workspace: input.creds.workspace, monthsBack },
    }).catch(() => undefined);
    res.status(201).json({ data: glassixView(row) });
  } catch (err: any) {
    console.error("[glassix-import] start failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

router.get("/:id", async (req: Request, res: Response) => {
  try {
    const row = await (prisma as any).historicalImport.findFirst({ where: { id: req.params.id, tenantId: req.tenantId!, source: "GLASSIX" } });
    if (!row) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ data: glassixView(row) });
  } catch (err: any) {
    console.error("[glassix-import] read failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

router.post("/:id/resume", requireRole("ADMIN"), async (req: Request, res: Response) => {
  const tenantId = req.tenantId!;
  const id = req.params.id as string;
  // New credentials are optional; when any field is sent, all four must be.
  const anyCred = ["workspace", "apiKey", "apiSecret", "userName"].some((k) => req.body?.[k] !== undefined);
  let creds = null;
  if (anyCred) {
    const input = readConnectInput(req.body);
    if (!input.ok) { res.status(400).json({ error: "invalid_input", fields: input.fields }); return; }
    try {
      const probe = await probeGlassix(input.creds);
      primeGlassixToken(id, probe.token);
    } catch (err) {
      sendConnectError(res, err);
      return;
    }
    creds = input.creds;
  }
  try {
    const out = await resumeGlassixImport(tenantId, id, creds);
    if (out === "not_found") { res.status(404).json({ error: "not_found" }); return; }
    if (out === "not_resumable") { res.status(409).json({ error: "not_resumable" }); return; }
    await enqueueStage(tenantId, id, "glassix-fetch");
    const row = await (prisma as any).historicalImport.findFirst({ where: { id, tenantId } });
    res.json({ data: glassixView(row) });
  } catch (err: any) {
    console.error("[glassix-import] resume failed:", err?.message);
    res.status(500).json({ error: "failed" });
  }
});

export default router;
