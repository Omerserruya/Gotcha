/**
 * "Comment on a post" automations, through the real process-comment job and
 * the real walkers, with an in-memory Prisma double and a fake Meta adapter:
 *
 *   - ★ one run per comment (a Meta redelivery runs nothing), and when an
 *     automation took the comment the playbook's comment_trigger does not
 *     answer it again
 *   - matching: channel, chosen posts, keywords; the first live one wins
 *   - ★ public reply + private reply with buttons → parks on Wait for reply in
 *     the DM conversation it created, with the run on it and a timer inside
 *     Meta's 24 h bridge
 *   - ★ the customer's DM reply resumes it on the tapped button, and the
 *     bridge no longer closes that conversation
 *   - ★ a send Meta refuses is a failed step and the run ends failed
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({
  decryptThrows: false as boolean,
  db: {} as Record<string, any[]>,
  seq: 0,
  sent: [] as Array<{ kind: string; body: string; extra?: any }>,
  failPrivateReply: false,
  failTemplate: false,
  failGeneric: false,
  linkButtons: false as boolean | "refuse",
  queued: [] as any[],
  remembered: [] as string[],
}));

vi.mock("../services/ai-bot.service", () => ({
  processAIBot: vi.fn(async () => true),
  generateOneShotReply: vi.fn(async () => "AI says hi"),
  getBusinessHoursState: async () => ({ cfg: null, state: { configured: true, open: true, nextOpening: null, timezone: "UTC" } }),
}));
vi.mock("../services/own-sends", () => ({ rememberOwnSend: async (mid: string) => void H.remembered.push(mid), rememberOwnActivity: async (t: string, c: string) => void H.remembered.push(`activity:${t}:${c}`), isRememberedOwnSend: async () => false, hadOwnActivity: async () => false }));
vi.mock("../services/identity-link.service", () => ({ tryLinkIdentifierFromInbound: vi.fn() }));

function m(row: any, where: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (k === "AND" && Array.isArray(v)) return v.every((w) => m(row, w));
    if (v instanceof Date) return +row[k] === +v;
    if (v && typeof v === "object") {
      if ("path" in v) return (row[k] ?? {})[v.path[0]] === v.equals;
      if ("in" in v) return v.in.includes(row[k]);
      if ("not" in v) return v.not === null ? row[k] != null : row[k] !== v.not;
      if ("gte" in v) return row[k] >= v.gte;
      if ("gt" in v) return row[k] != null && row[k] > v.gt;
      return true;
    }
    return (row[k] ?? null) === v;
  });
}
function table(name: string) {
  const rows = () => (H.db[name] ??= []);
  return {
    findMany: async (a: any = {}) => {
      let r = rows().filter((x) => m(x, a.where));
      if (a.orderBy?.activatedAt === "asc") r = [...r].sort((x, y) => +x.activatedAt - +y.activatedAt);
      return r.map((x) => ({ ...x }));
    },
    findFirst: async (a: any = {}) => {
      const x = rows().find((r) => m(r, a.where));
      if (!x) return null;
      return a.include?.channelAccount ? { ...x, channelAccount: { externalId: "ig-biz", credentials: {} } } : { ...x };
    },
    findUnique: async (a: any) => { const x = rows().find((r) => (a.where.id ? r.id === a.where.id : r.tenantId === a.where.tenantId)); return x ? { ...x } : null; },
    count: async (a: any = {}) => rows().filter((r) => m(r, a.where)).length,
    create: async (a: any) => {
      if (name === "automationRun" && rows().some((r) => r.flowId === a.data.flowId && r.eventKey === a.data.eventKey)) {
        throw Object.assign(new Error("unique"), { code: "P2002" });
      }
      const x = { id: `${name}_${++H.seq}`, createdAt: new Date(Date.now() + H.seq), startedAt: new Date(), ...a.data };
      rows().push(x);
      return { ...x };
    },
    createMany: async (a: any) => { for (const d of a.data) rows().push({ id: `${name}_${++H.seq}`, ...d }); return { count: a.data.length }; },
    update: async (a: any) => {
      const x = rows().find((r) => r.id === a.where.id);
      if (!x) throw new Error(`${name} ${a.where.id} not found`);
      Object.assign(x, a.data);
      return { ...x };
    },
    updateMany: async (a: any) => { const r = rows().filter((x) => m(x, a.where)); r.forEach((x) => Object.assign(x, a.data)); return { count: r.length }; },
  };
}

vi.mock("@chatcenter/shared", () => ({
  readDurableSetting: async () => null,
  writeDurableSetting: async () => undefined,
  settingCacheKey: (t: string, k: string) => `tenant:${t}:${k}`,
  shopifyApiVersion: () => "2026-07",
  checkShopifyResponseVersion: () => ({ ok: true, served: "2026-07" }),
  metaGraphBaseUrl: (legacy?: string) => legacy || "https://graph.facebook.com/v24.0",
  stripeVersionHeader: () => ({ "Stripe-Version": "2026-02-25.clover" }),
  prisma: {
    tenant: table("tenant"),
    channelAccount: table("channelAccount"),
    conversation: table("conversation"),
    chatbotFlow: table("chatbotFlow"),
    automationRun: table("automationRun"),
    automationRunStep: table("automationRunStep"),
    message: table("message"),
    contact: table("contact"),
    flowCanvas: table("flowCanvas"),
    instagramContent: table("instagramContent"),
    messageTemplate: { findFirst: async () => null },
  },
  getInternalServiceKey: () => "internal-key",
  getOutboundAdapter: () => ({
    sendPrivateReply: async (_c: any, _a: any, commentId: string, body: string, buttons?: any[]) => {
      if (H.failPrivateReply) return null;
      H.sent.push({ kind: "private_reply", body, extra: { commentId, buttons } });
      return { messageId: `mid.${++H.seq}`, recipientPsid: "psid-dana" };
    },
    sendPrivateReplyTemplate: async (_c: any, _a: any, commentId: string, card: any, buttons: any[]) => {
      if (H.failPrivateReply || H.failTemplate || (H.failGeneric && !("text" in card))) return null;
      H.sent.push({ kind: "private_template", body: "text" in card ? card.text : [card.title, card.subtitle].filter(Boolean).join(" "), extra: { commentId, buttons, template: "text" in card ? "button" : "generic" } });
      return { messageId: `mid.${++H.seq}`, recipientPsid: "psid-dana" };
    },
    sendCommentReply: async (_c: any, _a: any, commentId: string, body: string) => {
      H.sent.push({ kind: "comment_reply", body, extra: { commentId } });
      return `cmt.${++H.seq}`;
    },
    sendTextMessage: async (_c: any, _a: any, to: string, body: string) => { H.sent.push({ kind: "dm", body, extra: { to } }); return `mid.${++H.seq}`; },
    sendInteractiveMessage: async (_c: any, _a: any, to: string, body: string, buttons: any[]) => { H.sent.push({ kind: "dm_buttons", body, extra: { to, buttons } }); return `mid.${++H.seq}`; },
    // Only when a test turns it on (H.linkButtons): the older cases keep the links-as-text path they were written for.
    ...(H.linkButtons ? { sendButtonsWithLinks: async (_c: any, _a: any, to: string, body: string, buttons: any[]) => {
      if (H.linkButtons === "refuse") throw new Error("meta said no");
      H.sent.push({ kind: "dm_link_buttons", body, extra: { to, buttons } }); return `mid.${++H.seq}`;
    } } : {}),
  }),
  decryptCredentials: (x: any) => { if (H.decryptThrows) throw new Error("bad key"); return {}; },
  publishEvent: async () => undefined,
  flowResumeQueue: { add: async (_n: string, data: any, opts: any) => { H.queued.push({ data, opts }); } },
  notificationsQueue: { add: async () => undefined },
  describeSendError: () => ({ sendError: { message: "provider said no" }, errorMessage: "provider said no" }),
  safeFetch: vi.fn(),
}));

import { processCommentTrigger, pickPublicText, COMMENT_BRIDGE_WAIT_MAX_MS, templateCard, templateShapes, resumeJudgedComment } from "../services/comment-trigger.service";
import { generateOneShotReply } from "../services/ai-bot.service";
import { automationsForInbound, triggerMatches } from "../services/automation-runner.service";

const T = "T";
const e = (source: string, target: string, sourceHandle?: string) => ({ id: `${source}-${target}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) });
const trig = { id: "t", type: "automation_trigger", data: {} };

/** Public reply → private reply with buttons → wait → per button. */
const commentFlow = (o: any = {}) => ({
  id: "f_cmt", tenantId: T, isActive: true, triggerType: "comment_received", triggerConfig: {}, activatedAt: new Date(1000),
  nodes: [
    trig,
    { id: "pub", type: "send_comment_reply", data: { mode: "text", text: "Sent you a DM, @{{comment.from.username}}" } },
    { id: "b", type: "send_buttons", data: { text: "Hi {{first_name}}@{{comment.from.username}}, want the {{business_name}} price list?", buttons: [{ id: "yes", title: "Yes please" }] } },
    { id: "w", type: "wait_for_reply", data: { timeoutMs: 3 * 24 * 3_600_000 } },
    { id: "list", type: "send_message_text", data: { text: "Here it is, about \"{{comment.text}}\"" } },
    { id: "late", type: "send_message_text", data: { text: "Still interested?" } },
  ],
  edges: [e("t", "pub"), e("pub", "b"), e("b", "w"), e("w", "list", "btn:yes"), e("w", "late", "timeout")],
  ...o,
});

const job = (o: any = {}) => ({
  data: {
    tenantId: T, channel: "INSTAGRAM", channelAccountId: "ca1",
    comment: { commentId: "cm1", postId: "post1", text: "price please?", fromUserId: "ig-dana", fromUsername: "dana", timestamp: new Date().toISOString(), ...o },
  },
}) as any;

/** A legacy playbook comment_trigger that would answer ANY comment. */
const legacyCanvas = () => ({
  id: "canvas1", tenantId: T,
  nodes: [
    { id: "ct", type: "comment_trigger", data: { channel: "instagram", channelId: "ca1", postId: "", keywords: [] } },
    { id: "lt", type: "send_message_text", data: { text: "LEGACY" } },
  ],
  edges: [e("ct", "lt")],
});

beforeEach(() => {
  H.seq = 0; H.sent = []; H.queued = []; H.linkButtons = false; H.failPrivateReply = false; H.failTemplate = false; H.failGeneric = false;
  H.db = {
    tenant: [{ id: T, status: "ACTIVE", name: "Urban Supply" }],
    channelAccount: [{ id: "ca1", tenantId: T, isActive: true, externalId: "ig-biz", credentials: {} }],
    chatbotFlow: [commentFlow()],
    flowCanvas: [legacyCanvas()],
  };
});

describe("★ one run per comment", () => {
  it("runs once; a redelivered comment runs nothing; the playbook does not answer it too", async () => {
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.kind)).toEqual(["comment_reply", "private_template"]);
    expect(H.sent[0]).toMatchObject({ body: "Sent you a DM, @dana", extra: { commentId: "cm1" } });
    // A username is not a first name: {{first_name}} is empty on a comment.
    // Instagram's private reply carries real buttons as a generic template (2026-12-01, probed on prod).
    expect(H.sent[1]).toMatchObject({ body: "Hi @dana, want the Urban Supply price list?" });
    expect(H.sent[1]!.extra.buttons).toEqual([{ type: "postback", id: "yes", title: "Yes please" }]);
    expect(H.db.automationRun).toHaveLength(1);
    expect(H.db.automationRun![0]).toMatchObject({ triggerType: "comment_received", eventKey: "comment:cm1", answeredInbound: true });

    H.sent = [];
    await processCommentTrigger(job());
    expect(H.sent).toEqual([]); // not the automation, not LEGACY
    expect(H.db.automationRun).toHaveLength(1);
  });

  it("no automation accepts it → the playbook's comment trigger answers as before", async () => {
    H.db.chatbotFlow = [commentFlow({ triggerConfig: { postIds: ["other-post"] } })];
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.body)).toEqual(["LEGACY"]);
    expect(H.db.automationRun ?? []).toEqual([]);
  });
});

describe("matching", () => {
  const f = (triggerConfig: any) => ({ triggerType: "comment_received", triggerConfig });
  const ev = (o: any = {}) => ({ type: "comment_received" as const, channel: "INSTAGRAM", message: "what is the price?", postId: "post1", ...o });

  it("channel, chosen posts, keywords", () => {
    expect(triggerMatches(f({}), ev())).toBe(true);
    expect(triggerMatches(f({ channels: ["MESSENGER"] }), ev())).toBe(false);
    expect(triggerMatches(f({ postIds: ["post1", "post2"] }), ev())).toBe(true);
    expect(triggerMatches(f({ postIds: ["post2"] }), ev())).toBe(false);
    expect(triggerMatches(f({ keywords: ["price"], match: "contains" }), ev())).toBe(true);
    expect(triggerMatches(f({ keywords: ["shipping"], match: "contains" }), ev())).toBe(false);
  });

  it("the first one that went live wins", async () => {
    H.db.chatbotFlow = [
      commentFlow({ id: "f_new", activatedAt: new Date(5000), nodes: [trig, { id: "x", type: "send_comment_reply", data: { text: "NEW" } }], edges: [e("t", "x")] }),
      commentFlow({ id: "f_old", activatedAt: new Date(1000), nodes: [trig, { id: "x", type: "send_comment_reply", data: { text: "OLD" } }], edges: [e("t", "x")] }),
    ];
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.body)).toEqual(["OLD"]);
    expect(H.db.automationRun![0]).toMatchObject({ flowId: "f_old", status: "completed" });
  });
});

describe("★ parks in the DM, resumes on the reply", () => {
  it("parks on Wait for reply in the new conversation, run on it, timer inside the 24 h bridge", async () => {
    await processCommentTrigger(job());
    const run = H.db.automationRun![0];
    const conv = H.db.conversation![0];
    expect(run).toMatchObject({ status: "waiting", currentNodeId: "w", conversationId: conv.id });
    expect(conv).toMatchObject({
      channel: "INSTAGRAM", customerExternalId: "psid-dana", automationRunId: run.id, handledBy: "flow",
      chatbotFlowId: "f_cmt", chatbotNodeId: "w", flowVariables: expect.objectContaining({ __automationRunId: run.id, __automationPrevOwner: null }),
    });
    expect(conv.flowExpiresAt).toBeInstanceOf(Date);
    expect(H.queued).toHaveLength(1);
    expect(H.queued[0].data).toMatchObject({ conversationId: conv.id, flowId: "f_cmt", resumeNodeId: "w", timeout: true, automationRunId: run.id });
    // Asked for 3 days; Meta's bridge closes at 24 h.
    expect(H.queued[0].opts.delay).toBe(COMMENT_BRIDGE_WAIT_MAX_MS);
    expect(COMMENT_BRIDGE_WAIT_MAX_MS).toBeLessThan(24 * 3_600_000);
    const steps = H.db.automationRunStep!.map((s) => [s.nodeId, s.status]);
    expect(steps).toEqual([["pub", "ok"], ["b", "ok"], ["w", "waiting"]]);
  });

  it("★ the DM reply takes the tapped button's branch; the bridge marker is cleared", async () => {
    await processCommentTrigger(job());
    const conv = H.db.conversation![0];
    H.sent = [];
    const answered = await automationsForInbound({
      tenantId: T, conversation: { ...conv }, messageId: "m1", message: "Yes please", channel: "instagram", replyPayload: "yes",
    });
    expect(answered).toBe(true);
    // The DM walker reads the comment too.
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["dm", "Here it is, about \"price please?\""]]);
    expect(H.db.automationRun![0]).toMatchObject({ status: "completed" });
    expect(H.db.conversation![0]).toMatchObject({ automationRunId: null, flowExpiresAt: null });
  });
});

describe("★ a refused send", () => {
  it("is a failed step; the run ends failed and nothing parks", async () => {
    H.failPrivateReply = true;
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.kind)).toEqual(["comment_reply"]);
    expect(H.db.automationRun![0]).toMatchObject({ status: "failed", answeredInbound: true });
    expect(H.db.automationRunStep!.map((s) => [s.nodeId, s.status])).toEqual([["pub", "ok"], ["b", "failed"]]);
    expect(H.queued).toEqual([]);
    expect(H.db.conversation ?? []).toEqual([]);
  });
});

describe("★ 2026-10-14: page, message waits, file names", () => {
  it("a trigger that names a page runs only for comments that came in on it", async () => {
    H.db.chatbotFlow = [commentFlow({ triggerConfig: { channelAccountId: "other-page" } })];
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.body)).toEqual(["LEGACY"]);
    H.sent = [];
    H.db.chatbotFlow = [commentFlow({ triggerConfig: { channelAccountId: "ca1" } })];
    await processCommentTrigger(job({ commentId: "cm2" }));
    expect(H.sent.map((s) => s.kind)).toEqual(["comment_reply", "private_template"]);
  });

  it("a file's v2 fileName reaches the customer (it opens the DM when there is no caption)", async () => {
    H.db.chatbotFlow = [commentFlow({
      nodes: [{ id: "t", type: "automation_trigger", data: {} }, { id: "f", type: "send_message_file", data: { url: "https://x.test/p.pdf", fileName: "price-list.pdf" } }],
      edges: [e("t", "f")],
    })];
    await processCommentTrigger(job());
    expect(H.sent[0]).toMatchObject({ kind: "private_reply", body: "price-list.pdf" });
  });

  it("★ a message that waits for the reply parks like Wait for reply, with the bridge timer", async () => {
    H.db.chatbotFlow = [commentFlow({
      nodes: [
        { id: "t", type: "automation_trigger", data: {} },
        { id: "m", type: "send_message_text", data: { text: "Which size?", waitForReply: true, timeoutMs: 3 * 24 * 3_600_000 } },
        { id: "after", type: "send_message_text", data: { text: "Thanks" } },
      ],
      edges: [e("t", "m"), e("m", "after")],
    })];
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.body)).toEqual(["Which size?"]);
    expect(H.db.automationRun![0].status).toBe("waiting");
    expect(H.queued[0]).toMatchObject({ data: { resumeNodeId: "m", timeout: true } });
    expect(H.queued[0].opts.delay).toBeLessThan(24 * 3_600_000);
  });
});

describe("★ the comment reply step: where it goes and the AI's instructions (2026-12-01, Omer)", () => {
  const one = (data: any) => [commentFlow({ nodes: [{ ...trig, data: { ...trig.data, postCaption: "משטח הזזה חדש" } }, { id: "r", type: "send_comment_reply", data }], edges: [e("t", "r")] })];
  it("ai, both: two generations, each told its target, the instructions and the post's caption; public then the private reply", async () => {
    const gen = vi.mocked(generateOneShotReply);
    gen.mockClear();
    gen.mockImplementationOnce(async () => "short public").mockImplementationOnce(async () => "fuller private");
    H.db.chatbotFlow = one({ mode: "ai", agentId: "maya", replyIn: "both", instructions: "invite to DM, no discounts" });
    await processCommentTrigger(job());
    expect(gen.mock.calls.map((c) => (c[3] as any).comment)).toEqual([
      { target: "public", instructions: "invite to DM, no discounts", postCaption: "משטח הזזה חדש" },
      { target: "dm", instructions: "invite to DM, no discounts", postCaption: "משטח הזזה חדש" },
    ]);
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["comment_reply", "short public"], ["private_reply", "fuller private"]]);
    const step = H.db.automationRunStep!.find((s) => s.nodeId === "r");
    expect(step.output).toMatchObject({ generated: true, usedFallback: false, public: { text: "short public", ok: true }, dm: { text: "fuller private", ok: true } });
  });
  it("text, dm: the DM text as Meta's private reply, no public reply", async () => {
    H.db.chatbotFlow = one({ mode: "text", replyIn: "dm", text: "public text", dmText: "Hi {{comment.from.username}}, details inside" });
    await processCommentTrigger(job());
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["private_reply", "Hi dana, details inside"]]);
  });
  it("absent replyIn is today's public reply; a failed generation sends the fallback, marked", async () => {
    const gen = vi.mocked(generateOneShotReply);
    gen.mockImplementationOnce(async () => null);
    H.db.chatbotFlow = one({ mode: "ai", agentId: "maya", fallbackText: "Thanks! Sent you a DM" });
    await processCommentTrigger(job());
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["comment_reply", "Thanks! Sent you a DM"]]);
    expect(H.db.automationRunStep!.find((s) => s.nodeId === "r").output).toMatchObject({ usedFallback: true });
  });
});

describe("★ Omer's comment flow on Instagram (2026-12-01): reply, Buttons with a branch per button, then a message", () => {
  const omer = (channel = "INSTAGRAM") => [commentFlow({
    nodes: [
      trig,
      { id: "pub", type: "send_comment_reply", data: { mode: "text", text: "Thanks!" } },
      { id: "b", type: "send_buttons", data: { text: "thanks for commenting, would you like to talk with us?", timeoutMinutes: 1440, buttons: [{ id: "yes", type: "reply", title: "yes!" }, { id: "site", type: "url", title: "Our site", url: "https://shop.example/" }] } },
      { id: "go", type: "send_message_text", data: { text: "Go Ahead!" } },
    ],
    edges: [e("t", "pub"), e("pub", "b"), e("b", "go", "btn:yes")],
    triggerConfig: {},
  })];
  it("★ the private reply is a template with a real button and the link button; the run waits on the buttons step", async () => {
    H.db.chatbotFlow = omer();
    await processCommentTrigger(job());
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([
      ["comment_reply", "Thanks!"],
      ["private_template", "thanks for commenting, would you like to talk with us?"],
    ]);
    expect(H.sent[1].extra.buttons).toEqual([{ type: "postback", id: "yes", title: "yes!" }, { type: "web_url", url: "https://shop.example/", title: "Our site" }]);
    const conv = H.db.conversation![0];
    expect(conv).toMatchObject({ chatbotNodeId: "b", customerExternalId: "psid-dana" });
    expect(H.db.automationRun![0]).toMatchObject({ status: "waiting", currentNodeId: "b" });
    // Its own timeout (a day), inside Meta's 24 h bridge.
    expect(H.queued[0].data).toMatchObject({ resumeNodeId: "b", timeout: true });
    expect(H.queued[0].opts.delay).toBe(Math.min(1440 * 60_000, COMMENT_BRIDGE_WAIT_MAX_MS));
  });
  it("★ P0 12-18: the private reply's Meta id is remembered at send time, so its echo is never read as a person", async () => {
    H.db.chatbotFlow = omer();
    H.remembered = [];
    await processCommentTrigger(job());
    // The comment reply is public (not echoed as a DM); the private reply template is the one DM sent.
    expect(H.remembered).toHaveLength(2);
    expect(H.remembered[0]).toMatch(/^mid\.\d+$/);
    // And "we just wrote to this customer", for the flow-text check on the echo (two minutes).
    expect(H.remembered[1]).toBe(`activity:${T}:psid-dana`);
  });
  it("★ a tap on the button (postback, payload = its id) takes btn:yes and 'Go Ahead!' is sent", async () => {
    H.db.chatbotFlow = omer();
    await processCommentTrigger(job());
    const conv = H.db.conversation![0];
    H.sent = [];
    expect(await automationsForInbound({ tenantId: T, conversation: { ...conv }, messageId: "m1", message: "yes!", channel: "instagram", replyPayload: "yes" })).toBe(true);
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["dm", "Go Ahead!"]]);
  });
  it("Meta refuses the template: the text with the buttons as lines, nothing lost", async () => {
    H.failTemplate = true;
    H.db.chatbotFlow = omer();
    await processCommentTrigger(job());
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([
      ["comment_reply", "Thanks!"],
      ["private_reply", "thanks for commenting, would you like to talk with us?\n\nOur site https://shop.example/\n\nyes!"],
    ]);
  });
  it("★ shani-social's ~250-character message: a button template (text up to 640) with the real button", async () => {
    const long = "היי! תודה על התגובה 💛 ".repeat(11).trim();
    expect(long.length).toBeGreaterThan(160);
    H.db.chatbotFlow = [commentFlow({ nodes: [trig, { id: "b", type: "send_buttons", data: { text: long, buttons: [{ id: "b1", title: "שלחי לי !" }] } }, { id: "w", type: "wait_for_reply", data: { timeoutMs: 60_000 } }], edges: [e("t", "b"), e("b", "w")] })];
    await processCommentTrigger(job());
    expect(H.sent[0]).toMatchObject({ kind: "private_template", body: long, extra: { template: "button", buttons: [{ type: "postback", id: "b1", title: "שלחי לי !" }] } });
  });
  it("a short message whose generic card Meta refuses: the button template next", async () => {
    H.failGeneric = true;
    H.db.chatbotFlow = omer();
    await processCommentTrigger(job());
    expect(H.sent[1]).toMatchObject({ kind: "private_template", extra: { template: "button" } });
  });
  it("the shapes: the generic card when it fits, then the button template up to 640; longer goes as text lines", async () => {
    const long = "א".repeat(60) + " " + "ב".repeat(60) + " " + "ג".repeat(60);
    expect(templateShapes("short").map((x) => x.kind)).toEqual(["generic", "button"]);
    expect(templateShapes(long).map((x) => x.kind)).toEqual(["button"]);
    expect(templateShapes("א".repeat(700))).toEqual([]);
    expect(templateCard(long)).toBeNull();
    expect(templateCard("short")).toEqual({ title: "short" });
    expect(templateCard("מילה ".repeat(25).trim())).toMatchObject({ title: expect.any(String), subtitle: expect.any(String) });
  });
  it("★ the typed 'yes!' takes btn:yes and 'Go Ahead!' is sent", async () => {
    H.db.chatbotFlow = omer();
    await processCommentTrigger(job());
    const conv = H.db.conversation![0];
    H.sent = [];
    const answered = await automationsForInbound({ tenantId: T, conversation: { ...conv }, messageId: "m1", message: "yes!", channel: "instagram" });
    expect(answered).toBe(true);
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["dm", "Go Ahead!"]]);
    expect(H.db.automationRun![0]).toMatchObject({ status: "completed" });
  });
  it("Messenger keeps real quick replies on the private reply", async () => {
    H.db.chatbotFlow = omer();
    await processCommentTrigger({ data: { ...job().data, channel: "MESSENGER" } } as any);
    const pr = H.sent.find((s) => s.kind === "private_reply")!;
    expect(pr.extra.buttons).toEqual([{ id: "yes", title: "yes!" }]);
  });
});

describe("★ the AI employee takes the DM after the comment steps (2026-12-01, Omer)", () => {
  it("right after the public reply: the employee writes the first DM (the private reply) and owns the conversation, with the comment's story", async () => {
    const gen = vi.mocked(generateOneShotReply);
    gen.mockClear();
    gen.mockImplementationOnce(async () => "Hi Dana! Happy to help with the price");
    H.db.chatbotFlow = [commentFlow({
      nodes: [{ ...trig, data: { postCaption: "New stand" } }, { id: "pub", type: "send_comment_reply", data: { mode: "text", text: "Thanks! Sent you a DM" } }, { id: "ai", type: "hand_to_ai", data: { aiAgentId: "maya" } }],
      edges: [e("t", "pub"), e("pub", "ai")],
    })];
    await processCommentTrigger(job());
    expect((gen.mock.calls[0][3] as any).comment).toMatchObject({ target: "dm", postCaption: "New stand" });
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["comment_reply", "Thanks! Sent you a DM"], ["private_reply", "Hi Dana! Happy to help with the price"]]);
    const conv = H.db.conversation![0];
    expect(conv).toMatchObject({ customerExternalId: "psid-dana", assignedAiAgentId: "maya", handledBy: "ai_agent", chatbotNodeId: null, automationRunId: null });
    expect(conv.flowVariables.__commentContext).toMatchObject({ commentText: "price please?", postCaption: "New stand", publicReply: "Thanks! Sent you a DM", dms: ["Hi Dana! Happy to help with the price"] });
    expect(H.db.message!.filter((m) => m.conversationId === conv.id).map((m) => [m.direction, m.body])).toEqual([["OUTBOUND", "Hi Dana! Happy to help with the price"]]);
    expect(H.db.automationRun![0]).toMatchObject({ status: "completed" });
  });
  it("after a DM was sent: no second DM (Meta allows none before the customer answers); the employee answers their next message", async () => {
    const gen = vi.mocked(generateOneShotReply);
    gen.mockClear();
    H.db.chatbotFlow = [commentFlow({
      nodes: [trig, { id: "dm", type: "send_message_text", data: { text: "Hi! What would you like to know?" } }, { id: "ai", type: "hand_to_ai", data: { aiAgentId: "maya" } }],
      edges: [e("t", "dm"), e("dm", "ai")],
    })];
    await processCommentTrigger(job());
    expect(gen).not.toHaveBeenCalled();
    expect(H.sent.map((s) => s.kind)).toEqual(["private_reply"]);
    expect(H.db.conversation![0]).toMatchObject({ assignedAiAgentId: "maya", handledBy: "ai_agent" });
    expect(H.db.conversation![0].flowVariables.__commentContext.dms).toEqual(["Hi! What would you like to know?"]);
  });
  it("a parked DM keeps the story for whoever answers next", async () => {
    await processCommentTrigger(job());
    const conv = H.db.conversation![0];
    expect(conv.flowVariables.__commentContext).toMatchObject({ commentText: "price please?", publicReply: expect.any(String) });
    expect(conv.flowVariables.__commentContext.dms.length).toBe(1);
  });
});


describe("★ prod shani-social (2026-12-01): a playbook comment flow, Buttons then Wait for reply, and the guide link", () => {
  // The playbook's comment_trigger in a flow (no automation run), an older graph: one edge out of the wait, no handle.
  const playbook = () => ({
    id: "f_legacy", tenantId: T, isActive: true, triggerType: null, triggerConfig: null,
    nodes: [
      { id: "ct", type: "comment_trigger", data: { channelId: "ca1" } },
      { id: "pub", type: "send_comment_reply", data: { mode: "text", text: "שלחתי לך הודעה" } },
      { id: "b", type: "send_buttons", data: { text: "רוצה את המדריך?", buttons: [{ id: "b1", title: "שלחי לי !" }] } },
      { id: "w", type: "wait_for_reply", data: { timeoutMs: 432000000 } },
      { id: "link", type: "send_message_text", data: { text: "הנה המדריך: https://guide.example/x" } },
    ],
    edges: [e("ct", "pub"), e("pub", "b"), e("b", "w"), { id: "w-link", source: "w", target: "link" }],
  });
  it("the walk parks on the wait in the DM conversation: the flow and the node are on it", async () => {
    H.db.chatbotFlow = [playbook()]; H.db.flowCanvas = [];
    await processCommentTrigger(job());
    expect(H.sent.map((s) => s.kind)).toEqual(["comment_reply", "private_template"]);
    expect(H.db.conversation![0]).toMatchObject({ chatbotFlowId: "f_legacy", chatbotNodeId: "w", customerExternalId: "psid-dana" });
  });
  it("★ her typed 'שלחי לי' (the title without its '!') resumes it down the wait's one edge: the link is sent", async () => {
    H.db.chatbotFlow = [playbook()]; H.db.flowCanvas = [];
    await processCommentTrigger(job());
    const conv = H.db.conversation![0];
    H.sent = [];
    const { executeSubFlow } = await import("../services/flow-executor.service");
    await executeSubFlow({ tenantId: T, conversationId: conv.id, message: "שלחי לי", channel: "instagram", flowId: "f_legacy", resumeNodeId: "w" });
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["dm", "הנה המדריך: https://guide.example/x"]]);
  });
  it("★ her tap on the template's button (payload b1) resumes down the wait's one edge: the link is sent", async () => {
    H.db.chatbotFlow = [playbook()]; H.db.flowCanvas = [];
    await processCommentTrigger(job());
    expect(H.sent[1]).toMatchObject({ kind: "private_template", extra: { buttons: [{ type: "postback", id: "b1", title: "שלחי לי !" }] } });
    const conv = H.db.conversation![0];
    H.sent = [];
    const { executeSubFlow } = await import("../services/flow-executor.service");
    await executeSubFlow({ tenantId: T, conversationId: conv.id, message: "שלחי לי !", channel: "instagram", flowId: "f_legacy", resumeNodeId: "w", replyPayload: "b1" });
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["dm", "הנה המדריך: https://guide.example/x"]]);
  });
  it("★ a second comment by her on the same post while it waits sends nothing again", async () => {
    H.db.chatbotFlow = [playbook()]; H.db.flowCanvas = [];
    await processCommentTrigger(job());
    H.sent = [];
    await processCommentTrigger(job({ commentId: "cm2" }));
    expect(H.sent).toEqual([]);
    // Another commenter is answered as usual.
    await processCommentTrigger(job({ commentId: "cm3", fromUserId: "ig-noa", fromUsername: "noa" }));
    expect(H.sent.map((s) => s.kind)).toEqual(["comment_reply", "private_template"]);
  });
});


describe("★ AI decides on the comment (P4, 2026-12-14)", () => {
  const judgeFlow = (data: any = {}, extraNodes: any[] = [], extraEdges: any[] = []) => ({
    id: "f_judge", tenantId: T, isActive: true, triggerType: "comment_received", triggerConfig: {}, activatedAt: new Date(1000),
    nodes: [trig, { id: "j", type: "ai_comment_judge", data }, ...extraNodes],
    edges: [e("t", "j"), ...extraEdges],
  });
  const publicThenDm = [
    { id: "pub", type: "send_comment_reply", data: { mode: "text", replyIn: "both", text: "{{judge.publicText}}", dmText: "{{judge.dmText}}" } },
  ];
  let calls: any[];
  const judgeSays = (o: any) => vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return { ok: true, json: async () => o } as any; }));
  const steps = () => (H.db.automationRunStep ?? []).filter((x: any) => x.nodeId === "j");
  beforeEach(() => { calls = []; H.db.flowCanvas = []; });

  it("watch mode (the default): the decision is logged as a proposal, nothing is sent", async () => {
    H.db.chatbotFlow = [judgeFlow({}, publicThenDm, [e("j", "pub", "public_dm")])];
    judgeSays({ outcome: "public_dm", publicText: "שלחתי לך הודעה 💌", dmText: "היי! אשמח לעזור", reason: "price" });
    await processCommentTrigger(job());
    expect(H.sent).toEqual([]);
    expect(calls[0].url).toMatch(/\/internal\/comment-judge$/);
    expect(calls[0].headers).toMatchObject({ "X-Internal-Key": "internal-key", "x-tenant-id": T });
    expect(calls[0].body).toMatchObject({ comment: "price please?", policy: { noPricesInPublic: true } });
    expect(steps()).toHaveLength(1);
    expect(steps()[0]).toMatchObject({ branch: "public_dm", output: { action: "proposed", decidedBy: "model", mode: "watch", publicText: "שלחתי לך הודעה 💌" } });
  });

  it("live: the outcome's branch runs, with the judge's texts as variables", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live" }, publicThenDm, [e("j", "pub", "public_dm")])];
    judgeSays({ outcome: "public_dm", publicText: "שלחתי לך הודעה 💌", dmText: "היי! אשמח לעזור", reason: "price" });
    await processCommentTrigger(job());
    expect(H.sent.map((x) => [x.kind, x.body])).toEqual([["comment_reply", "שלחתי לך הודעה 💌"], ["private_reply", "היי! אשמח לעזור"]]);
    expect(steps()[0]).toMatchObject({ branch: "public_dm", output: { action: "decided", decidedBy: "model" } });
  });

  it("★ the same comment twice (a Meta retry): one judgement, one reply", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live" }, publicThenDm, [e("j", "pub", "public_dm")])];
    judgeSays({ outcome: "public_dm", publicText: "שלחתי לך הודעה", dmText: "היי", reason: "price" });
    await processCommentTrigger(job());
    await processCommentTrigger(job());
    expect(calls).toHaveLength(1);
    expect(steps()).toHaveLength(1);
    expect(H.sent.filter((x) => x.kind === "comment_reply")).toHaveLength(1);
  });

  it("hide is only proposed, even live: nothing sent, nothing hidden", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live" }, publicThenDm, [e("j", "pub", "hide")])];
    judgeSays({ outcome: "hide", publicText: null, dmText: null, reason: "spam" });
    await processCommentTrigger(job({ text: "check my profile for free followers" }));
    expect(H.sent).toEqual([]);
    expect(steps()[0]).toMatchObject({ branch: "hide", output: { action: "proposed", proposedOnly: true } });
  });

  it("a rule decides before the model: a complaint goes to a person, no model call", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live", rules: [{ id: "r-complaint", when: { intents: ["complaint"] }, then: { action: "person" } }] })];
    judgeSays({ outcome: "public", publicText: "x", dmText: null, reason: "x" });
    await processCommentTrigger(job({ text: "ההזמנה שלי לא הגיעה כבר שבועיים" }));
    expect(calls).toEqual([]);
    expect(steps()[0]).toMatchObject({ branch: "person", output: { decidedBy: "rule", ruleId: "r-complaint" } });
  });

  it("a rule moves the person to DM: the AI employee writes the first DM and takes the conversation", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live", aiAgentId: "agent1", rules: [{ id: "r-size", when: { intents: ["size"] }, then: { action: "dm_to_ai" } }] })];
    judgeSays({ outcome: "public", publicText: "x", dmText: null, reason: "x" });
    await processCommentTrigger(job({ text: "יש במידה 38?" }));
    expect(calls).toEqual([]);
    expect(generateOneShotReply).toHaveBeenCalled();
    expect(H.sent.map((x) => [x.kind, x.body])).toEqual([["private_reply", "AI says hi"]]);
    expect(H.db.conversation!.find((c: any) => c.customerExternalId === "psid-dana")).toMatchObject({ assignedAiAgentId: "agent1", handledBy: "ai_agent" });
  });

  it("the judge fails or times out: none, logged as an error, nothing sent", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live" }, publicThenDm, [e("j", "pub", "none")])];
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("timeout"); }));
    await processCommentTrigger(job());
    expect(H.sent).toEqual([]);
    expect(steps()[0]).toMatchObject({ branch: "none", output: { decidedBy: "error" } });
  });

  it("our own account's comment: none, no model call", async () => {
    H.db.chatbotFlow = [judgeFlow({ mode: "live" })];
    judgeSays({ outcome: "public", publicText: "x", dmText: null, reason: "x" });
    await processCommentTrigger(job({ fromUserId: "ig-biz" }));
    expect(calls).toEqual([]);
    expect(steps()[0]).toMatchObject({ branch: "none", output: { decidedBy: "own_comment" } });
  });
});


describe("★ approving a watched proposal (P4 phase 2)", () => {
  const flow = (nodes: any[] = [], edges: any[] = []) => ({
    id: "f_judge", tenantId: T, isActive: true, triggerType: "comment_received", triggerConfig: {}, activatedAt: new Date(1000),
    nodes: [trig, { id: "j", type: "ai_comment_judge", data: {} }, ...nodes],
    edges: [e("t", "j"), ...edges],
  });
  const both = [{ id: "pub", type: "send_comment_reply", data: { mode: "text", replyIn: "both", text: "{{judge.publicText}}", dmText: "{{judge.dmText}}" } }];
  const says = (o: any) => vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => o }) as any));
  const step = () => H.db.automationRunStep!.find((x: any) => x.nodeId === "j");
  const runId = () => H.db.automationRun![0].id;
  beforeEach(() => { H.db.flowCanvas = []; H.db.chatbotFlow = [flow(both, [e("j", "pub", "public_dm")])]; says({ outcome: "public_dm", publicText: "שלחתי לך הודעה", dmText: "היי, אשמח לעזור", reason: "price" }); });

  it("approved: the stored texts go out once, the step says who approved; a second approval does nothing", async () => {
    await processCommentTrigger(job());
    expect(H.sent).toEqual([]);
    expect(step().output.source.comment).toMatchObject({ commentId: "cm1", postId: "post1", fromUserId: "ig-dana" });
    // The model is not asked again: its decision is what was approved.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("must not be called"); }));
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "admin1" })).toBe("approved");
    expect(H.sent.map((x) => [x.kind, x.body])).toEqual([["comment_reply", "שלחתי לך הודעה"], ["private_reply", "היי, אשמח לעזור"]]);
    expect(step()).toMatchObject({ status: "ok", output: { action: "approved", approvedBy: "admin1" } });
    expect(H.db.automationRunStep!.filter((x: any) => x.nodeId === "pub")).toHaveLength(1);
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "admin1" })).toBe("not_proposed");
    expect(H.sent).toHaveLength(2);
  });

  it("re-checked at approval: older than 7 days, or a private reply already sent: nothing goes out", async () => {
    await processCommentTrigger(job({ timestamp: new Date(Date.now() - 8 * 24 * 3600_000).toISOString() }));
    // The judge itself already moved an old comment's public_dm to public; force the stored outcome back to test the re-check.
    Object.assign(step().output, { outcome: "public_dm", dmText: "היי" });
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" })).toBe("too_old");
    expect(step()).toMatchObject({ status: "failed", output: { action: "approve_too_old" } });

    H.db.automationRun = []; H.db.automationRunStep = []; H.sent = [];
    await processCommentTrigger(job({ commentId: "cm2" }));
    H.db.automationRun![0].conversationId = "conv-dm";
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" })).toBe("already_dm");
    expect(H.sent).toEqual([]);
  });

  it("a throw after the claim (decryption fails): settled failed with the error, never left approving", async () => {
    await processCommentTrigger(job());
    H.decryptThrows = true;
    try {
      H.db.channelAccount![0].credentials = "enc:xyz";
      expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" })).toBe("send_failed");
    } finally { H.decryptThrows = false; }
    expect(step()).toMatchObject({ status: "failed", output: { action: "approve_send_failed", error: "bad key", approvedBy: "a" } });
    expect(H.sent).toEqual([]);
  });

  it("a comment with no stored time is passed on as unknown, not made brand new", async () => {
    await processCommentTrigger(job({ timestamp: undefined }));
    expect(step().output.source.comment.timestamp).toBeUndefined();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" });
    warn.mockRestore();
    expect(step().output.action).toBe("approved");
  });

  it("hide approved: recorded, nothing hidden or sent; Meta refusing the send: failed, not retried", async () => {
    says({ outcome: "hide", publicText: null, dmText: null, reason: "spam" });
    await processCommentTrigger(job());
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" })).toBe("approved");
    expect(H.sent).toEqual([]);

    H.db.automationRun = []; H.db.automationRunStep = [];
    H.db.chatbotFlow = [flow([{ id: "dm", type: "send_message_text", data: { text: "{{judge.dmText}}" } }], [e("j", "dm", "dm")])];
    says({ outcome: "dm", publicText: null, dmText: "היי", reason: "r" });
    await processCommentTrigger(job({ commentId: "cm3" }));
    H.failPrivateReply = true;
    expect(await resumeJudgedComment({ tenantId: T, runId: runId(), nodeId: "j", by: "a" })).toBe("send_failed");
    expect(step()).toMatchObject({ status: "failed", output: { action: "approve_send_failed" } });
  });
});


describe("★ the public reply's other wordings (2026-12-15, Omer)", () => {
  const one = (data: any) => [commentFlow({ nodes: [trig, { id: "r", type: "send_comment_reply", data }], edges: [e("t", "r")] })];
  it("picks uniformly among text and the non-empty variants; empty ones are never picked", () => {
    const d = { text: "A", textVariants: ["B", "  ", "", "C", null] };
    expect([0, 0.34, 0.67, 0.999].map((r) => pickPublicText(d, () => r))).toEqual(["A", "B", "C", "C"]);
    const seen = new Set(Array.from({ length: 300 }, () => pickPublicText(d)));
    expect([...seen].sort()).toEqual(["A", "B", "C"]);
    // An empty main text still leaves the variants.
    expect(pickPublicText({ text: "", textVariants: ["only"] }, () => 0.5)).toBe("only");
  });
  it("a legacy row with no variants sends its text, every time", async () => {
    expect(pickPublicText({ text: "Thanks!" }, () => 0.99)).toBe("Thanks!");
    H.db.chatbotFlow = one({ mode: "text", text: "Thanks @{{comment.from.username}}!" });
    await processCommentTrigger(job());
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["comment_reply", "Thanks @dana!"]]);
  });
  it("the picked variant is interpolated; the DM text is never a variant", async () => {
    const spy = vi.spyOn(Math, "random").mockReturnValue(0.9);
    try {
      H.db.chatbotFlow = one({ mode: "text", replyIn: "both", text: "First", textVariants: ["Second @{{comment.from.username}}"], dmText: "The DM" });
      await processCommentTrigger(job());
    } finally { spy.mockRestore(); }
    expect(H.sent.map((s) => [s.kind, s.body])).toEqual([["comment_reply", "Second @dana"], ["private_reply", "The DM"]]);
  });
});

describe("★ link buttons in an Instagram comment flow (2026-12-15, Omer)", () => {
  const flow = () => [commentFlow({
    nodes: [
      trig,
      { id: "b", type: "send_buttons", data: { text: "Want the guide?", buttons: [{ id: "yes", title: "Yes" }, { id: "u", type: "url", title: "Shop", url: "https://shop.example/a" }] } },
      { id: "b2", type: "send_buttons", data: { text: "And the sizes:", buttons: [{ id: "u2", type: "url", title: "Sizes", url: "https://shop.example/sizes" }] } },
    ],
    edges: [e("t", "b"), e("b", "b2")],
  })];
  it("the private reply carries the link as a web_url button; a later DM sends it as a link button", async () => {
    H.linkButtons = true;
    H.db.chatbotFlow = flow();
    await processCommentTrigger(job());
    expect(H.sent[0]).toMatchObject({ kind: "private_template", extra: { buttons: [{ type: "postback", id: "yes", title: "Yes" }, { type: "web_url", url: "https://shop.example/a", title: "Shop" }] } });
    expect(H.sent[1]).toMatchObject({ kind: "dm_link_buttons", body: "And the sizes:", extra: { to: "psid-dana", buttons: [{ type: "url", title: "Sizes", url: "https://shop.example/sizes" }] } });
  });
  it("a later DM whose link buttons Meta refuses goes as text with the link", async () => {
    H.linkButtons = "refuse";
    H.db.chatbotFlow = flow();
    await processCommentTrigger(job());
    expect(H.sent[1]).toMatchObject({ kind: "dm", body: "And the sizes:\n\nSizes https://shop.example/sizes" });
  });
});
