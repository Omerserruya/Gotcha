/**
 * Meta's data-deletion and deauthorize callbacks (2026-12-09, Meta deletion review item 1). Configured in each app's
 * dashboard (the Facebook app and the Instagram app):
 *   POST /api/webhook/meta/data-deletion   -> { url, confirmation_code } (Meta shows both to the person)
 *   POST /api/webhook/meta/deauthorize     -> 200
 *   GET  /api/webhook/meta/data-deletion/status/:code  -> the request's status and counts (public, no customer data)
 * The body is a form with signed_request: "<base64url sig>.<base64url JSON>", the sig an HMAC-SHA256 of the payload
 * part with the app secret. Checked against META_APP_SECRET (and WHATSAPP_APP_SECRET when it differs) and
 * INSTAGRAM_APP_SECRET; which one matched tells the app. Unsigned or mismatched: 400, nothing recorded.
 * Recorded, then acted on by auth's worker (meta-user-removal.service) through the queue, with retries.
 */
import { Router, Request, Response } from "express";
import express from "express";
import crypto from "crypto";
import { Queue } from "bullmq";
import { prisma } from "@chatcenter/shared";

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** The verified payload and the app whose secret signed it, or null. */
export function parseSignedRequest(signed: unknown, secrets: Array<{ app: string; secret: string | undefined }>): { app: string; userId: string } | null {
  if (typeof signed !== "string" || signed.length > 4096) return null;
  const [sig, payload] = signed.split(".", 2);
  if (!sig || !payload) return null;
  let data: any;
  try { data = JSON.parse(b64url(payload).toString("utf8")); } catch { return null; }
  if (String(data?.algorithm ?? "").toUpperCase() !== "HMAC-SHA256") return null;
  const userId = String(data?.user_id ?? "");
  if (!/^\d{1,32}$/.test(userId)) return null;
  const given = b64url(sig);
  for (const { app, secret } of secrets) {
    if (!secret) continue;
    const expected = crypto.createHmac("sha256", secret).update(payload).digest();
    if (expected.length === given.length && crypto.timingSafeEqual(expected, given)) return { app, userId };
  }
  return null;
}

const secrets = () => [
  { app: "facebook", secret: process.env.META_APP_SECRET },
  { app: "facebook", secret: process.env.WHATSAPP_APP_SECRET },
  { app: "instagram", secret: process.env.INSTAGRAM_APP_SECRET },
];
const newCode = () => crypto.randomBytes(8).toString("hex").toUpperCase();
let queue: Queue | null = null;
const removalQueue = () => (queue ??= new Queue("meta-user-removal", { connection: { url: process.env.REDIS_URL || "redis://redis:6379" } }));

export function metaDeletionRouter(deps: { db?: any; enqueue?: (requestId: string) => Promise<unknown> } = {}): Router {
  const db = deps.db ?? prisma;
  const enqueue = deps.enqueue ?? ((requestId: string) => removalQueue().add("removal", { requestId }, { jobId: `meta-removal-${requestId}`, attempts: 6, backoff: { type: "exponential", delay: 60_000 }, removeOnComplete: { age: 30 * 86400 }, removeOnFail: { age: 90 * 86400 } }));
  const router = Router();
  const form = express.urlencoded({ extended: false, limit: "16kb" });

  const record = async (req: Request, res: Response, kind: "deletion" | "deauthorize") => {
    const v = parseSignedRequest((req.body as any)?.signed_request, secrets());
    if (!v) { res.status(400).json({ error: "invalid signed_request" }); return null; }
    const row = await db.dataDeletionRequest.create({ data: { confirmationCode: newCode(), kind, app: v.app, metaUserId: v.userId } });
    // Queued after the row exists; a failed enqueue leaves it "received" for the status page and a log line.
    await enqueue(row.id).catch((e: any) => console.error(`[meta-deletion] enqueue failed for ${row.id}: ${e?.message}`));
    return row;
  };

  router.post("/meta/data-deletion", form, async (req: Request, res: Response) => {
    try {
      const row = await record(req, res, "deletion");
      if (!row) return;
      const base = (process.env.FRONTEND_URL || "https://app.gotcha.co.il").replace(/\/+$/, "");
      res.json({ url: `${base}/data-deletion?code=${row.confirmationCode}`, confirmation_code: row.confirmationCode });
    } catch (err: any) {
      console.error("[meta-deletion] data-deletion failed:", err?.message);
      res.status(500).json({ error: "could not record the request" });
    }
  });
  router.post("/meta/deauthorize", form, async (req: Request, res: Response) => {
    try {
      const row = await record(req, res, "deauthorize");
      if (!row) return;
      res.json({ ok: true });
    } catch (err: any) {
      console.error("[meta-deletion] deauthorize failed:", err?.message);
      res.status(500).json({ error: "could not record the request" });
    }
  });
  router.get("/meta/data-deletion/status/:code", async (req: Request, res: Response) => {
    const code = String(req.params.code ?? "");
    if (!/^[0-9A-F]{16}$/.test(code)) { res.status(404).json({ error: "not found" }); return; }
    try {
      const r = await db.dataDeletionRequest.findUnique({ where: { confirmationCode: code }, select: { kind: true, status: true, channelsMatched: true, createdAt: true, completedAt: true } });
      if (!r || r.kind !== "deletion") { res.status(404).json({ error: "not found" }); return; }
      res.json({ data: { status: r.status, channelsMatched: r.channelsMatched, receivedAt: r.createdAt, completedAt: r.completedAt } });
    } catch {
      res.status(503).json({ error: "status unavailable" });
    }
  });
  return router;
}
