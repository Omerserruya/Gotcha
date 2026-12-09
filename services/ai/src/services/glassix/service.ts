/**
 * Starting, resuming and reading a Glassix import (2026-12-06). The routes are in routes/glassix-import.ts; the
 * copying itself is the "glassix-fetch" stage (import.ts).
 */
import { prisma, encryptCredentials, decryptCredentials, getInternalServiceKey, historicalImportStage, historicalImportPercent } from "@chatcenter/shared";
import { GlassixClient, GlassixError, GLASSIX_WORKSPACE_RE, type GlassixCredentials, type GlassixToken } from "./client";
import { initialState, GLASSIX_DEFAULT_MONTHS, GLASSIX_MAX_MONTHS, type GlassixDeps, type GlassixState } from "./import";
import { prismaGlassixStore } from "./store.prisma";

const p = prisma as any;
const TERMINAL = ["COMPLETED", "FAILED", "NOT_AVAILABLE"];
const COPYING = ["PENDING", "SOURCE_SYNCING"];

export type GlassixConnectError = "invalid_input" | "auth_failed" | "no_api" | "workspace_not_found" | "rate_limited" | "glassix_unavailable";

export interface ConnectInput { workspace: string; apiKey: string; apiSecret: string; userName: string }

/** The fields, checked. Field names only in the answer, never values. */
export function readConnectInput(body: any): { ok: true; creds: GlassixCredentials } | { ok: false; fields: string[] } {
  // The secret: Glassix documents at least 128 characters and no upper bound (access-token.md); 4096 only caps a paste.
  const s = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.trim() : null);
  let workspace = s(body?.workspace, 200);
  // A pasted address ("https://acme.glassix.com/...") gives its subdomain.
  if (workspace) workspace = workspace.replace(/^https?:\/\//i, "").split(/[./]/)[0]!.toLowerCase();
  const creds = { workspace: workspace ?? "", apiKey: s(body?.apiKey, 200) ?? "", apiSecret: s(body?.apiSecret, 4096) ?? "", userName: s(body?.userName, 200)?.toLowerCase() ?? "" };
  const fields: string[] = [];
  if (!creds.workspace || !GLASSIX_WORKSPACE_RE.test(creds.workspace)) fields.push("workspace");
  if (!creds.apiKey) fields.push("apiKey");
  if (!creds.apiSecret) fields.push("apiSecret");
  if (!creds.userName || !creds.userName.includes("@")) fields.push("userName");
  return fields.length ? { ok: false, fields } : { ok: true, creds };
}

export function readMonthsBack(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return GLASSIX_DEFAULT_MONTHS;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= GLASSIX_MAX_MONTHS ? n : null;
}

export function connectErrorOf(err: unknown): { error: GlassixConnectError; retryAfterSeconds?: number } {
  if (err instanceof GlassixError) {
    if (err.code === "auth_failed" || err.code === "no_api" || err.code === "workspace_not_found") return { error: err.code };
    if (err.code === "rate_limited") return { error: "rate_limited", retryAfterSeconds: Math.ceil((err.retryAfterMs ?? 60_000) / 1000) };
  }
  return { error: "glassix_unavailable" };
}

/** A token, the users and the canned-reply count: proves the key, the plan tier and the workspace in two calls. */
export async function probeGlassix(creds: GlassixCredentials): Promise<{ users: number; token: GlassixToken | null }> {
  const client = new GlassixClient(creds);
  await client.authenticate();
  const users = await client.users();
  return { users: users.length, token: client.currentToken() };
}

export async function runningGlassixImport(tenantId: string): Promise<string | null> {
  const row = await p.historicalImport.findFirst({ where: { tenantId, source: "GLASSIX", status: { notIn: TERMINAL } }, select: { id: true } });
  return row?.id ?? null;
}

export async function createGlassixImport(input: { tenantId: string; creds: GlassixCredentials; monthsBack: number; now?: Date }): Promise<any> {
  const state = initialState({
    workspace: input.creds.workspace,
    credentials: encryptCredentials({ apiKey: input.creds.apiKey, apiSecret: input.creds.apiSecret, userName: input.creds.userName }),
    monthsBack: input.monthsBack,
    now: input.now ?? new Date(),
  });
  return p.historicalImport.create({
    data: { tenantId: input.tenantId, source: "GLASSIX", channelAccountId: null, status: "SOURCE_SYNCING", sourceProgress: 0, sourceMetadata: { glassix: state } },
  });
}

/** A failed copy resumes from its cursor. New credentials (a rotated key) replace the stored ones. */
export async function resumeGlassixImport(tenantId: string, importId: string, creds: GlassixCredentials | null): Promise<"resumed" | "not_found" | "not_resumable"> {
  const row = await p.historicalImport.findFirst({ where: { id: importId, tenantId, source: "GLASSIX" }, select: { status: true, failedStage: true, sourceMetadata: true } });
  if (!row) return "not_found";
  if (row.status !== "FAILED" || row.failedStage !== "glassix-fetch") return "not_resumable";
  const state = row.sourceMetadata?.glassix as GlassixState;
  if (creds) {
    state.workspace = creds.workspace;
    state.credentials = encryptCredentials({ apiKey: creds.apiKey, apiSecret: creds.apiSecret, userName: creds.userName });
  }
  state.lastError = null;
  state.consecutive429 = 0;
  state.waitUntil = null;
  const claimed = await p.historicalImport.updateMany({
    where: { id: importId, tenantId, status: "FAILED", failedStage: "glassix-fetch" },
    data: { status: "SOURCE_SYNCING", failedStage: null, failureReason: null, sourceMetadata: { glassix: state } },
  });
  return claimed.count === 1 ? "resumed" : "not_resumable";
}

/** The customer-facing reason a copy stopped. */
export function glassixFailureCopy(code: string): string {
  switch (code) {
    case "auth_failed": return "Glassix no longer accepts the API key. Create a new key in Glassix (Settings, Developers, API keys) and resume.";
    case "no_api": return "Your Glassix plan has no API access, so we can't copy your history automatically. Contact Glassix about API access, or move manually.";
    case "workspace_not_found": return "We couldn't reach that Glassix workspace. Check its name and resume.";
    default: return "We could not finish copying your conversations from Glassix. Everything copied so far is kept; you can resume.";
  }
}

/** The import screen's view. Never carries credentials. */
export function glassixView(row: any) {
  const state = row.sourceMetadata?.glassix as GlassixState | undefined;
  const status = row.status as string;
  const phase = COPYING.includes(status) ? "copying" : status === "FAILED" ? "failed" : ["REVIEW_READY", "COMPLETED"].includes(status) ? "ready" : "analyzing";
  const failureCode = status === "FAILED"
    ? row.failedStage === "glassix-fetch" ? (state?.lastError ?? "copy_failed") : "analysis_failed"
    : null;
  return {
    id: row.id,
    source: "GLASSIX" as const,
    status,
    stage: historicalImportStage(status as any),
    phase,
    percent: historicalImportPercent({ status: status as any, sourceProgress: row.sourceProgress }),
    workspace: state?.workspace ?? null,
    monthsBack: state?.monthsBack ?? null,
    since: state?.since ?? null,
    until: state?.until ?? null,
    windows: state ? { total: state.windows.length, done: Math.min(state.cursor.window, state.windows.length) } : null,
    counts: state?.counts ?? null,
    waitingUntil: phase === "copying" ? state?.waitUntil ?? null : null,
    failure: failureCode ? { code: failureCode, reason: row.failureReason ?? null, resumable: row.failedStage === "glassix-fetch" } : null,
    summary: state?.summary ?? null,
    startedAt: row.startedAt,
    sourceCompletedAt: row.sourceCompletedAt ?? null,
    completedAt: row.completedAt ?? null,
  };
}

/** The attachment bytes to the conversation service, which owns the uploads volume. */
export async function storeImportAttachment(bytes: Buffer, ext: string): Promise<string | null> {
  const base = (process.env.CONVERSATION_SERVICE_URL || "http://conversation:4002").replace(/\/$/, "");
  const res = await fetch(`${base}/internal/uploads/import-attachment`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Internal-Key": getInternalServiceKey(), "x-file-ext": ext },
    body: bytes as any,
    signal: AbortSignal.timeout(30_000),
  });
  const body: any = await res.json().catch(() => null);
  return res.ok && typeof body?.url === "string" && body.url.startsWith("/api/uploads/") ? body.url : null;
}

export function defaultGlassixDeps(): GlassixDeps {
  return { store: prismaGlassixStore, decrypt: decryptCredentials, storeAttachment: storeImportAttachment };
}
