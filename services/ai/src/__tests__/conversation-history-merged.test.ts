/**
 * A WhatsApp conversation that continued a website chat reads the website part first (2026-11-27, item E).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ rows: [] as any[], convs: [] as any[] }));
vi.mock("@chatcenter/shared", () => ({
  prisma: {
    message: {
      findMany: async (a: any) => {
        const desc = [a.orderBy].flat()[0]?.createdAt === "desc";
        let r = H.rows.filter((m) => m.conversationId === a.where.conversationId && m.tenantId === a.where.tenantId);
        if (a.where.createdAt?.lte) r = r.filter((m) => m.createdAt <= a.where.createdAt.lte);
        if (a.where.messageType?.not) r = r.filter((m) => m.messageType !== a.where.messageType.not);
        r.sort((x, y) => (desc ? -1 : 1) * (x.createdAt - y.createdAt));
        return a.take ? r.slice(0, a.take) : r;
      },
      findFirst: async (a: any) => H.rows.filter((m) => m.conversationId === a.where.conversationId && m.tenantId === a.where.tenantId && m.messageType === "system" && m.metadata?.systemEvent === a.where.metadata.equals).sort((x, y) => y.createdAt - x.createdAt)[0] ?? null,
    },
    conversation: { findFirst: async (a: any) => H.convs.find((c) => c.id === a.where.id && c.tenantId === a.where.tenantId && c.channel === a.where.channel) ?? null },
  },
}));
import { loadRecentHistory } from "../services/conversation-history.service";

const at = (m: number) => new Date(Date.UTC(2026, 10, 27, 10, m));
const msg = (conversationId: string, m: number, body: string, extra: any = {}) => ({ id: `${conversationId}-${m}`, tenantId: "t1", conversationId, createdAt: at(m), direction: "INBOUND", messageType: "text", body, ...extra });

beforeEach(() => {
  H.convs = [{ id: "web", tenantId: "t1", channel: "WEBCHAT" }];
  H.rows = [
    msg("web", 1, "אני מחפשת משטח למיקסר קנווד"),
    msg("web", 2, "יש לנו משטח הזזה 40x23", { direction: "OUTBOUND" }),
    msg("web", 9, "later web message after she left"),
    msg("wa", 5, "", { messageType: "system", metadata: { systemEvent: "continued_from_website", fromConversationId: "web" } }),
    msg("wa", 6, "המשך מהאתר"),
  ];
});

describe("★ one thread: the website chat before the WhatsApp arrival", () => {
  it("the website messages before the arrival come first, then the WhatsApp ones", async () => {
    const rows = await loadRecentHistory<any>("t1", "wa", 40);
    expect(rows.map((r) => r.body)).toEqual(["אני מחפשת משטח למיקסר קנווד", "יש לנו משטח הזזה 40x23", "", "המשך מהאתר"]);
  });
  it("another tenant's or a non-website conversation is never read", async () => {
    H.convs = [{ id: "web", tenantId: "t2", channel: "WEBCHAT" }];
    expect((await loadRecentHistory<any>("t1", "wa", 40)).map((r) => r.body)).toEqual(["", "המשך מהאתר"]);
    H.convs = [{ id: "web", tenantId: "t1", channel: "WHATSAPP" }];
    expect((await loadRecentHistory<any>("t1", "wa", 40)).map((r) => r.body)).toEqual(["", "המשך מהאתר"]);
  });
  it("within the limit; no link, as before", async () => {
    expect((await loadRecentHistory<any>("t1", "wa", 3)).map((r) => r.body)).toEqual(["יש לנו משטח הזזה 40x23", "", "המשך מהאתר"]);
    H.rows = H.rows.filter((r) => r.messageType !== "system");
    expect((await loadRecentHistory<any>("t1", "wa", 40)).map((r) => r.body)).toEqual(["המשך מהאתר"]);
  });
});
