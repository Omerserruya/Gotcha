/**
 * A customer conversation may only ask a Monday order's status (2026-12-14). Every other Monday tool reads or writes
 * any row of the board, and its privacy rule was only words in its description: a customer-scoped call is refused in
 * code before the adapter runs, and the customer's tool list leaves those tools out. Our own code and the team's
 * calls (copilot, automations: no customer scope) are unaffected.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import MondayAdapter from "../services/connectors/monday.adapter";
import { customerMayRun, executeAdapterTool } from "../services/connectors/integration-framework";

const OTHER_MONDAY_TOOLS = ["find_items", "get_item", "list_items", "list_boards", "search_with_criteria", "describe_fields", "create_item", "update_item_column", "add_item_update"];

describe("Monday tools in a customer conversation", () => {
  it("declares order_status as its only customer tool, and it is one of its tools", () => {
    expect(MondayAdapter.customerTools).toEqual(["order_status"]);
    const names = MondayAdapter.tools().map((t) => t.name);
    for (const t of MondayAdapter.customerTools ?? []) expect(names).toContain(`monday.${t}`);
  });

  it("lets a customer run order_status and none of the others", () => {
    expect(customerMayRun("monday", "order_status")).toBe(true);
    for (const t of OTHER_MONDAY_TOOLS) expect(customerMayRun("monday", t)).toBe(false);
    // Every other Monday tool is in the list above: a new one is kept from customers until it is listed.
    const all = MondayAdapter.tools().map((t) => t.name.slice("monday.".length));
    expect(all.filter((t) => t !== "order_status").sort()).toEqual([...OTHER_MONDAY_TOOLS].sort());
  });

  it("leaves adapters that list no customer tools as they were", () => {
    expect(customerMayRun("shopify", "find_latest_order")).toBe(true);
    expect(customerMayRun("woocommerce", "list_customer_orders")).toBe(true);
    expect(customerMayRun("no_such_adapter", "anything")).toBe(true);
  });

  it.each(["find_items", "get_item"])("refuses a customer-scoped monday.%s before the adapter runs", async (tool) => {
    const r: any = await executeAdapterTool({
      tenantId: "t1", conversationId: "c1", accessScope: "customer",
      toolFunctionName: `monday.${tool}`, args: { board_id: "100", column_id: "phone", value: "0501234567" },
    });
    expect(r.ok).toBe(false);
    expect(r.failure).toBe("refused");
    expect(r.reason).toMatch(/^not_for_customers: monday\./);
  });

  it("does not refuse a customer-scoped monday.order_status, nor an unscoped find_items (the team's copilot)", async () => {
    // No database here: these calls fail later, at the connection. What matters is that this guard let them through.
    const reasonOf = async (o: Parameters<typeof executeAdapterTool>[0]) =>
      String(await executeAdapterTool(o).then((r: any) => r.reason ?? "", (e: any) => String(e?.message ?? e)));
    expect(await reasonOf({ tenantId: "t1", conversationId: "c1", accessScope: "customer", toolFunctionName: "monday.order_status", args: { order_number: "1002" } })).not.toMatch(/not_for_customers/);
    expect(await reasonOf({ tenantId: "t1", conversationId: "c1", toolFunctionName: "monday.find_items", args: {} })).not.toMatch(/not_for_customers/);
    expect(await reasonOf({ tenantId: "t1", conversationId: "c1", accessScope: "internal", toolFunctionName: "monday.get_item", args: {} })).not.toMatch(/not_for_customers/);
  });

  it("is left out of the customer's tool list where that list is built", () => {
    // A source guard, as unrunnable-tools-never-surface does: the surface is one long loop and the check one continue.
    const surface = readFileSync(join(__dirname, "../services/tool-surface-adapters.ts"), "utf8");
    const at = surface.indexOf("customerMayRun(catalogSlug, toolSlug)");
    expect(at).toBeGreaterThan(0);
    expect(surface.slice(at, at + 60)).toContain("continue");
  });
});
