/**
 * ★ Per-employee allowlist of business systems (AIAgent.integrationAccess):
 *   - the one shared query: granted + enabled + CONNECTED + on the allowlist
 *     (a tool still granted after a reconnect is NOT reachable when its
 *     system is off the list); AUTO drops ASSIST-only tools
 *   - the dispatch gate denies an integration tool or a custom tool whose
 *     system is off the employee's list (nothing slips past the surface)
 *   - custom API tools / DB queries reach the bot only with "custom:<id>"
 *   - the kernel's grants read the same query
 *   - a new employee starts with every system the workspace has today (any
 *     connection state) and every custom tool; one connected later stays off
 *   - PATCH / POST validate keys (unknown → 422); GET lists allowed + choices
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({
  agents: [] as any[],
  grants: [] as any[],
  tenantIntegrations: [] as any[],
  catalog: [{ slug: "hubspot", name: "HubSpot" }, { slug: "shopify", name: "Shopify" }, { slug: "woocommerce", name: "WooCommerce" }],
  customApi: [] as any[],
  customDb: [] as any[],
  tenantTool: null as any,
  grantRow: null as any,
  created: [] as any[],
  updated: [] as any[],
  ignoreSlugFilter: false,
}));

const prismaDouble = vi.hoisted(() => {
  const inList = (v: any, list?: { in: any[] }) => !list || list.in.includes(v);
  return {
    aIAgent: {
      findFirst: async (a: any) => H.agents.find((x) => x.id === a.where.id && x.tenantId === a.where.tenantId) ?? null,
      // The row as the database returns it: the column default included.
      create: async (a: any) => { H.created.push(a.data); const r = { id: "new_agent", channels: [], ...a.data }; H.agents.push(r); return r; },
      update: async (a: any) => { H.updated.push(a.data); const r = H.agents.find((x) => x.id === a.where.id); Object.assign(r, a.data); return r; },
      updateMany: async (a: any) => { H.updated.push(a.data); const r = H.agents.filter((x) => x.id === a.where.id && x.tenantId === a.where.tenantId); r.forEach((x) => Object.assign(x, a.data)); return { count: r.length }; },
    },
    agentToolPermission: {
      findMany: async (a: any) => H.grants.filter((g) =>
        g.tenantId === a.where.tenantId && g.aiAgentId === a.where.aiAgentId && g.isAllowed === true
        && g.tenantTool.isEnabled === true && g.tenantTool.tenantIntegration.status === "CONNECTED"
        && (H.ignoreSlugFilter || inList(g.tenantTool.tenantIntegration.integration.slug, a.where.tenantTool?.tenantIntegration?.integration?.slug))),
      findFirst: async () => H.grantRow,
      count: async (a: any) => H.grants.filter((g) => g.aiAgentId === a.where.aiAgentId).length,
    },
    tenantIntegration: { findMany: async (a: any) => H.tenantIntegrations.filter((t) => t.tenantId === a.where.tenantId && (!a.where.status || t.status === a.where.status)) },
    integrationCatalog: { findMany: async (a: any) => H.catalog.filter((c) => inList(c.slug, a.where?.slug)) },
    customApiTool: {
      findMany: async (a: any) => H.customApi.filter((c) => c.tenantId === a.where.tenantId && inList(c.id, a.where.id)),
      findUnique: async (a: any) => H.customApi.find((c) => c.tenantId === a.where.tenantId_slug.tenantId && c.slug === a.where.tenantId_slug.slug) ?? null,
    },
    customDbQueryTool: {
      findMany: async (a: any) => H.customDb.filter((c) => c.tenantId === a.where.tenantId && inList(c.id, a.where.id)),
      findUnique: async (a: any) => H.customDb.find((c) => c.tenantId === a.where.tenantId_slug.tenantId && c.slug === a.where.tenantId_slug.slug) ?? null,
    },
    tenantTool: { findFirst: async () => H.tenantTool, findUnique: async () => ({ configOverrides: {}, isEnabled: true }) },
    tenantToolPermission: { findUnique: async () => null },
  };
});

vi.mock("../../../../packages/shared/src/lib/prisma", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, prisma: prismaDouble };
});
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  const pass = (_q: any, _s: any, n: any) => n();
  return {
    ...actual,
    prisma: prismaDouble,
    authenticate: (req: any, _r: any, n: any) => { req.user = { userId: "u1", role: "ADMIN", tenantId: "T" }; n(); },
    resolveTenant: (req: any, _r: any, n: any) => { req.tenantId = "T"; n(); },
    requireActiveTenant: () => pass,
    requirePermissionOrRole: () => pass,
    requireEntitlement: () => pass,
    requireCapacity: () => pass,
  };
});
vi.mock("../services/connectors/custom-api.service", () => ({ listCustomApiTools: async (t: string) => H.customApi.filter((c) => c.tenantId === t).map((c) => ({ ...c, description: "d", whenToUse: "w", parameters: {} })) }));
vi.mock("../services/connectors/custom-db.service", () => ({ listCustomDbQueryTools: async (t: string) => H.customDb.filter((c) => c.tenantId === t).map((c) => ({ ...c, description: "d", whenToUse: "w", parameters: {} })) }));

import { allowedIntegrationToolKeys, defaultIntegrationAccess, validateIntegrationAccess, evaluatePolicies } from "@chatcenter/shared";
import { customToolDefinitions } from "../services/ai-bot.service";
import { loadToolGrants } from "../services/agent-loop/permissions-bridge";
import aiAgents from "../routes/ai-agents";
import { Prisma } from "@prisma/client";

const grant = (integ: string, tool: string, o: any = {}) => ({
  tenantId: "T", aiAgentId: "maya", isAllowed: true,
  tenantTool: { isEnabled: true, tenantIntegration: { status: "CONNECTED", integration: { slug: integ } }, catalogTool: { slug: tool, allowedModes: o.modes ?? ["AUTO", "ASSIST"] } },
});
const app = () => { const a = express(); a.use(express.json()); a.use("/api/ai-agents", aiAgents); return a; };

beforeEach(() => {
  H.agents = [{ id: "maya", tenantId: "T", name: "Maya", status: "ACTIVE", role: "customer_support", integrationAccess: ["shopify", "custom:api_1"] }];
  H.grants = [grant("shopify", "get_order"), grant("hubspot", "create_note"), grant("shopify", "assist_only", { modes: ["ASSIST"] })];
  H.tenantIntegrations = [
    { tenantId: "T", status: "CONNECTED", integration: { slug: "shopify", name: "Shopify" } },
    { tenantId: "T", status: "ERROR", integration: { slug: "hubspot", name: "HubSpot" } },
    { tenantId: "OTHER", status: "CONNECTED", integration: { slug: "woocommerce", name: "WooCommerce" } },
  ];
  H.customApi = [{ id: "api_1", tenantId: "T", slug: "lookup", name: "Lookup", isActive: true, category: "READ", riskLevel: "LOW" }, { id: "api_2", tenantId: "T", slug: "push", name: "Push", isActive: true, category: "READ", riskLevel: "LOW" }];
  H.customDb = [{ id: "db_1", tenantId: "T", slug: "orders_sql", name: "Orders", isActive: true, category: "READ", riskLevel: "LOW" }];
  H.tenantTool = null; H.grantRow = null; H.created = []; H.updated = []; H.ignoreSlugFilter = false;
});

describe("★ the one shared query", () => {
  it("a granted tool of a system off the allowlist is not reachable; AUTO drops ASSIST-only", async () => {
    expect([...(await allowedIntegrationToolKeys("T", "maya", { mode: "AUTO" }))]).toEqual(["shopify:get_order"]);
    expect([...(await allowedIntegrationToolKeys("T", "maya"))].sort()).toEqual(["shopify:assist_only", "shopify:get_order"]);
  });

  it("even if the query let an off-list system through, the result drops it", async () => {
    H.ignoreSlugFilter = true;
    expect([...(await allowedIntegrationToolKeys("T", "maya", { mode: "AUTO" }))]).toEqual(["shopify:get_order"]);
  });

  it("an unknown employee reaches nothing", async () => {
    expect([...(await allowedIntegrationToolKeys("T", "ghost"))]).toEqual([]);
    expect([...(await allowedIntegrationToolKeys("OTHER", "maya"))]).toEqual([]);
  });

  it("the kernel's grants read it (slugs of allowed tools only)", async () => {
    const g = await loadToolGrants("T", "maya");
    expect([...g.allowedToolSlugs].sort()).toEqual(["assist_only", "get_order"]);
    expect(g.allowedToolSlugs.has("create_note")).toBe(false);
  });
});

describe("★ the dispatch gate (backstop)", () => {
  it("an integration tool granted to the employee but off its allowlist is denied; on it, allowed", async () => {
    H.tenantTool = { id: "tt1", isEnabled: true, catalogTool: { hitlPolicy: { mode: "never" } }, tenantIntegration: { status: "CONNECTED", integration: { slug: "hubspot" } } };
    H.grantRow = { isAllowed: true };
    expect((await evaluatePolicies({ tenantId: "T", toolName: "hubspot.create_note", aiAgentId: "maya" })).decision).toBe("DENY");
    H.agents[0].integrationAccess = ["hubspot"];
    expect((await evaluatePolicies({ tenantId: "T", toolName: "hubspot.create_note", aiAgentId: "maya" })).decision).toBe("ALLOW");
  });

  it("a custom tool off the allowlist is denied for the employee; on it, allowed; a human action (no employee) unaffected", async () => {
    expect((await evaluatePolicies({ tenantId: "T", toolName: "custom.push", aiAgentId: "maya" })).decision).toBe("DENY");
    expect((await evaluatePolicies({ tenantId: "T", toolName: "custom.lookup", aiAgentId: "maya" })).decision).toBe("ALLOW");
    expect((await evaluatePolicies({ tenantId: "T", toolName: "custom_db.orders_sql", aiAgentId: "maya" })).decision).toBe("DENY");
    expect((await evaluatePolicies({ tenantId: "T", toolName: "custom.push" })).decision).toBe("ALLOW");
  });
});

describe("★ custom tools on the bot's surface", () => {
  it("only those with their custom:<id> key", async () => {
    expect((await customToolDefinitions("T", "maya")).map((t) => t.function.name)).toEqual(["custom.lookup"]);
    H.agents[0].integrationAccess = ["custom:db_1", "custom:api_2"];
    expect((await customToolDefinitions("T", "maya")).map((t) => t.function.name)).toEqual(["custom.push", "custom_db.orders_sql"]);
  });
});

describe("a new employee's allowlist", () => {
  it("defaults to every system the workspace has today (any state) and every custom tool, never another tenant's", async () => {
    expect(await defaultIntegrationAccess("T")).toEqual(["custom:api_1", "custom:api_2", "custom:db_1", "hubspot", "shopify"]);
  });

  it("validation: catalog slugs and this workspace's custom ids only", async () => {
    expect(await validateIntegrationAccess("T", ["woocommerce", "custom:api_1", "woocommerce"])).toEqual({ ok: true, keys: ["custom:api_1", "woocommerce"] });
    expect(await validateIntegrationAccess("T", ["nope"])).toEqual({ ok: false, invalid: "nope" });
    H.customApi.push({ id: "api_x", tenantId: "OTHER", slug: "x" });
    expect(await validateIntegrationAccess("T", ["custom:api_x"])).toEqual({ ok: false, invalid: "custom:api_x" });
    expect((await validateIntegrationAccess("T", "shopify")).ok).toBe(false);
  });
});

describe("★ routes", () => {
  it("PATCH saves a checked list; an unknown key is 422 and nothing is saved", async () => {
    const bad = await request(app()).patch("/api/ai-agents/maya").send({ integrationAccess: ["shopify", "made_up"] });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: "INVALID_INTEGRATION_ACCESS", invalid: "made_up" });
    expect(H.updated).toEqual([]);
    const ok = await request(app()).patch("/api/ai-agents/maya").send({ integrationAccess: ["hubspot", "shopify"] });
    expect(ok.status).toBeLessThan(300);
    expect(H.agents[0].integrationAccess).toEqual(["hubspot", "shopify"]);
  });

  it("POST without a list starts with today's systems; with one, that list (checked)", async () => {
    await request(app()).post("/api/ai-agents").send({ name: "Dan", goal: "help" });
    expect(H.created[0].integrationAccess).toEqual(["custom:api_1", "custom:api_2", "custom:db_1", "hubspot", "shopify"]);
    await request(app()).post("/api/ai-agents").send({ name: "Eli", goal: "help", integrationAccess: ["shopify"] });
    expect(H.created[1].integrationAccess).toEqual(["shopify"]);
    const bad = await request(app()).post("/api/ai-agents").send({ name: "Bad", goal: "help", integrationAccess: ["zzz"] });
    expect(bad.status).toBe(422);
    expect(H.created).toHaveLength(2);
  });

  it("★ channels is no longer stored or returned (the playbook decides where an employee answers)", async () => {
    H.agents[0].channels = ["whatsapp"];
    const created = await request(app()).post("/api/ai-agents").send({ name: "Dan", goal: "help", channels: ["instagram"] });
    expect(H.created[0]).not.toHaveProperty("channels");
    expect(created.body.data).not.toHaveProperty("channels");
    const patched = await request(app()).patch("/api/ai-agents/maya").send({ channels: ["webchat"], name: "Maya 2" });
    expect(H.updated.at(-1)).not.toHaveProperty("channels");
    expect(patched.body.data).not.toHaveProperty("channels");
    expect(H.agents[0].channels).toEqual(["whatsapp"]);
  });

  it("GET /:id/integration-access: allowed + the workspace's choices; another tenant's employee is 404", async () => {
    const r = await request(app()).get("/api/ai-agents/maya/integration-access");
    expect(r.body.data.allowed).toEqual(["shopify", "custom:api_1"]);
    expect(r.body.data.choices).toEqual([
      { key: "shopify", kind: "integration", name: "Shopify", status: "CONNECTED" },
      { key: "hubspot", kind: "integration", name: "HubSpot", status: "ERROR" },
      { key: "custom:api_1", kind: "custom_api", name: "Lookup", status: "ACTIVE" },
      { key: "custom:api_2", kind: "custom_api", name: "Push", status: "ACTIVE" },
      { key: "custom:db_1", kind: "custom_db", name: "Orders", status: "ACTIVE" },
    ]);
    H.agents[0].tenantId = "OTHER";
    expect((await request(app()).get("/api/ai-agents/maya/integration-access")).status).toBe(404);
  });
});

describe("PATCH: says it's AI when asked (A3b) and handover rules (A2), 2026-10-13", () => {
  const patch = (body: any) => request(app()).patch("/api/ai-agents/maya").send(body);

  it("★ disclosesAi is stored inside persona, merged with what is there", async () => {
    H.agents[0].persona = { grammaticalGender: "feminine" };
    expect((await patch({ disclosesAi: false })).status).toBe(200);
    expect(H.updated.at(-1).persona).toEqual({ grammaticalGender: "feminine", disclosesAi: false });
  });

  it("a persona edit that does not mention it keeps it", async () => {
    H.agents[0].persona = { grammaticalGender: "feminine", disclosesAi: false };
    await patch({ persona: { grammaticalGender: "masculine" } });
    expect(H.updated.at(-1).persona).toEqual({ grammaticalGender: "masculine", disclosesAi: false });
  });

  it("★ customerAddress (2026-11-29) is stored inside style, merged with what is there; "neutral" is kept as the owner's choice (2026-11-30, it beats a learned address), null takes it out", async () => {
    H.agents[0].style = { useEmojis: true };
    expect((await patch({ customerAddress: "feminine" })).status).toBe(200);
    expect(H.updated.at(-1).style).toEqual({ useEmojis: true, customerAddress: "feminine" });
    expect((await patch({ customerAddress: "neutral" })).status).toBe(200);
    expect(H.updated.at(-1).style).toEqual({ useEmojis: true, customerAddress: "neutral" });
    H.agents[0].style = JSON.stringify({ useEmojis: false, customerAddress: "feminine" });
    await patch({ customerAddress: null });
    expect(H.updated.at(-1).style).toEqual({ useEmojis: false });
  });
  it("a style edit that does not mention customerAddress keeps it; one that sends it together wins", async () => {
    H.agents[0].style = { useEmojis: true, customerAddress: "feminine" };
    await patch({ style: { useEmojis: false } });
    expect(H.updated.at(-1).style).toEqual({ useEmojis: false, customerAddress: "feminine" });
    H.agents[0].style = { useEmojis: true, customerAddress: "feminine" };
    await patch({ style: { useEmojis: false }, customerAddress: "neutral" });
    expect(H.updated.at(-1).style).toEqual({ useEmojis: false, customerAddress: "neutral" });
  });
  it("customerAddress anything else: 400, nothing stored", async () => {
    const before = H.updated.length;
    for (const v of ["masculine", "Feminine", true, 1]) {
      const r = await patch({ customerAddress: v });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ field: "customerAddress", code: "INVALID_CUSTOMER_ADDRESS" });
    }
    expect(H.updated.length).toBe(before);
  });
  it("the read carries it top-level: the reader takes an object or a JSON string, neutral when unset", async () => {
    const { styleCustomerAddress } = await import("../services/reply-style-check.service");
    expect(styleCustomerAddress({ customerAddress: "feminine" })).toBe("feminine");
    expect(styleCustomerAddress(JSON.stringify({ customerAddress: "feminine" }))).toBe("feminine");
    expect(styleCustomerAddress({})).toBeNull();
    expect(styleCustomerAddress("not json")).toBeNull();
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const route = readFileSync(join(__dirname, "../routes/ai-agents.ts"), "utf8");
    // Both reads carry it: the one employee, and the list the profile reads it from.
    expect(route.split('customerAddress: styleCustomerAddress((agent as any).style) ?? "neutral",').length - 1).toBe(2);
  });
  it("not a boolean: 400, nothing stored", async () => {
    const r = await patch({ disclosesAi: "yes" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_DISCLOSES_AI");
  });

  it("★ handover rules: a valid list is stored (labels trimmed); a malformed one is 400", async () => {
    const ok = await patch({ escalationRules: [{ label: "  Asks for a refund over 500  ", type: "custom", enabled: true }] });
    expect(ok.status).toBe(200);
    expect(H.updated.at(-1).escalationRules).toEqual([{ label: "Asks for a refund over 500", type: "custom", enabled: true }]);
    for (const bad of [{ type: "x" }, [{ label: "" }], [{ label: "x", enabled: "yes" }], [{ label: 5 }], "rules"]) {
      const r = await patch({ escalationRules: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.body.code).toBe("INVALID_ESCALATION_RULES");
    }
  });
});

describe("the employee's own rules (B4)", () => {
  const rules = (id: string, body: any) => request(app()).put(`/api/ai-agents/${id}/rules`).send(body);
  const isDbNull = (v: any) => v === Prisma.DbNull;
  const patch = (body: any) => request(app()).patch("/api/ai-agents/maya").send(body);

  it("★ PUT /:id/rules stores a trimmed list without repeats and answers it", async () => {
    const r = await rules("maya", { rules: ["  never promise a delivery date ", "", "never promise a delivery date", "be brief"] });
    expect(r.status).toBe(200);
    expect(r.body.data.rules).toEqual(["never promise a delivery date", "be brief"]);
    expect(H.agents[0].customGuardrails).toEqual(["never promise a delivery date", "be brief"]);
  });

  it("★ an empty list clears them (stored as null)", async () => {
    const r = await rules("maya", { rules: [] });
    expect(r.status).toBe(200);
    expect(isDbNull(H.updated.at(-1).customGuardrails)).toBe(true);
  });

  it("★ over a limit, or not a list of text: 400 GUARDRAILS_INVALID and nothing stored", async () => {
    const cases: Array<[any, string, number | undefined]> = [
      [{ rules: "never promise" }, "not_a_list", undefined],
      [{}, "not_a_list", undefined],
      [{ rules: ["ok", 7] }, "not_text", undefined],
      [{ rules: ["x".repeat(281)] }, "too_long", 280],
      [{ rules: Array.from({ length: 21 }, (_, i) => `rule ${i}`) }, "too_many", 20],
    ];
    for (const [body, reason, max] of cases) {
      const r = await rules("maya", body);
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(400);
      expect(r.body).toMatchObject({ code: "GUARDRAILS_INVALID", field: "rules", reason, ...(max ? { max } : {}) });
    }
    expect(H.updated).toEqual([]);
  });

  it("exactly at the limits passes", async () => {
    const r = await rules("maya", { rules: [...Array.from({ length: 19 }, (_, i) => `rule ${i}`), "x".repeat(280)] });
    expect(r.status).toBe(200);
    expect(r.body.data.rules).toHaveLength(20);
  });

  it("another tenant's employee: 404, nothing stored", async () => {
    H.agents.push({ id: "theirs", tenantId: "OTHER", name: "X" });
    expect((await rules("theirs", { rules: ["a"] })).status).toBe(404);
    expect(H.updated).toEqual([]);
  });

  it("★ PATCH /:id: a string is refused (the prompt would skip it); a list is normalized; null clears", async () => {
    const bad = await patch({ customGuardrails: "never promise a date" });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ code: "GUARDRAILS_INVALID", field: "customGuardrails", reason: "not_a_list" });
    expect(H.updated).toEqual([]);
    const ok = await patch({ customGuardrails: [" a ", "a", "b"] });
    expect(ok.status).toBe(200);
    expect(H.updated.at(-1).customGuardrails).toEqual(["a", "b"]);
    await patch({ customGuardrails: null });
    expect(isDbNull(H.updated.at(-1).customGuardrails)).toBe(true);
  });

  it("★ POST: rules over a limit are 400 and nothing is created; a list is stored", async () => {
    const bad = await request(app()).post("/api/ai-agents").send({ name: "Dan", goal: "help", customGuardrails: ["y".repeat(300)] });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("GUARDRAILS_INVALID");
    expect(H.created).toEqual([]);
    await request(app()).post("/api/ai-agents").send({ name: "Eli", goal: "help", customGuardrails: [" be kind "] });
    expect(H.created[0].customGuardrails).toEqual(["be kind"]);
    await request(app()).post("/api/ai-agents").send({ name: "Gal", goal: "help" });
    expect(isDbNull(H.created[1].customGuardrails)).toBe(true);
  });
});

describe("PATCH: the name keeps the hire's rules (2026-11-23)", () => {
  const patch = (body: any) => request(app()).patch("/api/ai-agents/maya").send(body);

  it("★ a rename is stored trimmed", async () => {
    const r = await patch({ name: "  מאיה משירות הלקוחות  " });
    expect(r.status).toBe(200);
    expect(H.updated.at(-1).name).toBe("מאיה משירות הלקוחות");
    expect(H.agents[0].name).toBe("מאיה משירות הלקוחות");
  });

  it("★ nothing left once trimmed, or not text: 400 INVALID_NAME and nothing stored", async () => {
    for (const name of ["", "   ", "\n\t", null, 7, ["Maya"]]) {
      const r = await patch({ name, tone: "warm" });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.body).toMatchObject({ code: "INVALID_NAME", field: "name", reason: "empty", max: 120 });
    }
    expect(H.updated).toEqual([]);
    expect(H.agents[0].name).toBe("Maya");
  });

  it("★ 120 characters pass (counted after the trim); 121 is 400 too_long", async () => {
    expect((await patch({ name: `  ${"מ".repeat(120)}  ` })).status).toBe(200);
    expect(H.updated.at(-1).name).toHaveLength(120);
    H.updated = [];
    const r = await patch({ name: "מ".repeat(121) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "INVALID_NAME", reason: "too_long", max: 120 });
    expect(H.updated).toEqual([]);
  });

  it("a PATCH without a name leaves it alone", async () => {
    expect((await patch({ tone: "warm" })).status).toBe(200);
    expect(H.updated.at(-1)).not.toHaveProperty("name");
    expect(H.agents[0].name).toBe("Maya");
  });
});

describe("POST: the hire's name rules, kept by the API too (2026-11-23)", () => {
  const hire = (body: any) => request(app()).post("/api/ai-agents").send({ goal: "help", ...body });

  it("★ the name is stored trimmed", async () => {
    const r = await hire({ name: "  נועה מהמכירות  " });
    expect(r.status).toBeLessThan(300);
    expect(H.created[0].name).toBe("נועה מהמכירות");
  });

  it("★ missing, blank or not text: 400 INVALID_NAME and nothing created", async () => {
    for (const body of [{}, { name: "" }, { name: "   " }, { name: null }, { name: 7 }, { name: ["Noa"] }]) {
      const r = await hire(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body).toMatchObject({ code: "INVALID_NAME", field: "name", reason: "empty", max: 120 });
    }
    expect(H.created).toEqual([]);
  });

  it("★ 120 characters pass (counted after the trim); 121 is 400 too_long", async () => {
    expect((await hire({ name: `  ${"נ".repeat(120)}  ` })).status).toBeLessThan(300);
    expect(H.created[0].name).toHaveLength(120);
    const r = await hire({ name: "נ".repeat(121) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "INVALID_NAME", reason: "too_long", max: 120 });
    expect(H.created).toHaveLength(1);
  });
});
