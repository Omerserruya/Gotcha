/**
 * Monday order status (2026-12-10): the merchant's own setup, read from the connection itself.
 *
 * After Monday connects, the merchant chooses (stored on TenantIntegration.config.orderStatus):
 *   1. the boards to search, in order (an order still in process is found before a closed one);
 *   2. per board, the lookup column and its match mode (phone | exact | contains), the same rules as find_items;
 *   3. per board, up to 3 status columns, whose labels come from Monday's own column settings;
 *   4. per label, the merchant's customer-facing wording and a "don't reveal" switch. A label with no
 *      wording, or one marked hidden, is never said: unmapped means hidden;
 *   5. rows that belong to one order (one row per product) are merged by the lookup value, or by an
 *      optional grouping column.
 *
 * Generic on purpose: no board, column or label words live here. Everything comes from the config.
 *
 * Privacy (the find_items rule, enforced in code here): from a customer conversation an order is
 * answered only when it is the customer's own. A phone board is searched only with a phone the
 * channel or a verification proved; an order-number board's rows must carry one of those phones in
 * the board's owner phone column, or the order must be opened by the order verification code.
 * Anything else is refused without saying whether it exists.
 */

import { findItems, mondayGql, type FindMatch } from "./monday.adapter";
import { orderGrantKey, phoneSuffix, type RequesterIdentity } from "./customer-access-guard";

export const MAX_ORDER_BOARDS = 5;
export const MAX_STATUS_COLUMNS = 3;
const MAX_LABELS = 100;
const MAX_WORDING = 300;
const ID_RE = /^[A-Za-z0-9_\-]{1,64}$/;
const STATUS_TYPES = new Set(["status", "color", "dropdown"]);

export interface OrderStatusLabel { text: string; hide: boolean }
export interface OrderStatusColumn { columnId: string; labels: Record<string, OrderStatusLabel> }
export interface OrderStatusBoard {
  boardId: string;
  lookupColumnId: string;
  match: FindMatch;
  /** Rows sharing this column's value are one order. Default: the lookup column. */
  groupColumnId?: string;
  /** The phone column that proves whose order a row is (order-number boards, customer conversations). */
  ownerPhoneColumnId?: string;
  statusColumns: OrderStatusColumn[];
}
export interface OrderStatusConfig { boards: OrderStatusBoard[]; updatedAt?: string }

type Normalized = { ok: true; config: OrderStatusConfig } | { ok: false; errors: string[] };

function cleanId(v: unknown): string | null {
  const s = String(v ?? "").trim();
  return ID_RE.test(s) ? s : null;
}

/** Validate and normalize a config the admin sent. Shape only; checking against Monday is mondayCheck(). */
export function normalizeOrderStatusConfig(raw: unknown): Normalized {
  const errors: string[] = [];
  const src: any = raw && typeof raw === "object" ? raw : null;
  if (!src || !Array.isArray(src.boards)) return { ok: false, errors: ["boards_required"] };
  if (!src.boards.length) return { ok: false, errors: ["boards_required"] };
  if (src.boards.length > MAX_ORDER_BOARDS) return { ok: false, errors: [`too_many_boards: at most ${MAX_ORDER_BOARDS}`] };
  const boards: OrderStatusBoard[] = [];
  const seen = new Set<string>();
  src.boards.forEach((b: any, i: number) => {
    const at = `boards[${i}]`;
    const boardId = cleanId(b?.boardId);
    const lookupColumnId = cleanId(b?.lookupColumnId);
    if (!boardId) errors.push(`${at}.boardId_invalid`);
    else if (seen.has(boardId)) errors.push(`${at}.boardId_duplicate`);
    else seen.add(boardId);
    if (!lookupColumnId) errors.push(`${at}.lookupColumnId_invalid`);
    const match: FindMatch | null = b?.match === "phone" || b?.match === "exact" || b?.match === "contains" ? b.match : null;
    if (!match) errors.push(`${at}.match_invalid`);
    const groupColumnId = b?.groupColumnId == null || b.groupColumnId === "" ? undefined : cleanId(b.groupColumnId);
    if (groupColumnId === null) errors.push(`${at}.groupColumnId_invalid`);
    const ownerPhoneColumnId = b?.ownerPhoneColumnId == null || b.ownerPhoneColumnId === "" ? undefined : cleanId(b.ownerPhoneColumnId);
    if (ownerPhoneColumnId === null) errors.push(`${at}.ownerPhoneColumnId_invalid`);
    const cols: any[] = Array.isArray(b?.statusColumns) ? b.statusColumns : [];
    if (!cols.length) errors.push(`${at}.statusColumns_required`);
    if (cols.length > MAX_STATUS_COLUMNS) errors.push(`${at}.too_many_status_columns: at most ${MAX_STATUS_COLUMNS}`);
    const statusColumns: OrderStatusColumn[] = [];
    cols.slice(0, MAX_STATUS_COLUMNS).forEach((c: any, j: number) => {
      const cat = `${at}.statusColumns[${j}]`;
      const columnId = cleanId(c?.columnId);
      if (!columnId) { errors.push(`${cat}.columnId_invalid`); return; }
      const labelsIn = c?.labels && typeof c.labels === "object" && !Array.isArray(c.labels) ? c.labels : {};
      const entries = Object.entries(labelsIn);
      if (entries.length > MAX_LABELS) errors.push(`${cat}.too_many_labels`);
      const labels: Record<string, OrderStatusLabel> = {};
      for (const [label, v] of entries.slice(0, MAX_LABELS)) {
        const key = String(label).trim();
        if (!key || key.length > 200) { errors.push(`${cat}.label_invalid`); continue; }
        const text = String((v as any)?.text ?? "").trim();
        if (text.length > MAX_WORDING) { errors.push(`${cat}.labels[${key}].text_too_long: at most ${MAX_WORDING}`); continue; }
        // Hidden unless the merchant gave wording and did not mark it hidden.
        labels[key] = { text, hide: (v as any)?.hide === true || !text };
      }
      statusColumns.push({ columnId, labels });
    });
    if (boardId && lookupColumnId && match && groupColumnId !== null && ownerPhoneColumnId !== null) {
      boards.push({
        boardId,
        lookupColumnId,
        match,
        ...(groupColumnId ? { groupColumnId } : {}),
        ...(ownerPhoneColumnId ? { ownerPhoneColumnId } : {}),
        statusColumns,
      });
    }
  });
  return errors.length ? { ok: false, errors } : { ok: true, config: { boards } };
}

/** The stored config, or null when none was saved (or it no longer parses). */
export function orderStatusConfigOf(integrationConfig: Record<string, any> | null | undefined): OrderStatusConfig | null {
  const raw = integrationConfig?.orderStatus;
  if (!raw) return null;
  const n = normalizeOrderStatusConfig(raw);
  return n.ok ? { ...n.config, updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : undefined } : null;
}

// ─── Reading Monday: boards, columns, labels ──────────────────

export interface MondayColumn { id: string; title: string; type: string; settings_str?: string | null }

/** A status or dropdown column's labels with their colours, in Monday's order. [] for any other column type. */
export function labelOptions(type: string, settingsStr: string | null | undefined): Array<{ label: string; color: string | null }> {
  if (!STATUS_TYPES.has(String(type))) return [];
  let s: any;
  try { s = JSON.parse(String(settingsStr ?? "{}")); } catch { return []; }
  const raw = s?.labels;
  const out: Array<{ label: string; color: string | null }> = [];
  const seen = new Set<string>();
  const add = (label: unknown, color: unknown) => {
    const n = String(label ?? "").trim();
    if (!n || seen.has(n)) return;
    seen.add(n);
    out.push({ label: n, color: typeof color === "string" && color ? color : null });
  };
  if (Array.isArray(raw)) {
    // dropdown: [{ id, name }]
    for (const l of raw) add(l?.name, null);
  } else if (raw && typeof raw === "object") {
    // status: { "<index>": "<label>" } with labels_colors { "<index>": { color } }, ordered by position when given
    const pos = s?.labels_positions_v2 && typeof s.labels_positions_v2 === "object" ? s.labels_positions_v2 : null;
    const keys = Object.keys(raw).sort((a, b) => (pos ? Number(pos[a] ?? a) - Number(pos[b] ?? b) : Number(a) - Number(b)));
    for (const k of keys) add(raw[k], s?.labels_colors?.[k]?.color);
  }
  return out;
}

/** Just the label names. */
export function labelsFromSettings(type: string, settingsStr: string | null | undefined): string[] {
  return labelOptions(type, settingsStr).map((l) => l.label);
}

export async function boardColumns(token: string, boardId: string, gql: typeof mondayGql = mondayGql): Promise<{ id: string; name: string; columns: MondayColumn[] } | null> {
  const r: any = await gql(token, `query($id: [ID!]!) { boards(ids: $id) { id name columns { id title type settings_str } } }`, { id: [boardId] });
  const b = r?.data?.boards?.[0];
  return b ? { id: String(b.id), name: String(b.name ?? ""), columns: b.columns || [] } : null;
}

/** Is a column one whose labels can be mapped (status or dropdown)? */
export function isStatusColumn(c: Pick<MondayColumn, "type">): boolean {
  return STATUS_TYPES.has(String(c.type));
}

/** Check a normalized config against the live boards: every board and column exists, status columns are status-like. */
export async function mondayCheck(token: string, cfg: OrderStatusConfig, gql: typeof mondayGql = mondayGql): Promise<string[]> {
  const errors: string[] = [];
  for (const [i, b] of cfg.boards.entries()) {
    const board = await boardColumns(token, b.boardId, gql);
    if (!board) { errors.push(`boards[${i}].board_not_found`); continue; }
    const byId = new Map(board.columns.map((c) => [c.id, c]));
    if (!byId.has(b.lookupColumnId)) errors.push(`boards[${i}].lookupColumnId_not_found`);
    if (b.groupColumnId && !byId.has(b.groupColumnId)) errors.push(`boards[${i}].groupColumnId_not_found`);
    if (b.ownerPhoneColumnId && !byId.has(b.ownerPhoneColumnId)) errors.push(`boards[${i}].ownerPhoneColumnId_not_found`);
    b.statusColumns.forEach((s, j) => {
      const c = byId.get(s.columnId);
      if (!c) errors.push(`boards[${i}].statusColumns[${j}].not_found`);
      else if (!isStatusColumn(c)) errors.push(`boards[${i}].statusColumns[${j}].not_a_status_column`);
    });
  }
  return errors;
}

// ─── The lookup ──────────────────────────────────────────────

export interface OrderStatusAnswer {
  found: boolean;
  orders?: Array<{ ref: string | null; rows: number; status: string[]; hiddenStatuses: number }>;
  shareable?: boolean;
  needs?: "order_number";
  refused?: string;
  /** A code went (or, neutrally, would go) to the phone stored on the order; the reply is `say`, nothing more. */
  verification?: "code_sent";
  say?: { he: string; en: string };
  /** A hand-over the turn must take (an allowed code): set when nothing about the customer's order may be said. */
  handoff?: string;
  note?: string;
}

export const ORDER_STATUS_HANDOFF = "needs_human_action: the order's status may not be shared with the customer";

const REFUSED_FOREIGN =
  "access_denied_cross_customer: the order found does not belong to this conversation's customer. " +
  "Do NOT reveal anything about it or confirm that it exists. Offer identity verification or a human agent.";

/**
 * Find the customer's order in the configured boards, in order, and answer only with the merchant's wording.
 *
 * `identity` is the customer's proven identity in a customer conversation; null with scope "customer" refuses.
 * Internal callers (scope "internal") are not owner-checked.
 */
export async function lookupOrderStatus(opts: {
  token: string;
  config: OrderStatusConfig;
  orderNumber?: string | null;
  phone?: string | null;
  scope: "customer" | "internal";
  identity: RequesterIdentity | null;
  find?: typeof findItems;
  /**
   * Opens the order verification code flow for an order number (order-verification.service, provider "monday").
   * Called only on a channel that proves no phone, for a board with an owner phone column. "off": the employee's
   * setting is off. Absent: no verification (internal callers, tests).
   */
  verify?: (orderNumber: string) => Promise<{ outcome: "requested" | "capped" | "off" | "bad_ref"; say?: { he: string; en: string } }>;
}): Promise<OrderStatusAnswer> {
  const find = opts.find ?? findItems;
  const orderNumber = String(opts.orderNumber ?? "").trim().replace(/^#/, "");
  const customer = opts.scope === "customer";
  if (customer && !opts.identity) {
    return { found: false, refused: "access_denied: this conversation's customer could not be identified. Offer a human agent." };
  }

  // The phones a phone board may be searched with.
  let phones: string[] = [];
  if (customer) {
    const proven = opts.identity!.phoneSuffixes;
    const asked = phoneSuffix(opts.phone);
    // A typed phone counts only when it is one of the customer's proven phones.
    phones = asked ? (proven.has(asked) ? [asked] : []) : Array.from(proven);
  } else {
    const p = phoneSuffix(opts.phone);
    if (p) phones = [p];
  }

  let skippedForNumber = false;
  let foreignSeen = false;
  // A board whose rows can be proven only by a code to their owner phone, on a channel that proves nothing.
  const codeProvable = customer && !opts.identity!.senderIsPhone && !!orderNumber &&
    opts.config.boards.some((b) => b.match !== "phone" && !!b.ownerPhoneColumnId);
  for (const board of opts.config.boards) {
    const values = board.match === "phone" ? phones : orderNumber ? [orderNumber] : [];
    if (!values.length) { if (board.match !== "phone") skippedForNumber = true; continue; }
    const groupCol = board.groupColumnId ?? board.lookupColumnId;
    const wanted = Array.from(new Set([board.lookupColumnId, groupCol, ...(board.ownerPhoneColumnId ? [board.ownerPhoneColumnId] : []), ...board.statusColumns.map((s) => s.columnId)]));
    let rows: any[] = [];
    for (const value of values) {
      const r = await find(opts.token, { board_id: board.boardId, column_id: board.lookupColumnId, value, match: board.match, columns: wanted, limit: 100 });
      rows.push(...(r.items || []));
    }
    // One row once, even when two of the customer's phones found it.
    rows = Array.from(new Map(rows.map((r) => [String(r.id), r])).values());
    if (!rows.length) continue;

    const cell = (row: any, id: string) => String(row.columns?.find((c: any) => c.id === id)?.text ?? "").trim();
    const groups = new Map<string, any[]>();
    for (const row of rows) {
      const raw = cell(row, groupCol);
      const key = board.match === "phone" && groupCol === board.lookupColumnId ? (phoneSuffix(raw) ?? raw) : raw.toLowerCase();
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    const orders: NonNullable<OrderStatusAnswer["orders"]> = [];
    for (const [, list] of groups) {
      if (customer && board.match !== "phone") {
        if (!board.ownerPhoneColumnId) {
          // No owner column: the business chose the order number itself as the key (2026-12-13). Only the row whose
          // number is EXACTLY the one given answers, and only with the business's status wording (never the item
          // name, which is often the customer's): the number is what a tracking page would ask for.
          const exact = list.some((row) => cell(row, board.lookupColumnId).toLowerCase() === orderNumber.toLowerCase());
          if (!exact) { foreignSeen = true; continue; }
        } else {
          const id = opts.identity!;
          const owned = list.some((row) =>
            cell(row, board.ownerPhoneColumnId!).split(/[,;\/]/).some((p) => { const s = phoneSuffix(p); return !!s && id.phoneSuffixes.has(s); }));
          const key = orderGrantKey("monday", cell(list[0], groupCol) || orderNumber);
          const granted = !!key && !!id.grantedOrders?.has(key);
          if (!owned && !granted) { foreignSeen = true; continue; }
        }
      }
      const said: string[] = [];
      let hidden = 0;
      for (const sc of board.statusColumns) {
        const labels = new Set(list.map((row) => cell(row, sc.columnId)).filter(Boolean));
        for (const label of labels) {
          const m = sc.labels[label];
          if (m && !m.hide && m.text) said.push(m.text);
          else hidden++;
        }
      }
      // A phone-grouped order has no reference worth saying; an order number is the customer's own.
      const ref = board.match === "phone" && groupCol === board.lookupColumnId ? null : cell(list[0], groupCol) || null;
      orders.push({ ref, rows: list.length, status: Array.from(new Set(said)), hiddenStatuses: hidden });
    }
    if (!orders.length) continue; // only someone else's: keep looking, then refuse below
    const shareable = orders.some((o) => o.status.length > 0);
    if (!shareable) {
      // Nothing about the order may be said (Omer 23.11: the team acts only through a real hand-over): the
      // conversation goes to the team. The engine hands over on this field even when the reply does not.
      return {
        found: true,
        orders: orders.map((o) => ({ ...o, status: [] })),
        shareable: false,
        handoff: ORDER_STATUS_HANDOFF,
        note: "No status of this order may be shared with the customer. Say nothing about its status and promise no check: set handoff to " +
          `"${ORDER_STATUS_HANDOFF}" so the conversation goes to the team.`,
      };
    }
    return {
      found: true,
      orders,
      shareable,
      note: "Tell the customer only the status wording given here, in the conversation's language. Never mention a status that is not listed.",
    };
  }
  // Not answered, on a channel that proves nothing, for a number an owner-phone board could hold: the code
  // flow, the same whether the order exists, is someone else's or is missing (nothing tells which).
  if (codeProvable && opts.verify) {
    const v = await opts.verify(orderNumber).catch(() => ({ outcome: "off" as const, say: undefined }));
    if (v.outcome === "requested") {
      return {
        found: false, verification: "code_sent", say: v.say,
        note: "Reply with exactly the `say` line in the conversation's language and nothing else: nothing about the order, " +
          "and ask for nothing else. When the customer types the code, the conversation is verified for this order; then call this tool again with the order number.",
      };
    }
    if (v.outcome === "capped") return { found: false, refused: "verification_capped", handoff: ORDER_STATUS_HANDOFF, note: "No more codes can be sent now: hand over to the team." };
    // "off": the business does not verify by code. Nothing can prove the order is theirs, so the team answers it:
    // say so up front and ask for nothing (asking for a name or a number that will not be used is a dead end).
    return {
      found: false, refused: "verification_unavailable", handoff: ORDER_STATUS_HANDOFF,
      note: "The order cannot be confirmed as this customer's in this chat. Ask for nothing more; hand over to the team.",
    };
  }
  if (foreignSeen) return { found: false, refused: REFUSED_FOREIGN };
  if (skippedForNumber && !orderNumber) {
    return { found: false, needs: "order_number", note: "No order was found by the customer's phone. Ask the customer for the order number." };
  }
  return { found: false, note: "No order was found. Ask the customer to check the details, or hand over to a human agent." };
}

// ─── The API shape (the setup screen's contract) ─────────────

export interface OrderStatusApiConfig {
  boards: Array<{ boardId: string; lookupColumnId: string; match: FindMatch; statusColumnIds: string[]; groupColumnId?: string | null; ownerPhoneColumnId?: string | null }>;
  statuses: Array<{ boardId: string; columnId: string; label: string; wording: string; reveal: boolean }>;
  updatedAt?: string;
}

/** The stored config as the setup screen reads it. A label with no wording reads reveal:false (there is nothing to say). */
export function toApiConfig(cfg: OrderStatusConfig): OrderStatusApiConfig {
  const statuses: OrderStatusApiConfig["statuses"] = [];
  for (const b of cfg.boards) {
    for (const s of b.statusColumns) {
      for (const [label, l] of Object.entries(s.labels)) {
        statuses.push({ boardId: b.boardId, columnId: s.columnId, label, wording: l.text, reveal: !l.hide });
      }
    }
  }
  return {
    boards: cfg.boards.map((b) => ({
      boardId: b.boardId,
      lookupColumnId: b.lookupColumnId,
      match: b.match,
      statusColumnIds: b.statusColumns.map((s) => s.columnId),
      groupColumnId: b.groupColumnId ?? null,
      ownerPhoneColumnId: b.ownerPhoneColumnId ?? null,
    })),
    statuses,
    ...(cfg.updatedAt ? { updatedAt: cfg.updatedAt } : {}),
  };
}

/** The screen's body into the stored shape, validated. A status row for a column the board does not list is an error. */
export function fromApiConfig(body: unknown): Normalized {
  const src: any = body && typeof body === "object" ? body : null;
  if (!src || !Array.isArray(src.boards)) return { ok: false, errors: ["boards_required"] };
  const statuses: any[] = Array.isArray(src.statuses) ? src.statuses : [];
  const errors: string[] = [];
  const boards = src.boards.map((b: any, i: number) => {
    const ids: unknown[] = Array.isArray(b?.statusColumnIds) ? b.statusColumnIds : [];
    return {
      boardId: b?.boardId,
      lookupColumnId: b?.lookupColumnId,
      match: b?.match,
      groupColumnId: b?.groupColumnId,
      ownerPhoneColumnId: b?.ownerPhoneColumnId,
      statusColumns: ids.map((columnId) => ({ columnId, labels: {} as Record<string, unknown> })),
      _at: i,
    };
  });
  statuses.forEach((s: any, k: number) => {
    const board = boards.find((b: any) => String(b.boardId) === String(s?.boardId));
    const col = board?.statusColumns.find((c: any) => String(c.columnId) === String(s?.columnId));
    if (!col) { errors.push(`statuses[${k}].column_not_listed`); return; }
    const label = String(s?.label ?? "").trim();
    if (!label) { errors.push(`statuses[${k}].label_invalid`); return; }
    col.labels[label] = { text: typeof s?.wording === "string" ? s.wording : "", hide: s?.reveal !== true };
  });
  if (errors.length) return { ok: false, errors };
  return normalizeOrderStatusConfig({ boards: boards.map(({ _at, ...b }: any) => b) });
}

/** "boards[0].statusColumns[1].not_found" into its field and its reason. */
export function splitConfigError(e: string): { field: string; reason: string } {
  const m = /^(.*)\.([A-Za-z_]+)(?::.*)?$/.exec(e);
  if (m) return { field: m[1], reason: m[2] };
  const bare = e.split(":")[0];
  return { field: bare.replace(/_required$|^too_many_/, "") || "config", reason: bare };
}
