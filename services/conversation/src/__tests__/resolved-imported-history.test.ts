/**
 * ★ Item 2 (2026-12-09): imported WhatsApp history shows in Resolved.
 *
 * Every Conversation query is narrowed to origin LIVE by default (shared prisma.ts applyLiveByDefault), and the list
 * never said otherwise, so 6,845 imported conversations (prod, 10 workspaces, all CLOSED) were in no list at all.
 * Resolved (status CLOSED, no view) now names both origins; every working view stays live-only.
 */
import { describe, it, expect, vi } from "vitest";

const H = vi.hoisted(() => ({ found: [] as any[] }));

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    readDurableSetting: async () => null,
    prisma: {
      conversation: { findFirst: async (a: any) => { H.found.push(a.where); return null; } },
    },
  };
});

import { listWhere, getById, RESOLVED_ORIGINS } from "../services/conversation.service";

const viewer = { userId: "u1", userRole: "ADMIN" };

describe("★ Resolved lists imported history; nothing else does", () => {
  it("status CLOSED (the Resolved list and its count) names both origins, and the live default leaves it alone", async () => {
    const where = await listWhere("T", { status: "CLOSED", includeAutomated: true, ...viewer });
    // Naming origin is what keeps the live-by-default narrowing off (shared live-by-default.test.ts).
    expect(where.origin).toEqual({ in: ["LIVE", "HISTORICAL_IMPORT"] });
  });

  it("every working view stays live-only (no origin named, so the default narrows it to LIVE)", async () => {
    for (const f of [{}, { status: "OPEN" }, { view: "queue" as const }, { view: "open" as const }, { automatedOnly: true }, { includeAutomated: true }, { excludeClosed: true }, { view: "irrelevant" as const, status: "CLOSED" }]) {
      const where = await listWhere("T", { ...f, ...viewer });
      expect(JSON.stringify(where)).not.toContain("HISTORICAL_IMPORT");
    }
  });

  it("an imported conversation opens (GET /:id), tenant first", async () => {
    H.found = [];
    await getById("T", "c1");
    expect(H.found[0]).toMatchObject({ id: "c1", tenantId: "T", origin: RESOLVED_ORIGINS });
  });
});
