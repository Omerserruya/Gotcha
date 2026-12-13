/**
 * Monday order-status setup (2026-12-10). Read from the connection itself: the boards, their columns and
 * the status labels come live from the merchant's Monday account; the merchant's choices are stored on
 * TenantIntegration.config.orderStatus (no table of their own).
 *
 *   GET /api/integrations/monday/boards                     - boards to search  { boards: [{ id, name, workspaceName }] }
 *   GET /api/integrations/monday/boards/:boardId/columns    - a board's columns { columns: [{ id, title, type, labels? }] }
 *   GET /api/integrations/monday/order-status               - { config | null, canManage, connected }
 *   PUT /api/integrations/monday/order-status               - save, checked against the live boards
 *
 * Errors: 409 not_connected / needs_reconnect, 502 monday_unreachable, 404 board_gone,
 * 422 invalid / board_gone / column_gone with the failing `field`. The token is never logged or served.
 *
 * Mounted before integrationRoutes (whose router-level gate would otherwise apply first) with that
 * router's own gates: read for the GETs, manage for the PUT.
 */

import { Router, type Request, type Response } from "express";
import {
  prisma,
  authenticate,
  resolveTenant,
  requireOnboardingOrActiveTenant,
  requirePermission,
  hasPermission,
  decryptCredentials,
} from "@chatcenter/shared";
import { findCatalog } from "../services/connector-connection.service";
import { mondayGql, mondayAuthToken } from "../services/connectors/monday.adapter";
import { withFreshCredentials } from "../services/connectors/integration-framework";
import {
  boardColumns,
  fromApiConfig,
  isStatusColumn,
  labelOptions,
  mondayCheck,
  orderStatusConfigOf,
  splitConfigError,
  toApiConfig,
} from "../services/connectors/monday-order-status";

const router = Router();
const READ_KEYS = ["integrations:connections:read", "business-systems:connections:read"];
const MANAGE_KEYS = ["integrations:connections:disconnect", "business-systems:connections:manage"];
const gate = [authenticate, resolveTenant, requireOnboardingOrActiveTenant(), requirePermission(...READ_KEYS)];
const canManage = requirePermission(...MANAGE_KEYS);

type Conn = { id: string; status: string; config: Record<string, any>; token: string | null };

async function mondayConnection(tenantId: string): Promise<Conn | null> {
  const cat = await findCatalog("monday");
  if (!cat) return null;
  const ti: any = await (prisma as any).tenantIntegration.findUnique({
    where: { tenantId_integrationId: { tenantId, integrationId: cat.id } },
    select: { id: true, status: true, config: true, credentials: true },
  });
  if (!ti) return null;
  let token: string | null = null;
  try {
    const creds: any = typeof ti.credentials === "string" ? decryptCredentials(ti.credentials) : ti.credentials || {};
    // An OAuth token (renewed first when it expires, 2026-12-11), or a personal API token saved as apiKey.
    const fresh = await withFreshCredentials({ tenantIntegrationId: ti.id, credentials: creds, status: String(ti.status) }, "monday", async (c) => c);
    token = mondayAuthToken(fresh);
  } catch { token = null; }
  return { id: ti.id, status: String(ti.status), config: (ti.config && typeof ti.config === "object" ? ti.config : {}) as Record<string, any>, token };
}

/** The connection for a live read, or the answer already sent. */
async function liveConnection(req: Request, res: Response): Promise<Conn | null> {
  const conn = await mondayConnection(req.tenantId!);
  if (!conn || (conn.status !== "CONNECTED" && conn.status !== "ERROR")) {
    res.status(409).json({ error: "Monday is not connected.", code: "not_connected" });
    return null;
  }
  if (!conn.token) {
    res.status(409).json({ error: "Monday needs to be connected again.", code: "needs_reconnect" });
    return null;
  }
  return conn;
}

/** A Monday failure as the screen's code: a refused token is a reconnect, anything else is unreachable. */
export function mondayFailure(err: unknown): { status: number; code: string; error: string } {
  const m = String((err as any)?.message ?? err ?? "");
  if (/monday_(401|403)|unauthori[sz]ed|not authenticated|invalid.*token|token.*expired/i.test(m)) {
    return { status: 409, code: "needs_reconnect", error: "Monday did not accept the saved connection." };
  }
  return { status: 502, code: "monday_unreachable", error: "Monday did not answer as expected." };
}

function sendFailure(res: Response, err: unknown, where: string) {
  const f = mondayFailure(err);
  console.warn(`[monday-order-status] ${where}: ${f.code}`);
  res.status(f.status).json({ error: f.error, code: f.code });
}

/** Active, regular boards (not subitem boards), up to 1,000. */
export async function listBoards(token: string, gql: typeof mondayGql = mondayGql) {
  const out: Array<{ id: string; name: string; workspaceName: string | null }> = [];
  for (let page = 1; page <= 5; page++) {
    const r: any = await gql(
      token,
      // No workspace { name }: it needs workspaces:read, which we do not ask for; an OAuth 2.1 token is refused the
      // whole query without it (dev 13.12). The screen already shows boards without a workspace name.
      `query($page: Int!) { boards(limit: 200, page: $page, state: active) { id name type } }`,
      { page },
    );
    const boards: any[] = r?.data?.boards || [];
    for (const b of boards) {
      if (b?.type && b.type !== "board") continue;
      out.push({ id: String(b.id), name: String(b.name ?? ""), workspaceName: null });
    }
    if (boards.length < 200) break;
  }
  return out;
}

router.get("/monday/boards", ...gate, async (req: Request, res: Response) => {
  const conn = await liveConnection(req, res);
  if (!conn) return;
  try {
    res.json({ data: { boards: await listBoards(conn.token!) } });
  } catch (err) {
    sendFailure(res, err, "boards");
  }
});

router.get("/monday/boards/:boardId/columns", ...gate, async (req: Request, res: Response) => {
  const boardId = String(req.params.boardId ?? "");
  if (!/^[A-Za-z0-9_\-]{1,64}$/.test(boardId)) { res.status(404).json({ error: "No such board.", code: "board_gone" }); return; }
  const conn = await liveConnection(req, res);
  if (!conn) return;
  try {
    const board = await boardColumns(conn.token!, boardId);
    if (!board) { res.status(404).json({ error: "The board is no longer in Monday.", code: "board_gone" }); return; }
    res.json({
      data: {
        board: { id: board.id, name: board.name },
        columns: board.columns.map((c) => ({
          id: c.id,
          title: c.title,
          type: c.type,
          ...(isStatusColumn(c) ? { labels: labelOptions(c.type, c.settings_str) } : {}),
        })),
      },
    });
  } catch (err) {
    // A board id Monday does not know can come back as an error rather than an empty list.
    if (/monday_gql:.*(not found|does not exist|invalid.*board)/i.test(String((err as any)?.message))) {
      res.status(404).json({ error: "The board is no longer in Monday.", code: "board_gone" });
      return;
    }
    sendFailure(res, err, "columns");
  }
});

router.get("/monday/order-status", ...gate, async (req: Request, res: Response) => {
  const conn = await mondayConnection(req.tenantId!);
  const cfg = conn ? orderStatusConfigOf(conn.config) : null;
  const user: any = (req as any).user;
  let manage = false;
  try {
    const principal = { userId: user?.userId, tenantId: req.tenantId!, role: user?.role, departmentRole: user?.departmentRole };
    for (const k of MANAGE_KEYS) if (await hasPermission(principal as any, k)) { manage = true; break; }
  } catch { manage = false; }
  res.json({ data: { config: cfg ? toApiConfig(cfg) : null, canManage: manage, connected: conn?.status === "CONNECTED" } });
});

router.put("/monday/order-status", ...gate, canManage, async (req: Request, res: Response) => {
  const parsed = fromApiConfig(req.body);
  if (!parsed.ok) {
    const first = splitConfigError(parsed.errors[0]);
    res.status(422).json({ error: "The order-status setup is not valid.", code: "invalid", field: first.field, reason: first.reason, errors: parsed.errors });
    return;
  }
  const conn = await liveConnection(req, res);
  if (!conn) return;
  let problems: string[];
  try {
    problems = await mondayCheck(conn.token!, parsed.config);
  } catch (err) {
    sendFailure(res, err, "check");
    return;
  }
  if (problems.length) {
    const first = splitConfigError(problems[0]);
    const code = first.reason === "board_not_found" ? "board_gone" : /not_found$/.test(first.reason) ? "column_gone" : "invalid";
    res.status(422).json({ error: "The setup no longer matches the boards in Monday.", code, field: first.field, reason: first.reason, errors: problems });
    return;
  }
  const stored = { ...parsed.config, updatedAt: new Date().toISOString() };
  // Re-read just before writing so a config change made meanwhile (another key) is not lost.
  const fresh: any = await (prisma as any).tenantIntegration.findUnique({ where: { id: conn.id }, select: { config: true } });
  const config = { ...((fresh?.config && typeof fresh.config === "object") ? fresh.config : {}), orderStatus: stored };
  await (prisma as any).tenantIntegration.update({ where: { id: conn.id }, data: { config } });
  console.log(`[monday-order-status] saved tenant=${req.tenantId} boards=${stored.boards.length}`);
  res.json({ data: { config: toApiConfig(stored) } });
});

export default router;
