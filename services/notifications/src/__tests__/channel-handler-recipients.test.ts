/**
 * The channel handler (2026-11-29, Omer) in notifications: HANDLER FIRST, for everyone. On a channel account with an
 * active handler, the conversation alerts (an inbound customer message's push, the hand-over / escalation alert,
 * the waiting alert) go to the handler, plus the conversation's assignee when that is someone else, and never to the
 * admins or the owner as well: not by the built-in route and not by a workspace rule. Its own rule, not the
 * visibility rule (whose admins see every conversation). No active handler: as before.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ users: [] as any[], convs: [] as any[], rules: [] as any[], inApp: [] as any[], emails: [] as any[], cannotRead: new Set<string>(), dedup: new Set<string>() }));

const isPlain = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
/** The Prisma where shapes in play: equality, in, a to-one relation, some / none, OR. */
function match(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]: [string, any]) => {
    if (k === "OR") return (v as any[]).some((w) => match(row, w));
    const value = row?.[k];
    if (isPlain(v)) {
      if ("in" in v) return (v.in as unknown[]).includes(value);
      if ("some" in v) return Array.isArray(value) && value.some((x) => match(x, v.some));
      if ("none" in v) return !(Array.isArray(value) && value.some((x) => match(x, v.none)));
      return value != null && match(value, v);
    }
    return (value ?? null) === v;
  });
}
const pick = (u: any) => ({ ...u, departmentMembers: [] });

vi.mock("@chatcenter/shared", async (importOriginal) => {
  const rule = await import("@chatcenter/shared/src/lib/conversation-visibility-rule");
  return {
    ...(await import("./helpers/platform-sender-double")).platformSenderDouble,
    ...(await importOriginal<any>()),
    prisma: {
      user: {
        findMany: async (a: any) => H.users.filter((u) => match(u, a.where)).map(pick),
        findFirst: async (a: any) => { const u = H.users.find((x) => match(x, a.where)); return u ? pick(u) : null; },
        findUnique: async () => ({ locale: null }),
      },
      tenant: { findUnique: async () => ({ defaultLocale: "en", name: "Acme" }) },
      conversation: {
        findFirst: async (a: any) => {
          const c = H.convs.find((x) => match(x, a.where));
          return c ? { assignedAgentId: c.assignedAgentId ?? null, channelAccount: c.channelAccount ? { handlerUserId: c.channelAccount.handlerUserId } : null } : null;
        },
      },
      notificationPreference: { findMany: async (a: any) => H.rules.filter((r) => r.tenantId === a.where.tenantId && r.eventType === a.where.eventType) },
      userNotificationPreference: { findMany: async () => [] },
      inAppNotification: { create: async ({ data }: any) => { H.inApp.push(data); return { id: `n${H.inApp.length}`, createdAt: new Date(), read: false, ...data }; } },
      pushDevice: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
      notificationLog: { create: async ({ data }: any) => data },
      tenantSetting: { findMany: async () => [] },
    },
    publishEvent: async () => undefined,
    visibilityClause: rule.visibilityClause,
    // The shared canViewConversation: tenant and id first, then any one item of the real rule's clause.
    canViewConversation: async (tenantId: string, id: string, viewer: any) => {
      const clause = rule.visibilityClause(viewer);
      return H.convs.some((c) => c.tenantId === tenantId && c.id === id && (!clause || clause.some((w) => match(c, w))));
    },
    hasPermission: async (p: any, key: string) => key === "conversation:messages:read" && !H.cannotRead.has(p.userId),
    getRedis: () => ({ set: async (key: string) => { if (H.dedup.has(key)) return null; H.dedup.add(key); return "OK"; } }),
    readDurableSetting: async () => null,
    parseBusinessHours: (v: any) => v,
  };
});
vi.mock("../services/queues", async () => {
  const actual = await vi.importActual<any>("../services/queues");
  return { ...actual, getNotificationsQueue: () => ({ add: async () => ({ id: "j" }) }), getNotificationsEmailQueue: () => ({ add: async (_n: string, p: any) => { H.emails.push(p); return { id: "e" }; } }) };
});

import { resolveRecipients } from "../services/recipient-resolver.service";
import { defaultRoute, processEvent } from "../services/notification-engine.service";
import type { SystemEvent } from "../services/event-emitter.service";

const T = "t1";
const user = (id: string, role: string, over: any = {}) => ({ id, tenantId: T, email: `${id}@x.test`, name: id, notificationSoundEnabled: true, role, kind: "member", isActive: true, ...over });
const ids = (r: Array<{ id: string }>) => r.map((u) => u.id).sort();
const told = () => [...new Set(H.inApp.map((n) => n.userId))].sort();
let seq = 0;
const ev = (type: string, conversationId: string | undefined, data: Record<string, unknown> = {}) =>
  ({ id: `e${++seq}`, type, tenantId: T, data: { reason: "handoff", n: seq, ...data }, metadata: { conversationId, timestamp: "2026-11-29T16:00:00.000Z" } }) as unknown as SystemEvent;

beforeEach(() => {
  H.cannotRead = new Set(); H.rules = []; H.inApp = []; H.emails = []; H.dedup = new Set();
  H.users = [user("admin", "ADMIN"), user("handler", "AGENT"), user("other", "AGENT"), user("assignee", "AGENT")];
  H.convs = [
    { id: "c_handled", tenantId: T, departmentId: null, assignedAgentId: null, channelAccountId: "wa1", channelAccount: { handlerUserId: "handler" }, tenant: { users: [] } },
    { id: "c_handled_assigned", tenantId: T, departmentId: null, assignedAgentId: "assignee", channelAccountId: "wa1", channelAccount: { handlerUserId: "handler" }, tenant: { users: [] } },
    { id: "c_team", tenantId: T, departmentId: null, assignedAgentId: null, channelAccountId: "wa2", channelAccount: { handlerUserId: null }, tenant: { users: [] } },
  ];
});

describe("★ the resolver: handler first", () => {
  it("★ an unclaimed chat's readers on a handled account: the handler only, not the admin, not another member", async () => {
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_readers", conversationId: "c_handled" } }))).toEqual(["handler"]);
  });
  it("★ the assignee, when someone else is assigned, is told too", async () => {
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_handler", conversationId: "c_handled_assigned" } }))).toEqual(["assignee", "handler"]);
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_readers", conversationId: "c_handled_assigned" } }))).toEqual(["assignee", "handler"]);
  });
  it("an account with no handler: everyone who may read, and the admins for an escalation, as before", async () => {
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_readers", conversationId: "c_team" } }))).toEqual(["admin", "assignee", "handler", "other"]);
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_handler", conversationId: "c_team" } }))).toEqual(["admin"]);
  });
  it("★ an inactive (or gone) handler is ignored: as before", async () => {
    H.users = [user("admin", "ADMIN"), user("handler", "AGENT", { isActive: false }), user("other", "AGENT")];
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_handler", conversationId: "c_handled" } }))).toEqual(["admin"]);
    // The readers then follow the visibility rule, which still hides the account from other members (it reads the
    // stored handler, active or not): the admin, who sees every conversation.
    expect(ids(await resolveRecipients({ tenantId: T, spec: { type: "conversation_readers", conversationId: "c_handled" } }))).toEqual(["admin"]);
  });
  it("another tenant's conversation is never read", async () => {
    expect(ids(await resolveRecipients({ tenantId: "t2", spec: { type: "conversation_handler", conversationId: "c_handled" } }))).toEqual([]);
  });
  it("the escalation's built-in route names the handler spec (admins when there is no handler)", () => {
    expect(defaultRoute(ev("conversation.escalated", "c_handled"))).toMatchObject({ channels: ["in_app", "email"], recipients: { type: "conversation_handler", conversationId: "c_handled" } });
    expect(defaultRoute(ev("conversation.escalated", undefined))).toMatchObject({ recipients: { type: "tenant_owner" } });
  });
});

describe("★ the engine: on a handled account the admin is not notified, the handler is", () => {
  it("★ the hand-over alert: the handler only (the admin gets nothing)", async () => {
    await processEvent(ev("conversation.escalated", "c_handled"));
    expect(told()).toEqual(["handler"]);
  });
  it("★ the hand-over alert with someone else assigned: the handler and the assignee", async () => {
    await processEvent(ev("conversation.escalated", "c_handled_assigned"));
    expect(told()).toEqual(["assignee", "handler"]);
  });
  it("★ a workspace rule that names the admins does not reach them on a handled account", async () => {
    H.rules = [{ id: "r1", tenantId: T, eventType: "conversation.escalated", enabled: true, departmentId: null, channels: ["in_app"], conditions: null, recipients: { type: "tenant_owner" }, priority: "HIGH" }];
    await processEvent(ev("conversation.escalated", "c_handled"));
    expect(told()).toEqual(["handler"]);
  });
  it("★ the waiting alert: the handler, not the admins it would fall back to", async () => {
    await processEvent(ev("conversation.waiting", "c_handled", { recipientUserIds: [] }));
    expect(told()).toEqual(["handler"]);
  });
  it("no handler: the admins, as before", async () => {
    await processEvent(ev("conversation.escalated", "c_team"));
    expect(told()).toEqual(["admin"]);
  });
});
