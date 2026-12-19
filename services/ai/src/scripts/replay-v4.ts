/**
 * Replay past conversations through reply engine v4, turn by turn, as shadow (2026-12-19, Omer: "check backwards").
 * Runs INSIDE the ai container:
 *
 *   npx tsx src/scripts/replay-v4.ts --ids /path/conv_ids.txt [--limit N] [--dry-run]
 *
 * For each conversation (in the file's order), each turn v3 answered (its ai.reply_engine_v3 row: the customer
 * messages it answered; an older engine's AI reply: the customer messages since the last outbound one) is run once
 * through runV4Turn, mode "shadow", with the history cut at that turn (what v3 saw). One normal ai.v4.turn audit
 * row per turn: turnId "replay:<v3 audit id | AI message id>", v3 = what was really sent, replay: true.
 *   - Lane shadow: tools sandboxed (writes simulated), nothing sent, no conversation state written.
 *   - Platform-paid (usage "_shadow"), never the tenant's. The clock is the turn's own time; the catalogue,
 *     knowledge, state and the employee's settings are TODAY's (a paused employee now gives "silent").
 *   - Strictly one turn at a time in one process, ENGINE_V4_REPLAY_GAP_MS between turns (default 300).
 *   - Its own cap for the whole run: ENGINE_V4_REPLAY_MAX_TOKENS (default 25000000); at the cap it stops cleanly.
 *   - Resumable: a turnId that already has an ai.v4.turn row is skipped (unless that row's outcome is error).
 *   - The employee: the conversation's assigned AI employee, else the tenant's first ACTIVE one (as replay-v2).
 *   - --dry-run counts the turns (and the ones already done) and calls no model.
 * The console prints numbers and ids only (no customer text).
 */
import fs from "fs";
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { initAIService } from "../services/ai.service";
import "../services/connectors";
import { warmWooCachesOnce } from "../services/woo-cache-warmer.service";
import { runV4Turn } from "../services/reply-engine/v4/engine";
import { extractTurns, replayBudget, replayClock, type ReplayTurn } from "../services/reply-engine/v4/replay";

interface Args { ids: string; limit: number | null; dry: boolean }
function parseArgs(argv: string[]): Args {
  const a: Args = { ids: "", limit: null, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--ids") a.ids = argv[++i] ?? "";
    else if (k === "--limit") a.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (k === "--dry-run" || k === "--dry") a.dry = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.ids) throw new Error("--ids <file of conversation ids> is required");
  return a;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function turnsOf(conversationId: string): Promise<{ tenantId: string; aiAgentId: string | null; turns: ReplayTurn[]; done: Set<string> } | null> {
  const conv: any = await withCrossTenantAccess(() => prisma.conversation.findFirst({ where: { id: conversationId }, select: { id: true, tenantId: true, assignedAiAgentId: true } }));
  if (!conv) return null;
  const tenantId = conv.tenantId;
  // The employee, as replay-v2: the conversation's assigned AI employee, else the tenant's first ACTIVE one, else its
  // first one at all (a paused employee then gives "silent", as live would today).
  const aiAgentId: string | null = conv.assignedAiAgentId
    ?? (await prisma.aIAgent.findFirst({ where: { tenantId, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true } }))?.id
    ?? (await prisma.aIAgent.findFirst({ where: { tenantId }, orderBy: { createdAt: "asc" }, select: { id: true } }))?.id
    ?? null;
  const [messages, v3Rows, v4Rows] = await Promise.all([
    prisma.message.findMany({ where: { tenantId, conversationId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, direction: true, body: true, createdAt: true, metadata: true, mediaUrl: true } as any }),
    prisma.auditLog.findMany({ where: { tenantId, action: "ai.reply_engine_v3", targetId: conversationId }, orderBy: { createdAt: "asc" }, select: { id: true, createdAt: true, metadata: true } }),
    prisma.auditLog.findMany({ where: { tenantId, action: "ai.v4.turn", targetId: conversationId }, select: { metadata: true } }),
  ]);
  // Done = a replay row that did not end in error (an errored turn runs again on the next run).
  const done = new Set<string>((v4Rows as any[]).filter((r) => r.metadata?.outcome !== "error").map((r) => String(r.metadata?.turnId ?? "")).filter((x) => x.startsWith("replay:")));
  return { tenantId, aiAgentId, turns: extractTurns(conversationId, messages as any[], v3Rows as any[]), done };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const gapMs = Math.max(0, Number(process.env.ENGINE_V4_REPLAY_GAP_MS ?? "") || 300);
  const rawCap = String(process.env.ENGINE_V4_REPLAY_MAX_TOKENS ?? "").trim();
  const cap = rawCap && Number.isFinite(Number(rawCap)) && Number(rawCap) > 0 ? Math.round(Number(rawCap)) : 25_000_000;
  const ids = [...new Set(fs.readFileSync(args.ids, "utf8").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
  console.log(`[replay-v4] conversations=${ids.length} gapMs=${gapMs} capTokens=${cap}${args.limit != null ? ` limit=${args.limit}` : ""}${args.dry ? " DRY" : ""}`);

  if (!args.dry) {
    if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set: run this inside the ai container");
    initAIService({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL || undefined,
      defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined,
      defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined,
    });
  }

  const budget = replayBudget(cap);
  const counts = { conversations: 0, missing: 0, turns: 0, alreadyDone: 0, ran: 0, failed: 0, fromV3: 0, fromAiMessage: 0 };
  const outcomes: Record<string, number> = {};
  const warmed = new Set<string>();
  let stopped: string | null = null;

  outer: for (const conversationId of ids) {
    const got = await turnsOf(conversationId).catch((e) => { console.log(`[replay-v4] conv=${conversationId} read failed: ${String(e?.message ?? e).slice(0, 160)}`); return null; });
    if (!got) { counts.missing++; continue; }
    counts.conversations++;
    for (const turn of got.turns) {
      counts.turns++;
      if (turn.source === "v3_audit") counts.fromV3++; else counts.fromAiMessage++;
      if (got.done.has(turn.turnId)) { counts.alreadyDone++; continue; }
      if (args.dry) continue;
      if (args.limit != null && counts.ran + counts.failed >= args.limit) { stopped = `limit ${args.limit}`; break outer; }
      if (budget.full()) { stopped = `token cap ${cap} reached (${budget.used()})`; break outer; }
      // This is its own process: warm a tenant's store caches once, as the server's warmer has (replay-v2 does the same).
      if (!warmed.has(got.tenantId)) {
        warmed.add(got.tenantId);
        await withCrossTenantAccess(() => warmWooCachesOnce({ tenants: async () => [got.tenantId], scope: "all" })).catch(() => []);
      }
      try {
        const r = await runV4Turn(
          { tenantId: got.tenantId, ...(got.aiAgentId ? { aiAgentId: got.aiAgentId } : {}), conversationId, inboundIds: turn.inboundIds, turnId: turn.turnId, mode: "shadow", v3: turn.v3, replay: true },
          { budget, now: replayClock(turn.at) },
        );
        counts.ran++;
        outcomes[r.trace.outcome] = (outcomes[r.trace.outcome] ?? 0) + 1;
        console.log(`[replay-v4] ${counts.ran + counts.failed} conv=${conversationId} turn=${turn.turnId} outcome=${r.trace.outcome} rule=${r.trace.policy.rule} ms=${r.trace.ms} tokens=${budget.used()}`);
      } catch (e: any) {
        counts.failed++;
        console.log(`[replay-v4] conv=${conversationId} turn=${turn.turnId} failed: ${String(e?.message ?? e).slice(0, 160)}`);
      }
      if (gapMs) await sleep(gapMs);
    }
  }

  console.log(`[replay-v4] ${JSON.stringify(counts)}`);
  if (!args.dry) {
    console.log(`[replay-v4] outcomes ${JSON.stringify(outcomes)}`);
    console.log(`[replay-v4] tokens total=${budget.used()} by tenant ${JSON.stringify(budget.byTenant())}`);
  }
  if (stopped) console.log(`[replay-v4] stopped: ${stopped} (run again to resume: done turns are skipped)`);
}

if (require.main === module) {
  main()
    .then(async () => { await prisma.$disconnect().catch(() => undefined); process.exit(0); })
    .catch(async (err) => { console.error("[replay-v4] failed:", err?.message ?? err); await prisma.$disconnect().catch(() => undefined); process.exit(1); });
}
