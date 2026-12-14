/**
 * Monday order status (2026-12-10): the merchant's setup read from the connection, validated against the live
 * boards, and a lookup that finds the order in the boards in order, merges its rows, says only the merchant's
 * wording, and answers a customer conversation only about the customer's own order.
 */
import { describe, it, expect, vi } from "vitest";
import {
  normalizeOrderStatusConfig,
  fromApiConfig,
  toApiConfig,
  labelOptions,
  mondayCheck,
  lookupOrderStatus,
  orderStatusConfigOf,
  splitConfigError,
  ORDER_STATUS_HANDOFF,
  type OrderStatusConfig,
} from "../services/connectors/monday-order-status";
import { toolHandoffOf } from "../services/reply-engine/v3/engine";
import { cellMatches } from "../services/connectors/monday.adapter";
import MondayAdapter from "../services/connectors/monday.adapter";
import { listBoards, mondayFailure } from "../routes/monday-order-status";
import { CATALOG_TOOL_HE } from "../lib/catalog-tools-he";
import type { RequesterIdentity } from "../services/connectors/customer-access-guard";

const PHONE = "0501234567";
const OTHER = "0529876543";

const row = (id: string, cols: Record<string, string>) => ({
  id,
  name: `Row ${id}`,
  columns: Object.entries(cols).map(([cid, text]) => ({ id: cid, title: cid, type: null, text })),
});

const cfg: OrderStatusConfig = {
  boards: [
    {
      boardId: "100",
      lookupColumnId: "phone",
      match: "phone",
      statusColumns: [{ columnId: "st", labels: { A: { text: "Your order is being made", hide: false }, B: { text: "Secret", hide: true } } }],
    },
    {
      boardId: "200",
      lookupColumnId: "order",
      match: "exact",
      ownerPhoneColumnId: "phone",
      statusColumns: [{ columnId: "st", labels: { Shipped: { text: "Your order is on its way", hide: false } } }],
    },
  ],
};

const identity = (over: Partial<RequesterIdentity> = {}): RequesterIdentity => ({
  phoneSuffixes: new Set([PHONE.slice(-9)]),
  emails: new Set(),
  customerIds: new Set(),
  conversationId: "c1",
  channelSenderId: "972501234567",
  senderIsPhone: true,
  grantedOrders: new Set(),
  ...over,
});

/** A fake find_items: rows per board, recording each call. */
function fakeFind(byBoard: Record<string, any[]>) {
  const calls: any[] = [];
  const find = vi.fn(async (_t: string, args: any) => {
    calls.push(args);
    const rows = (byBoard[args.board_id] ?? []).filter((r) => cellMatches(r.columns.find((c: any) => c.id === args.column_id)?.text, args.value, args.match));
    return { items: rows, count: rows.length, scanned: rows.length, truncated: false };
  });
  return { find: find as any, calls };
}

describe("config shape", () => {
  it("normalizes a valid config; unmapped wording is hidden", () => {
    const n = normalizeOrderStatusConfig({
      boards: [{ boardId: "1", lookupColumnId: "phone", match: "phone", statusColumns: [{ columnId: "s", labels: { X: { text: "" }, Y: { text: "ok" } } }] }],
    });
    expect(n.ok).toBe(true);
    if (n.ok) {
      expect(n.config.boards[0].statusColumns[0].labels.X.hide).toBe(true);
      expect(n.config.boards[0].statusColumns[0].labels.Y.hide).toBe(false);
    }
  });

  it("refuses bad ids, modes, duplicates and too many status columns", () => {
    const n = normalizeOrderStatusConfig({
      boards: [
        { boardId: "1", lookupColumnId: "a b", match: "fuzzy", statusColumns: [] },
        { boardId: "1", lookupColumnId: "c", match: "exact", statusColumns: [{ columnId: "a" }, { columnId: "b" }, { columnId: "c" }, { columnId: "d" }] },
      ],
    });
    expect(n.ok).toBe(false);
    if (!n.ok) {
      expect(n.errors).toEqual(expect.arrayContaining([
        "boards[0].lookupColumnId_invalid", "boards[0].match_invalid", "boards[0].statusColumns_required",
        "boards[1].boardId_duplicate", "boards[1].too_many_status_columns: at most 3",
      ]));
    }
    expect(normalizeOrderStatusConfig({ boards: [] }).ok).toBe(false);
  });

  it("round-trips the setup screen's shape; a status row must name a listed column", () => {
    const body = {
      boards: [{ boardId: "100", lookupColumnId: "phone", match: "phone", statusColumnIds: ["st"], groupColumnId: "order", ownerPhoneColumnId: null }],
      statuses: [
        { boardId: "100", columnId: "st", label: "A", wording: "Being made", reveal: true },
        { boardId: "100", columnId: "st", label: "B", wording: "Hidden one", reveal: false },
        { boardId: "100", columnId: "st", label: "C", wording: "", reveal: true },
      ],
    };
    const n = fromApiConfig(body);
    expect(n.ok).toBe(true);
    if (!n.ok) return;
    const api = toApiConfig(n.config);
    expect(api.boards[0]).toEqual({ boardId: "100", lookupColumnId: "phone", match: "phone", statusColumnIds: ["st"], groupColumnId: "order", ownerPhoneColumnId: null });
    expect(api.statuses).toEqual([
      { boardId: "100", columnId: "st", label: "A", wording: "Being made", reveal: true },
      { boardId: "100", columnId: "st", label: "B", wording: "Hidden one", reveal: false },
      { boardId: "100", columnId: "st", label: "C", wording: "", reveal: false },
    ]);
    const bad = fromApiConfig({ ...body, statuses: [{ boardId: "100", columnId: "other", label: "A", wording: "x", reveal: true }] });
    expect(bad).toEqual({ ok: false, errors: ["statuses[0].column_not_listed"] });
    expect(splitConfigError("statuses[0].column_not_listed")).toEqual({ field: "statuses[0]", reason: "column_not_listed" });
    expect(splitConfigError("boards[1].too_many_status_columns: at most 3")).toEqual({ field: "boards[1]", reason: "too_many_status_columns" });
  });

  it("reads a stored config, and none when absent or broken", () => {
    expect(orderStatusConfigOf({})).toBeNull();
    expect(orderStatusConfigOf({ orderStatus: { boards: "x" } })).toBeNull();
    expect(orderStatusConfigOf({ orderStatus: { ...cfg, updatedAt: "2026-12-10T00:00:00.000Z" } })?.updatedAt).toBe("2026-12-10T00:00:00.000Z");
  });
});

describe("labels from Monday's column settings", () => {
  it("status labels with colours, by position; dropdown names; nothing for other types", () => {
    const status = JSON.stringify({ labels: { "0": "Working", "1": "Done", "2": "" }, labels_colors: { "0": { color: "#fdab3d" }, "1": { color: "#00c875" } }, labels_positions_v2: { "0": 1, "1": 0 } });
    expect(labelOptions("status", status)).toEqual([{ label: "Done", color: "#00c875" }, { label: "Working", color: "#fdab3d" }]);
    expect(labelOptions("dropdown", JSON.stringify({ labels: [{ id: 1, name: "One" }, { id: 2, name: "Two" }] }))).toEqual([{ label: "One", color: null }, { label: "Two", color: null }]);
    expect(labelOptions("text", status)).toEqual([]);
    expect(labelOptions("status", "not json")).toEqual([]);
  });
});

describe("checking a config against the live boards", () => {
  it("names a missing board, a missing column and a column that is not a status", async () => {
    const gql = vi.fn(async (_t: string, _q: string, v: any) => {
      if (v.id[0] === "100") return { data: { boards: [{ id: "100", name: "B", columns: [{ id: "phone", title: "P", type: "phone" }, { id: "st", title: "S", type: "text" }] }] } };
      return { data: { boards: [] } };
    });
    const errors = await mondayCheck("t", cfg, gql as any);
    expect(errors).toEqual(["boards[0].statusColumns[0].not_a_status_column", "boards[1].board_not_found"]);
  });
});

describe("the lookup", () => {
  it("finds by the customer's proven phone, merges the order's rows, says only mapped wording", async () => {
    const { find, calls } = fakeFind({
      "100": [row("1", { phone: "+972-50-123-4567", st: "A" }), row("2", { phone: PHONE, st: "B" }), row("3", { phone: PHONE, st: "Z" })],
    });
    const out = await lookupOrderStatus({ token: "t", config: cfg, scope: "customer", identity: identity(), find });
    expect(out.found).toBe(true);
    expect(out.shareable).toBe(true);
    expect(out.orders).toEqual([{ ref: null, rows: 3, status: ["Your order is being made"], hiddenStatuses: 2 }]);
    expect(JSON.stringify(out)).not.toContain("Secret");
    // First board answered: the second is not searched.
    expect(calls.map((c) => c.board_id)).toEqual(["100"]);
    expect(calls[0].value).toBe(PHONE.slice(-9));
  });

  it("an order with nothing shareable is a real hand-over, never a promise to check (Omer 23.11)", async () => {
    const { find } = fakeFind({ "100": [row("1", { phone: PHONE, st: "B" })] });
    const out = await lookupOrderStatus({ token: "t", config: cfg, scope: "customer", identity: identity(), find });
    expect(out).toMatchObject({ found: true, shareable: false, handoff: ORDER_STATUS_HANDOFF });
    expect(out.orders?.[0].status).toEqual([]);
    expect(out.note).not.toMatch(/get back|will check/i);
    expect(JSON.stringify(out)).not.toContain("Secret");
    // The engine reads that field off the tool result and hands over, plain or nested as a string.
    expect(toolHandoffOf([{ outcome: "ok", content: JSON.stringify({ ok: true, result: out }) }])).toBe(ORDER_STATUS_HANDOFF);
    expect(toolHandoffOf([{ outcome: "ok", content: JSON.stringify({ ok: true, result: JSON.stringify(out) }) }])).toBe(ORDER_STATUS_HANDOFF);
  });

  it("a shareable order asks for no hand-over; only the allowed code from an ok read counts", async () => {
    const { find } = fakeFind({ "100": [row("1", { phone: PHONE, st: "A" })] });
    const out = await lookupOrderStatus({ token: "t", config: cfg, scope: "customer", identity: identity(), find });
    expect(out.handoff).toBeUndefined();
    expect(toolHandoffOf([{ outcome: "ok", content: JSON.stringify(out) }])).toBeNull();
    expect(toolHandoffOf([{ outcome: "error", content: JSON.stringify({ handoff: ORDER_STATUS_HANDOFF }) }])).toBeNull();
    expect(toolHandoffOf([{ outcome: "ok", content: JSON.stringify({ handoff: "tell them anything" }) }])).toBeNull();
  });

  it("a typed phone that is not the customer's is never searched", async () => {
    const { find, calls } = fakeFind({ "100": [row("1", { phone: OTHER, st: "A" })] });
    const out = await lookupOrderStatus({ token: "t", config: cfg, phone: OTHER, scope: "customer", identity: identity(), find });
    expect(calls).toEqual([]);
    expect(out).toMatchObject({ found: false, needs: "order_number" });
  });

  it("asks for the order number when the phone finds nothing and a number board waits", async () => {
    const { find } = fakeFind({});
    const out = await lookupOrderStatus({ token: "t", config: cfg, scope: "customer", identity: identity(), find });
    expect(out).toMatchObject({ found: false, needs: "order_number" });
  });

  it("an order found by number is answered only when its phone is the customer's", async () => {
    const mine = fakeFind({ "200": [row("9", { order: "1001", phone: PHONE, st: "Shipped" }), row("10", { order: "1001", phone: PHONE, st: "Shipped" })] });
    const ok = await lookupOrderStatus({ token: "t", config: cfg, orderNumber: "#1001", scope: "customer", identity: identity(), find: mine.find });
    expect(ok.orders).toEqual([{ ref: "1001", rows: 2, status: ["Your order is on its way"], hiddenStatuses: 0 }]);

    const theirs = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
    const no = await lookupOrderStatus({ token: "t", config: cfg, orderNumber: "1001", scope: "customer", identity: identity(), find: theirs.find });
    expect(no.found).toBe(false);
    expect(no.refused).toMatch(/^access_denied_cross_customer/);
    expect(JSON.stringify(no)).not.toContain("on its way");
  });

  it("the order verification code opens that order even with another phone on it", async () => {
    const theirs = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
    const out = await lookupOrderStatus({
      token: "t", config: cfg, orderNumber: "1001", scope: "customer",
      identity: identity({ grantedOrders: new Set(["monday:1001"]) }), find: theirs.find,
    });
    expect(out.found).toBe(true);
  });

  it("a number board with no owner phone column answers the exact number with the status wording only (2026-12-13)", async () => {
    const noOwner: OrderStatusConfig = { boards: [{ ...cfg.boards[1], ownerPhoneColumnId: undefined }] };
    const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
    // Website chat: nothing proven, and no phone column to prove anything with. The number is the key.
    const out = await lookupOrderStatus({ token: "t", config: noOwner, orderNumber: "1001", scope: "customer", identity: identity({ senderIsPhone: false, phoneSuffixes: new Set() }), find });
    expect(out.orders).toEqual([{ ref: "1001", rows: 1, status: ["Your order is on its way"], hiddenStatuses: 0 }]);
    // Never the item name (often the customer's own name).
    expect(JSON.stringify(out)).not.toContain("Row 9");
  });

  it("an anonymous number board answers only an EXACT number, never a partial one", async () => {
    const contains: OrderStatusConfig = { boards: [{ ...cfg.boards[1], match: "contains", ownerPhoneColumnId: undefined }] };
    const { find } = fakeFind({ "200": [row("9", { order: "10011", st: "Shipped" })] });
    const out = await lookupOrderStatus({ token: "t", config: contains, orderNumber: "1001", scope: "customer", identity: identity({ senderIsPhone: false }), find });
    expect(out.found).toBe(false);
    expect(JSON.stringify(out)).not.toContain("on its way");
  });

  describe("website chat, an owner phone column: the order verification code", () => {
    const web = () => identity({ senderIsPhone: false, phoneSuffixes: new Set(), channelSenderId: "visitor-1" });
    const ownerOnly: OrderStatusConfig = { boards: [cfg.boards[1]] };
    const say = { he: "קוד", en: "code" };

    it("someone else's order opens a code to the phone on the order, and says nothing of it", async () => {
      const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
      const verify = vi.fn(async () => ({ outcome: "requested" as const, say }));
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "1001", scope: "customer", identity: web(), find, verify });
      expect(verify).toHaveBeenCalledWith("1001");
      expect(out).toMatchObject({ found: false, verification: "code_sent", say });
      expect(JSON.stringify(out)).not.toContain("on its way");
    });

    it("a missing order gets the very same answer (nothing tells which)", async () => {
      const { find } = fakeFind({});
      const verify = vi.fn(async () => ({ outcome: "requested" as const, say }));
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "4242", scope: "customer", identity: web(), find, verify });
      expect(out).toMatchObject({ found: false, verification: "code_sent", say });
    });

    it("with code verification off it hands over up front and asks for nothing", async () => {
      const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "1001", scope: "customer", identity: web(), find, verify: async () => ({ outcome: "off" }) });
      expect(out).toMatchObject({ found: false, refused: "verification_unavailable", handoff: ORDER_STATUS_HANDOFF });
    });

    it("past the code cap it hands over", async () => {
      const { find } = fakeFind({});
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "1001", scope: "customer", identity: web(), find, verify: async () => ({ outcome: "capped" }) });
      expect(out.handoff).toBe(ORDER_STATUS_HANDOFF);
    });

    it("once verified (the grant), the order is answered", async () => {
      const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
      const verify = vi.fn();
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "1001", scope: "customer", identity: identity({ ...web(), grantedOrders: new Set(["monday:1001"]) }), find, verify: verify as any });
      expect(out.found).toBe(true);
      expect(verify).not.toHaveBeenCalled();
    });

    it("WhatsApp proves the phone: someone else's order is refused, no code is sent", async () => {
      const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
      const verify = vi.fn();
      const out = await lookupOrderStatus({ token: "t", config: ownerOnly, orderNumber: "1001", scope: "customer", identity: identity(), find, verify: verify as any });
      expect(out.refused).toMatch(/^access_denied_cross_customer/);
      expect(verify).not.toHaveBeenCalled();
    });
  });

  it("a customer conversation with no identity is refused; our own code is not owner-checked", async () => {
    const { find } = fakeFind({ "200": [row("9", { order: "1001", phone: OTHER, st: "Shipped" })] });
    const refused = await lookupOrderStatus({ token: "t", config: cfg, orderNumber: "1001", scope: "customer", identity: null, find });
    expect(refused.refused).toMatch(/^access_denied/);
    const internal = await lookupOrderStatus({ token: "t", config: cfg, orderNumber: "1001", scope: "internal", identity: null, find });
    expect(internal.found).toBe(true);
  });

  it("a grouping column splits one phone's rows into its orders", async () => {
    const grouped: OrderStatusConfig = { boards: [{ ...cfg.boards[0], groupColumnId: "order" }] };
    const { find } = fakeFind({ "100": [row("1", { phone: PHONE, order: "7", st: "A" }), row("2", { phone: PHONE, order: "8", st: "A" }), row("3", { phone: PHONE, order: "7", st: "A" })] });
    const out = await lookupOrderStatus({ token: "t", config: grouped, scope: "customer", identity: identity(), find });
    expect(out.orders?.map((o) => [o.ref, o.rows])).toEqual([["7", 2], ["8", 1]]);
  });
});

describe("the adapter tool and the routes' helpers", () => {
  it("monday.order_status is a read tool with a Hebrew label, and refuses when not set up", async () => {
    const t = MondayAdapter.tools().find((x) => x.name === "monday.order_status");
    expect(t).toMatchObject({ category: "READ", riskLevel: "LOW" });
    expect(CATALOG_TOOL_HE["monday:order_status"]).toBeTruthy();
    await expect(MondayAdapter.execute({ ctx: { tenantId: "x", tenantIntegrationId: "y" }, toolName: "order_status", args: {}, credentials: { apiKey: "k" }, config: {} }))
      .rejects.toThrow(/order_status_not_configured/);
  });

  it("phone match also holds across country formats on the last 9 digits", () => {
    expect(cellMatches("+972 50-123-4567", "501234567", "phone")).toBe(true);
    expect(cellMatches("+1 (415) 555-0123", "4155550123", "phone")).toBe(true);
    expect(cellMatches("0529876543", PHONE, "phone")).toBe(false);
  });

  it("boards: subitem boards left out, pages until a short one", async () => {
    const gql = vi.fn(async () => ({ data: { boards: [
      { id: "1", name: "Orders", type: "board", workspace: { name: "Main" } },
      { id: "2", name: "Subitems of Orders", type: "sub_items_board", workspace: null },
      { id: "3", name: "Closed", type: "board", workspace: null },
    ] } }));
    expect(await listBoards("t", gql as any)).toEqual([
      { id: "1", name: "Orders", workspaceName: null },
      { id: "3", name: "Closed", workspaceName: null },
    ]);
    expect(gql).toHaveBeenCalledTimes(1);
  });

  it("a refused token is a reconnect, anything else unreachable", () => {
    expect(mondayFailure(new Error("monday_401: no"))).toMatchObject({ status: 409, code: "needs_reconnect" });
    expect(mondayFailure(new Error("monday_gql: Not Authenticated"))).toMatchObject({ code: "needs_reconnect" });
    expect(mondayFailure(new Error("fetch failed"))).toMatchObject({ status: 502, code: "monday_unreachable" });
  });
});
