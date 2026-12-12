/**
 * monday.find_items (item 6, 2026-12-09): generic lookup by a column value, phone matched in code, Monday's own
 * filter first, a capped board scan as the fallback, honest errors, and a token check before anything is stored.
 */
import { describe, it, expect, vi } from "vitest";
import { findItems, nationalPhone, cellMatches, FIND_SCAN_CAP } from "../services/connectors/monday.adapter";
import MondayAdapter from "../services/connectors/monday.adapter";
import { CATALOG_TOOL_HE } from "../lib/catalog-tools-he";

const COLS = [
  { id: "name", title: "Name", type: "name" },
  { id: "phone", title: "Mobile", type: "phone" },
  { id: "order", title: "Order", type: "text" },
  { id: "status", title: "Status", type: "status" },
  { id: "manager", title: "Manager", type: "people" },
];
const item = (id: string, phone: string, order: string, status = "In production") => ({
  id, name: `Item ${id}`, group: { title: "In process" },
  column_values: [
    { id: "phone", text: phone, type: "phone" },
    { id: "order", text: order, type: "text" },
    { id: "status", text: status, type: "status" },
    { id: "manager", text: "Staff", type: "people" },
  ],
});

/** A fake Monday: boards by id, the server filter returning `byColumn`, the board pages returning `pages`. */
function fakeMonday(o: { boards?: Record<string, any>; byColumn?: any[] | Error; pages?: any[][] }) {
  const calls: Array<{ q: string; v: any }> = [];
  const gql = vi.fn(async (_t: string, q: string, v: any) => {
    calls.push({ q, v });
    if (q.includes("columns { id title type }")) {
      const b = (o.boards ?? { b1: { id: "b1", name: "In process", columns: COLS } })[v.id[0]];
      return { data: { boards: b ? [b] : [] } };
    }
    if (q.includes("items_page_by_column_values")) {
      if (o.byColumn instanceof Error) throw o.byColumn;
      return { data: { items_page_by_column_values: { items: o.byColumn ?? [] } } };
    }
    const pages = o.pages ?? [[]];
    const n = q.includes("next_items_page") ? Number(v.cursor) : 0;
    const page = { cursor: n + 1 < pages.length ? String(n + 1) : null, items: pages[n] ?? [] };
    return q.includes("next_items_page") ? { data: { next_items_page: page } } : { data: { boards: [{ items_page: page }] } };
  });
  return { gql: gql as any, calls };
}

describe("phone matching in code", () => {
  it("05X, +972 5X, 9725X and 00972 are the same number", () => {
    for (const p of ["054-123-4567", "+972 54 123 4567", "972541234567", "00972541234567", "(054) 1234567"]) expect(nationalPhone(p)).toBe("0541234567");
    expect(cellMatches("+972 54 123 4567", "0541234567", "phone")).toBe(true);
    expect(cellMatches("+972 54 123 4568", "0541234567", "phone")).toBe(false);
    expect(cellMatches("050 000 0000, +972541234567", "054-1234567", "phone")).toBe(true);
  });
  it("exact and contains ignore case and spaces at the ends", () => {
    expect(cellMatches(" A-1001 ", "a-1001", "exact")).toBe(true);
    expect(cellMatches("A-10012", "A-1001", "exact")).toBe(false);
    expect(cellMatches("Blue hoodie L", "hoodie", "contains")).toBe(true);
  });
});

describe("find_items", () => {
  it("phone: Monday's filter gets the last 7 digits, the rows are confirmed in code, all rows of one order come back", async () => {
    const { gql, calls } = fakeMonday({ byColumn: [item("1", "+972 54 123 4567", "A1"), item("2", "+972 54 123 4567", "A1"), item("3", "+972 52 123 4567", "B9")] });
    const r = await findItems("tok", { board_id: "b1", column_id: "phone", value: "054-1234567", match: "phone" }, gql);
    expect(r.items.map((i: any) => i.id)).toEqual(["1", "2"]);
    const probe = calls.find((c) => c.q.includes("items_page_by_column_values"))!;
    expect(probe.v.columns).toEqual([{ column_id: "phone", column_values: ["1234567"] }]);
    expect(r.items[0]).toMatchObject({ board_id: "b1", board_name: "In process", group: "In process" });
    expect(r.items[0].columns.find((c: any) => c.id === "status")).toEqual({ id: "status", title: "Status", type: "status", text: "In production" });
  });

  it("columns narrows each row to those ids (the match column is read but not returned)", async () => {
    const { gql, calls } = fakeMonday({ byColumn: [item("1", "0541234567", "A1")] });
    const r = await findItems("tok", { board_id: "b1", column_id: "phone", value: "0541234567", match: "phone", columns: ["order", "status"] }, gql);
    expect(r.items[0].columns.map((c: any) => c.id)).toEqual(["order", "status"]);
    expect(calls.find((c) => c.q.includes("items_page_by_column_values"))!.v.cols.sort()).toEqual(["order", "phone", "status"]);
  });

  it("nothing from Monday's filter (or it fails): the board is scanned and filtered in code", async () => {
    for (const byColumn of [[], new Error("monday_gql: unsupported")]) {
      const { gql } = fakeMonday({ byColumn, pages: [[item("1", "0541234567", "A1")], [item("2", "0549999999", "A2")]] });
      const r = await findItems("tok", { board_id: "b1", column_id: "order", value: "a2" }, gql);
      expect(r.items.map((i: any) => i.id)).toEqual(["2"]);
      expect(r.scanned).toBeGreaterThanOrEqual(2);
    }
  });

  it("contains always scans; the scan stops at the cap and says so", async () => {
    const pages = Array.from({ length: 6 }, (_, p) => Array.from({ length: 500 }, (_, i) => item(`${p}-${i}`, "0500000000", `X${p}${i}`)));
    const { gql, calls } = fakeMonday({ pages });
    const r = await findItems("tok", { board_id: "b1", column_id: "order", value: "nomatch", match: "contains" }, gql);
    expect(calls.some((c) => c.q.includes("items_page_by_column_values"))).toBe(false);
    expect(r).toMatchObject({ count: 0, scanned: FIND_SCAN_CAP, truncated: true });
  });

  it("several boards in order (in process, then closed), up to the limit", async () => {
    const boards = { b1: { id: "b1", name: "In process", columns: COLS }, b2: { id: "b2", name: "Closed", columns: COLS } };
    const { gql } = fakeMonday({ boards, byColumn: [item("1", "0541234567", "A1")] });
    const r = await findItems("tok", { board_ids: ["b1", "b2"], column_id: "phone", value: "0541234567", match: "phone" }, gql);
    expect(r.items.map((i: any) => i.board_id)).toEqual(["b1", "b2"]);
    const one = await findItems("tok", { board_ids: ["b1", "b2"], column_id: "phone", value: "0541234567", match: "phone", limit: 1 }, gql);
    expect(one.items).toHaveLength(1);
  });

  it("a wrong board or column is an error, never an empty answer", async () => {
    const { gql } = fakeMonday({});
    await expect(findItems("tok", { board_id: "nope", column_id: "phone", value: "1" }, gql)).rejects.toThrow("board_not_found:nope");
    await expect(findItems("tok", { board_id: "b1", column_id: "zzz", value: "1" }, gql)).rejects.toThrow("column_not_found:zzz");
    await expect(findItems("tok", { board_id: "b1", column_id: "phone", value: "1", columns: ["ghost"] }, gql)).rejects.toThrow("column_not_found:ghost");
    await expect(findItems("tok", { board_id: "b1", column_id: "phone", value: "12", match: "phone" }, gql)).rejects.toThrow("value_not_a_phone");
    await expect(findItems("tok", { column_id: "phone", value: "1" }, gql)).rejects.toThrow("board_id_required");
    await expect(findItems("tok", { board_ids: ["a", "b", "c", "d"], column_id: "phone", value: "1" }, gql)).rejects.toThrow("too_many_boards");
  });

  it("a spent complexity budget reaches the model as an error, not as 'not found'", async () => {
    const { gql } = fakeMonday({ byColumn: new Error("monday_gql: COMPLEXITY_BUDGET_EXHAUSTED") });
    await expect(findItems("tok", { board_id: "b1", column_id: "phone", value: "0541234567", match: "phone" }, gql)).rejects.toThrow("COMPLEXITY");
  });
});

describe("the tool and the token", () => {
  it("is a READ / LOW tool with the privacy rule in its guidance, and has a Hebrew label", () => {
    const t = MondayAdapter.tools().find((x) => x.name === "monday.find_items")!;
    expect(t).toMatchObject({ category: "READ", riskLevel: "LOW" });
    expect(t.whenNotToUse).toMatch(/PRIVACY/);
    expect(t.whenNotToUse).toMatch(/conversation's phone/);
    expect(CATALOG_TOOL_HE["monday:find_items"]?.name).toBeTruthy();
  });

  it("validate: a real token passes, a refused one is CREDENTIALS_INVALID, none is CREDENTIALS_MISSING; the token is never logged", async () => {
    const logs: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: any[]) => { logs.push(a.join(" ")); }));
    const reply = (status: number, body: any) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })));
    reply(200, { data: { boards: [{ id: "42" }] } });
    expect(await MondayAdapter.validate!({ ctx: {} as any, credentials: { accessToken: "SECRET-TOKEN" }, config: {} })).toEqual({ ok: true });
    reply(401, { error_message: "Not Authenticated" });
    expect(await MondayAdapter.validate!({ ctx: {} as any, credentials: { apiKey: "SECRET-TOKEN" }, config: {} })).toMatchObject({ ok: false, code: "CREDENTIALS_INVALID" });
    reply(500, {});
    expect(await MondayAdapter.validate!({ ctx: {} as any, credentials: { accessToken: "SECRET-TOKEN" }, config: {} })).toMatchObject({ ok: false, code: "CONNECTION_FAILED" });
    expect(await MondayAdapter.validate!({ ctx: {} as any, credentials: {}, config: {} })).toMatchObject({ ok: false, code: "CREDENTIALS_MISSING" });
    expect(logs.join("\n")).not.toContain("SECRET-TOKEN");
    spies.forEach((s) => s.mockRestore());
    vi.unstubAllGlobals();
  });
});
