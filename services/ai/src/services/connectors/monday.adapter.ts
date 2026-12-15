/**
 * Monday.com adapter - production-grade.
 *
 * Auth: Monday OAuth 2.1 (Authorization Code + PKCE, 2026-12-11). The access
 * token expires (about a day) and comes with a rotating, single-use refresh
 * token; the framework refreshes it before use. Older OAuth 2.0 connections
 * carry a non-expiring token and no refresh token, and keep working as is.
 * A personal API token works too (POST /connectors/monday/connect with
 * credentials.accessToken, or apiKey): Monday takes either as Authorization.
 *
 * Setup:
 *   - Tenant connects via OAuth → we list boards for selection.
 *   - Optionally pin one default board id in `config.defaultBoardId`.
 *
 * Tools (top patterns from Monday automation use-cases):
 *   - monday.list_boards       - admin selector + AI discovery
 *   - monday.list_items        - items on a board (paginated)
 *   - monday.get_item          - full item detail
 *   - monday.create_item       - new item on a board
 *   - monday.update_item_column - patch one column on an item
 *   - monday.add_item_update   - add a comment/update on an item
 *   - monday.find_items        - items whose column matches a value (exact / phone / contains), 2026-12-09
 *   - monday.order_status      - the customer's order status from the merchant's own setup
 *                                (config.orderStatus, monday-order-status.ts), only in the merchant's wording, 2026-12-10
 *
 * API: GraphQL - single endpoint at https://api.monday.com/v2.
 */

import {
  registerAdapter,
  type ProviderAdapter,
  type ToolDefinition,
} from "./integration-framework";
import { prisma } from "@chatcenter/shared";
import { lookupOrderStatus, orderStatusConfigOf } from "./monday-order-status";
import { resolveRequesterIdentity } from "./customer-access-guard";

const MONDAY_GQL = "https://api.monday.com/v2";
/** OAuth 2.1 token endpoint: the code exchange and the refresh grant. The OAuth 2.0 one (oauth2/token) refuses 2.1 codes. */
export const MONDAY_TOKEN = "https://auth.monday.com/oauth_ms/oauth/token";

/**
 * The Authorization value for stored credentials. An OAuth 2.1 token (it has a refresh token) is sent as Bearer, as
 * Monday documents; a personal API token or an OAuth 2.0 token is sent bare, as it always was.
 */
export function mondayAuthToken(creds: Record<string, any> | null | undefined): string | null {
  const t = creds?.accessToken || creds?.apiKey || creds?.token || null;
  if (!t || typeof t !== "string") return null;
  return creds?.refreshToken && creds?.accessToken === t ? `Bearer ${t}` : t;
}

/** The token request Monday expects (JSON). A refusal keeps Monday's own reason, never a token. */
export async function mondayTokenRequest(body: Record<string, string>): Promise<any> {
  const res = await fetch(MONDAY_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let reason = "";
    try { const j = JSON.parse(text); reason = [j.error, j.error_description].filter(Boolean).join(": "); } catch { /* not JSON */ }
    throw new Error(`monday_token_${res.status}${reason ? `: ${String(reason).slice(0, 200)}` : ""}`);
  }
  return res.json();
}

const TOOLS: ToolDefinition[] = [
  {
    name: "monday.list_boards",
    description: "List Monday.com boards visible to the connected user.",
    whenToUse: "Admin selecting a board, or AI discovering available boards.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Default 25, max 200." },
      },
    },
  },
  {
    name: "monday.list_items",
    description: "List items on a board (paginated).",
    whenToUse: "Finding existing items by board context.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        board_id: { type: "string", description: "Board id. Falls back to config.defaultBoardId." },
        limit: { type: "number", description: "Default 25, max 100." },
        cursor: { type: "string", description: "Pagination cursor returned by a previous call." },
      },
    },
  },
  {
    name: "monday.get_item",
    description: "Get one Monday item with all its column values.",
    whenToUse: "You have an item id and need full detail.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string" },
      },
      required: ["item_id"],
    },
  },
  {
    name: "monday.create_item",
    description: "Create a new item on a Monday board.",
    whenToUse: "Recording a new lead/ticket/task in Monday from a conversation.",
    category: "WRITE",
    riskLevel: "MEDIUM",
    parameters: {
      type: "object",
      properties: {
        board_id: { type: "string", description: "Board id. Falls back to config.defaultBoardId." },
        item_name: { type: "string" },
        column_values: { type: "object", description: "Map of column id → value (Monday's strict shapes apply)." },
        group_id: { type: "string", description: "Optional group to drop the item into." },
      },
      required: ["item_name"],
    },
  },
  {
    name: "monday.update_item_column",
    description: "Update one column on a Monday item.",
    whenToUse: "Changing status / owner / dates on a known item.",
    category: "WRITE",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        board_id: { type: "string" },
        item_id: { type: "string" },
        column_id: { type: "string" },
        value: { description: "New value (Monday accepts JSON strings for complex columns)." },
      },
      required: ["board_id", "item_id", "column_id", "value"],
    },
  },
  {
    name: "monday.add_item_update",
    description: "Add a comment/update to a Monday item.",
    whenToUse: "Recording a customer interaction or ops note on the item.",
    category: "WRITE",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string" },
        body: { type: "string", description: "Update text (HTML allowed)." },
      },
      required: ["item_id", "body"],
    },
  },
  {
    name: "monday.describe_fields",
    description: "Return the column schema for the leads or contacts board.",
    whenToUse: "Powering the audience builder's filter-field picker for Monday tenants. Reads `config.leadsBoardId` / `config.contactsBoardId` to know which board's columns are the schema.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        object: { type: "string", enum: ["leads", "contacts"], description: "Whose board to describe." },
        board_id: { type: "string", description: "Override - defaults to leadsBoardId/contactsBoardId from config." },
      },
      required: ["object"],
    },
  },
  {
    name: "monday.search_with_criteria",
    description: "Search items on the leads/contacts board by structured column rules.",
    whenToUse: "Resolving a broadcast audience by board column values. The audience resolver builds the column_rules array from generic rules in `crm.ts`.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        object: { type: "string", enum: ["leads", "contacts"] },
        board_id: { type: "string", description: "Override - defaults to config.leadsBoardId/contactsBoardId." },
        column_rules: {
          type: "array",
          description: "Array of {column_id, compare_value, operator?} matching Monday's items_page_by_column_values input.",
        },
        limit: { type: "number", description: "Default 200, max 500." },
      },
      required: ["object"],
    },
  },
  {
    name: "monday.find_items",
    description:
      "Find items on one or more Monday boards whose column matches a value: exact, phone (any format: 05X, +972 5X, 9725X) or contains. " +
      "Returns the matching rows with their column titles and text, one row per item (several rows can belong to one order).",
    whenToUse:
      "Looking up a record a customer asks about (for example an order) by a known key: the conversation's phone, or a number the customer gave. " +
      "Use the board and column ids from your instructions.",
    whenNotToUse:
      "PRIVACY: share what a row holds ONLY when it belongs to the person you are talking to: its phone matches the conversation's phone, " +
      "or the identity was verified by the order-verification code flow where it exists. A row found by a number or phone the customer typed, " +
      "that does not match them, is someone else's: say nothing of it (not even that it exists), ask for verification or hand over. " +
      "Never invent board or column ids. Not for changing anything in Monday.",
    sideEffects: "None (read only).",
    idempotencyNotes: "Read only, safe to retry.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        board_id: { type: "string", description: "The board to search. Or board_ids." },
        board_ids: { type: "array", items: { type: "string" }, description: "Up to 3 boards, searched in this order." },
        column_id: { type: "string", description: "The column to match on." },
        value: { type: "string", description: "The value to match." },
        match: { type: "string", enum: ["exact", "phone", "contains"], description: "Default exact." },
        columns: { type: "array", items: { type: "string" }, description: "Only these column ids in each row (default: all)." },
        limit: { type: "number", description: "Rows to return. Default 25, max 100." },
      },
      required: ["column_id", "value"],
    },
  },
  {
    name: "monday.order_status",
    description:
      "The status of the customer's order, from the boards the business set up for order status. " +
      "Searches by the customer's own phone, or by an order number the customer gave, and answers only with the business's own status wording.",
    whenToUse:
      "The customer asks where their order is or what its status is. Call it with no arguments first (it uses the customer's phone); " +
      "if it answers needs: order_number, ask the customer for the order number and call it again with order_number. " +
      "It needs nothing else: never ask for a name, an email or a phone for it.",
    whenNotToUse:
      "Never tell the customer a status that is not in the result's status list, and never guess one. When the result is refused or not shareable, " +
      "follow its note. Not for changing anything in Monday.",
    sideEffects: "None (read only).",
    idempotencyNotes: "Read only, safe to retry.",
    category: "READ",
    riskLevel: "LOW",
    parameters: {
      type: "object",
      properties: {
        order_number: { type: "string", description: "The order number exactly as the customer gave it. Never invent one." },
        phone: { type: "string", description: "Only a phone the customer gave for their own order; it counts only when it is a phone already proven for this conversation." },
      },
    },
  },
];

// ─── find_items ──────────────────────────────────────────────

export type FindMatch = "exact" | "phone" | "contains";
export const FIND_SCAN_CAP = 2000;
const PAGE = 500;
const MAX_BOARDS = 3;

/** A phone as national digits: no +, spaces or signs; 00 dropped; 972X becomes 0X. "" when no digits. */
export function nationalPhone(raw: unknown): string {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("972")) d = `0${d.slice(3)}`;
  return d;
}

/** Does a column's text match the value, by the chosen rule? */
export function cellMatches(text: unknown, value: string, match: FindMatch): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (match === "phone") {
    const want = nationalPhone(value);
    // A phone cell may hold more than one number.
    // Equal as national digits, or (both 9+ digits) on the last 9, so another country's format still matches.
    return want.length >= 7 && t.split(/[,;\/]/).some((part) => {
      const got = nationalPhone(part);
      return got === want || (got.length >= 9 && want.length >= 9 && got.slice(-9) === want.slice(-9));
    });
  }
  if (match === "contains") return t.toLowerCase().includes(value.trim().toLowerCase());
  return t.toLowerCase() === value.trim().toLowerCase();
}

interface RawItem { id: string; name: string; group?: { title?: string } | null; column_values: Array<{ id: string; text: string | null; type?: string }> }

export async function findItems(token: string, args: any, gql: typeof mondayGql = mondayGql) {
  const boardIds: string[] = (Array.isArray(args.board_ids) && args.board_ids.length ? args.board_ids : args.board_id ? [args.board_id] : [])
    .map((b: unknown) => String(b).trim()).filter(Boolean);
  if (!boardIds.length) throw new Error("board_id_required");
  if (boardIds.length > MAX_BOARDS) throw new Error(`too_many_boards: at most ${MAX_BOARDS}`);
  const columnId = String(args.column_id ?? "").trim();
  const value = String(args.value ?? "").trim();
  if (!columnId) throw new Error("column_id_required");
  if (!value) throw new Error("value_required");
  const match: FindMatch = args.match === "phone" || args.match === "contains" ? args.match : "exact";
  if (match === "phone" && nationalPhone(value).length < 7) throw new Error("value_not_a_phone");
  const limit = Math.max(1, Math.min(100, Number(args.limit ?? 25) || 25));
  const wanted: string[] | null = Array.isArray(args.columns) && args.columns.length ? args.columns.map((c: unknown) => String(c)) : null;

  const rows: any[] = [];
  let scanned = 0;
  let truncated = false;
  for (const boardId of boardIds) {
    if (rows.length >= limit) break;
    // The board's columns: the titles for every row, and an honest error for a wrong id (never an empty result).
    const meta: any = await gql(token, `query($id: [ID!]!) { boards(ids: $id) { id name columns { id title type } } }`, { id: [boardId] });
    const board = meta.data?.boards?.[0];
    if (!board) throw new Error(`board_not_found:${boardId}`);
    const cols: Array<{ id: string; title: string; type: string }> = board.columns || [];
    const byId = new Map(cols.map((c) => [c.id, c]));
    if (!byId.has(columnId)) throw new Error(`column_not_found:${columnId} on board ${boardId}`);
    for (const c of wanted ?? []) if (!byId.has(c)) throw new Error(`column_not_found:${c} on board ${boardId}`);
    const fetchIds = wanted ? Array.from(new Set([...wanted, columnId])) : null;
    const itemFields = `items { id name group { title } column_values${fetchIds ? "(ids: $cols)" : ""} { id text type } }`;
    const colsVar = fetchIds ? ", $cols: [String!]" : "";
    const vars = (extra: Record<string, unknown>) => ({ ...extra, ...(fetchIds ? { cols: fetchIds } : {}) });

    const hits = (items: RawItem[]) => items.filter((it) => cellMatches(it.column_values.find((v) => v.id === columnId)?.text, value, match));
    const take = (items: RawItem[]) => {
      for (const it of items) {
        if (rows.length >= limit) return;
        rows.push({
          id: it.id,
          name: it.name,
          board_id: board.id,
          board_name: board.name,
          group: it.group?.title ?? null,
          columns: it.column_values
            .filter((v) => !wanted || wanted.includes(v.id))
            .map((v) => ({ id: v.id, title: byId.get(v.id)?.title ?? v.id, type: byId.get(v.id)?.type ?? v.type ?? null, text: v.text ?? "" })),
        });
      }
    };

    // 1. Monday's own filter (exact, or the phone's last 7 digits as a partial number), confirmed in code.
    let found: RawItem[] = [];
    if (match !== "contains") {
      const probe = match === "phone" ? nationalPhone(value).slice(-7) : value;
      try {
        const r: any = await gql(
          token,
          `query($board: ID!, $columns: [ItemsPageByColumnValuesQuery!]!, $limit: Int!${colsVar}) { items_page_by_column_values(board_id: $board, columns: $columns, limit: $limit) { ${itemFields} } }`,
          vars({ board: boardId, columns: [{ column_id: columnId, column_values: [probe] }], limit: PAGE }),
        );
        const items: RawItem[] = r.data?.items_page_by_column_values?.items || [];
        scanned += items.length;
        found = hits(items);
      } catch (err: any) {
        if (/COMPLEXITY|rate|429/i.test(String(err?.message))) throw err;
        found = [];
      }
    }
    // 2. Nothing (or contains): page the board and filter in code, at most FIND_SCAN_CAP items.
    if (!found.length) {
      let cursor: string | null = null;
      let seen = 0;
      do {
        const r: any = cursor
          ? await gql(token, `query($cursor: String!, $limit: Int!${colsVar}) { next_items_page(cursor: $cursor, limit: $limit) { cursor ${itemFields} } }`, vars({ cursor, limit: PAGE }))
          : await gql(token, `query($id: [ID!]!, $limit: Int!${colsVar}) { boards(ids: $id) { items_page(limit: $limit) { cursor ${itemFields} } } }`, vars({ id: [boardId], limit: PAGE }));
        const page: any = cursor ? r.data?.next_items_page : r.data?.boards?.[0]?.items_page;
        const items: RawItem[] = page?.items || [];
        seen += items.length;
        scanned += items.length;
        found.push(...hits(items));
        cursor = page?.cursor || null;
        if (cursor && seen >= FIND_SCAN_CAP) { truncated = true; break; }
      } while (cursor && found.length < limit);
    }
    take(found);
  }
  return { items: rows, count: rows.length, scanned, truncated };
}

const MondayAdapter: ProviderAdapter = {
  slug: "monday",
  tools: () => TOOLS,
  // A customer conversation may only ask its order status (2026-12-14): every other tool reads or writes any row
  // of the board, so it runs only for our own code and the team (copilot, automations).
  customerTools: ["order_status"],

  async refreshTokens(creds) {
    const clientId = process.env.MONDAY_CLIENT_ID;
    const clientSecret = process.env.MONDAY_CLIENT_SECRET;
    if (!clientId || !clientSecret) throw new Error("MONDAY_CLIENT_ID/SECRET not configured");
    if (!creds.refreshToken) throw new Error("no_refresh_token");
    const j: any = await mondayTokenRequest({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: creds.refreshToken,
    });
    return {
      accessToken: j.access_token,
      refreshToken: j.refresh_token || creds.refreshToken,
      expiresAt: j.expires_in ? new Date(Date.now() + j.expires_in * 1000) : undefined,
      scope: j.scope,
    };
  },

  /**
   * The token is real (2026-12-09): one boards query. Both connect routes ask this before storing anything, so a wrong
   * personal token is a 400/422, never a CONNECTED that fails on the first customer. The token is never logged.
   */
  async validate({ credentials }) {
    const token = mondayAuthToken(credentials);
    if (!token) return { ok: false, code: "CREDENTIALS_MISSING", error: "No Monday API token was given." };
    try {
      // boards, not me: an OAuth 2.1 token reads `me` only with a scope we do not ask for (dev 12.12).
      const r: any = await mondayGql(token, "query { boards(limit: 1) { id } }");
      return Array.isArray(r?.data?.boards) ? { ok: true } : { ok: false, code: "CREDENTIALS_INVALID", error: "Monday did not accept the token." };
    } catch (err: any) {
      const m = String(err?.message ?? "");
      return /monday_(401|403)|unauthori[sz]ed|not authenticated|invalid.*token/i.test(m)
        ? { ok: false, code: "CREDENTIALS_INVALID", error: "Monday did not accept the token." }
        : { ok: false, code: "CONNECTION_FAILED", error: "Monday did not answer as expected." };
    }
  },

  async execute({ ctx, toolName, args, credentials, config }) {
    // An OAuth token, or a personal API token saved as apiKey.
    const token = mondayAuthToken(credentials);
    if (!token) throw new Error("no_access_token");
    const defaultBoardId = config.defaultBoardId || config.boardId;
    const boardId = args.board_id || defaultBoardId;

    switch (toolName) {
      case "list_boards": {
        const limit = Math.min(200, Number(args.limit ?? 25));
        const r: any = await mondayGql(token, `query($limit: Int!) { boards(limit: $limit) { id name description state } }`, { limit });
        return r.data?.boards || [];
      }
      case "list_items": {
        if (!boardId) throw new Error("board_id_required");
        const limit = Math.min(100, Number(args.limit ?? 25));
        const cursor = args.cursor ? String(args.cursor) : null;
        const q = `query($id: [ID!]!, $limit: Int!, $cursor: String) {
          boards(ids: $id) {
            items_page(limit: $limit, cursor: $cursor) {
              cursor
              items { id name state column_values { id text value } }
            }
          }
        }`;
        const r: any = await mondayGql(token, q, { id: [String(boardId)], limit, cursor });
        const page = r.data?.boards?.[0]?.items_page;
        return { items: page?.items || [], cursor: page?.cursor };
      }
      case "get_item": {
        const q = `query($id: [ID!]!) {
          items(ids: $id) {
            id name state board { id name }
            column_values { id text value type }
            updates(limit: 5) { id body created_at }
          }
        }`;
        const r: any = await mondayGql(token, q, { id: [String(args.item_id)] });
        return r.data?.items?.[0] || null;
      }
      case "create_item": {
        if (!boardId) throw new Error("board_id_required");
        const q = `mutation($boardId: ID!, $itemName: String!, $columnValues: JSON, $groupId: String) {
          create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues, group_id: $groupId) {
            id name
          }
        }`;
        const r: any = await mondayGql(token, q, {
          boardId: String(boardId),
          itemName: String(args.item_name),
          columnValues: args.column_values ? JSON.stringify(args.column_values) : undefined,
          groupId: args.group_id || undefined,
        });
        return r.data?.create_item;
      }
      case "update_item_column": {
        const q = `mutation($boardId: ID!, $itemId: ID!, $columnId: String!, $value: JSON!) {
          change_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $value) { id }
        }`;
        const r: any = await mondayGql(token, q, {
          boardId: String(args.board_id),
          itemId: String(args.item_id),
          columnId: String(args.column_id),
          value: typeof args.value === "string" ? JSON.stringify(args.value) : JSON.stringify(args.value),
        });
        return r.data?.change_column_value;
      }
      case "add_item_update": {
        const q = `mutation($itemId: ID!, $body: String!) {
          create_update(item_id: $itemId, body: $body) { id created_at }
        }`;
        const r: any = await mondayGql(token, q, { itemId: String(args.item_id), body: String(args.body) });
        return r.data?.create_update;
      }
      case "describe_fields": {
        // Pick the operator-configured board for the requested object,
        // otherwise fall back to defaultBoardId. The audience builder
        // surfaces this as "Lead schema (board: <name>)" so the operator
        // knows where the fields come from.
        const obj = String(args.object || "leads").toLowerCase();
        const cfgBoard = obj === "contacts"
          ? (config.contactsBoardId || config.leadsBoardId)
          : (config.leadsBoardId || config.contactsBoardId);
        const target = args.board_id || cfgBoard || defaultBoardId;
        if (!target) throw new Error("no_board_configured: set config.leadsBoardId / config.contactsBoardId on the integration");
        const q = `query($id: [ID!]!) {
          boards(ids: $id) {
            id name
            columns { id title type settings_str }
          }
        }`;
        const r: any = await mondayGql(token, q, { id: [String(target)] });
        const board = r.data?.boards?.[0];
        if (!board) return { board: null, columns: [] };
        return {
          board: { id: board.id, name: board.name },
          columns: board.columns || [],
        };
      }
      case "search_with_criteria": {
        const obj = String(args.object || "leads").toLowerCase();
        const cfgBoard = obj === "contacts"
          ? (config.contactsBoardId || config.leadsBoardId)
          : (config.leadsBoardId || config.contactsBoardId);
        const target = args.board_id || cfgBoard || defaultBoardId;
        if (!target) throw new Error("no_board_configured: set config.leadsBoardId / config.contactsBoardId on the integration");
        const limit = Math.min(500, Number(args.limit ?? 200));
        const rules = Array.isArray(args.column_rules) ? args.column_rules : [];
        if (rules.length === 0) {
          // No column rules - fall back to listing the board's items.
          const q = `query($id: [ID!]!, $limit: Int!) {
            boards(ids: $id) {
              items_page(limit: $limit) {
                items { id name column_values { id text value } }
              }
            }
          }`;
          const r: any = await mondayGql(token, q, { id: [String(target)], limit });
          return r.data?.boards?.[0]?.items_page?.items || [];
        }
        // Use items_page_by_column_values for filtered queries.
        const q = `query($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!]!, $limit: Int!) {
          items_page_by_column_values(board_id: $boardId, columns: $columns, limit: $limit) {
            items { id name column_values { id text value } }
          }
        }`;
        const r: any = await mondayGql(token, q, {
          boardId: String(target),
          columns: rules.map((cr: any) => ({
            column_id: String(cr.column_id),
            column_values: Array.isArray(cr.values) ? cr.values.map(String) : [String(cr.compare_value ?? "")],
          })),
          limit,
        });
        return r.data?.items_page_by_column_values?.items || [];
      }
      case "find_items":
        return findItems(String(token), args);
      case "order_status": {
        const cfg = orderStatusConfigOf(config);
        if (!cfg) throw new Error("order_status_not_configured: the business has not set up order status in its Monday connection");
        // A conversation's read is the customer's unless our own code says otherwise: fail toward less access.
        const scope = ctx.accessScope === "internal" || !ctx.conversationId ? "internal" : "customer";
        const identity = scope === "customer" ? await resolveRequesterIdentity(ctx.tenantId, ctx.conversationId!) : null;
        return lookupOrderStatus({
          token: String(token),
          config: cfg,
          orderNumber: args.order_number == null ? null : String(args.order_number),
          phone: args.phone == null ? null : String(args.phone),
          scope,
          identity,
          verify: scope === "customer" ? (ref) => startMondayOrderVerification(ctx.tenantId, ctx.conversationId!, ref) : undefined,
        });
      }
      default:
        throw new Error(`unknown_monday_tool:${toolName}`);
    }
  },
};

/**
 * The order verification code flow for a Monday order (provider "monday"), when the conversation's AI employee
 * verifies orders by code (the same setting as store orders). Loaded lazily: the verification service reaches
 * the adapters through the integration framework.
 */
async function startMondayOrderVerification(tenantId: string, conversationId: string, ref: string) {
  const ov = await import("../order-verification.service");
  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId },
    select: { assignedAiAgentId: true, customerExternalId: true },
  });
  if (!conv) return { outcome: "off" as const };
  const agents = await prisma.aIAgent.findMany({
    where: conv.assignedAiAgentId ? { id: conv.assignedAiAgentId, tenantId } : { tenantId, status: "ACTIVE" as any },
    select: { interactiveMessages: true },
  });
  if (!agents.some((a) => ov.readOrderVerification(a.interactiveMessages).enabled)) return { outcome: "off" as const };
  const lang = await prisma.tenant.findUnique({ where: { id: tenantId }, select: { defaultLocale: true } }).catch(() => null);
  const locale = String(lang?.defaultLocale ?? "").toLowerCase().startsWith("he") ? "he" as const : "en" as const;
  const outcome = await ov.startOrderVerification({ tenantId, conversationId, provider: "monday", ref, locale, channelSenderId: conv.customerExternalId ?? null });
  return { outcome, say: ov.ORDER_VERIFY_LINES.sent };
}

export async function mondayGql(token: string, query: string, variables?: any): Promise<any> {
  const res = await fetch(MONDAY_GQL, {
    method: "POST",
    headers: {
      Authorization: token,
      "Content-Type": "application/json",
      "API-Version": "2024-10",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`monday_${res.status}: ${text.slice(0, 240)}`);
  }
  const j: any = await res.json();
  if (j.errors?.length) {
    throw new Error(`monday_gql: ${j.errors.map((e: any) => e.message).join("; ").slice(0, 240)}`);
  }
  return j;
}

// Setup helper used by the admin route to populate the board selector.
export async function mondayListBoards(token: string): Promise<Array<{ id: string; name: string }>> {
  const r = await mondayGql(token, `query { boards(limit: 200) { id name } }`);
  return (r.data?.boards || []).map((b: any) => ({ id: b.id, name: b.name }));
}

registerAdapter(MondayAdapter);
export default MondayAdapter;
