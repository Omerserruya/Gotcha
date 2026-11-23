/**
 * Learn the PENDING customers of ONE settled history import, and nothing else (2026-11-23, Alea Design: after the
 * one-time merge of the duplicate imports, 440 kept rows are PENDING to be learnt again on their whole history).
 * Prod only, on Omer's word.
 *
 * Run INSIDE the ai container, from /app/services/ai, so it uses that container's code and env:
 *   IMPORT_ID=... TENANT_ID=... EXPECT_PENDING=440 npx tsx src/scripts/relearn-pending.ts            dry run
 *   IMPORT_ID=... TENANT_ID=... EXPECT_PENDING=440 APPLY=1 npx tsx src/scripts/relearn-pending.ts    learn
 *
 * Only the customer-learning stage runs, called directly: it reads PENDING rows, writes customer memory and the row's
 * status, and updates the import's customersAnalyzed/customersTotal. It enqueues nothing (index.ts does that), so no
 * identity, relevance, knowledge-extraction or curation stage runs, and the import's status is not touched. It stops
 * when the import is not settled, when any historical-intelligence job for it is queued or running, when the PENDING
 * count is not the one expected, and after a round that learned nothing.
 */
import { prisma, historicalIntelligenceQueue, withHistoricalRecords } from "@chatcenter/shared";
import { initAIService, getDefaultModel } from "../services/ai.service";
import { importPlatformPaid } from "../services/historical-intelligence/llm";
import * as stage from "../services/historical-intelligence/customer-learning.stage";

export class Stop extends Error {}
function stop(msg: string): never {
  throw new Stop(msg);
}
/** At most two model calls a row (a schema retry); units checked only when the tenant pays. */
const UNITS_PER_ROW = 2;
/** The stage's own floor: fewer inbound messages are skipped without a call. */
const MIN_INBOUND = 3;

export async function relearnPending(env: NodeJS.ProcessEnv = process.env, log: (s: string) => void = console.log) {
  const importId = String(env.IMPORT_ID ?? "").trim();
  const tenantId = String(env.TENANT_ID ?? "").trim();
  const expect = Number(env.EXPECT_PENDING);
  if (!importId || !tenantId) stop("IMPORT_ID and TENANT_ID are required");
  if (!Number.isInteger(expect) || expect <= 0) stop("EXPECT_PENDING (the PENDING count you checked) is required");
  if (!env.OPENAI_API_KEY) stop("OPENAI_API_KEY is not set: run this inside the ai container");
  initAIService({
    apiKey: env.OPENAI_API_KEY,
    baseURL: env.OPENAI_BASE_URL || undefined,
    defaultModel: env.OPENAI_DEFAULT_MODEL || undefined,
    defaultEmbeddingModel: env.EMBEDDING_MODEL || undefined,
  });
  const paid = importPlatformPaid(env);
  log(`ai service initialised (model ${getDefaultModel()}; platform-paid ${paid})`);

  const imp = await prisma.historicalImport.findFirst({ where: { id: importId }, select: { tenantId: true, status: true } });
  if (!imp) stop("import not found");
  if (imp.tenantId !== tenantId) stop("tenant does not match");
  if (!["REVIEW_READY", "COMPLETED"].includes(imp.status)) stop(`import is ${imp.status}; run only once it has settled`);

  const jobs = await historicalIntelligenceQueue.getJobs(["active", "waiting", "delayed"]);
  if (jobs.some((j: any) => j?.data?.importId === importId)) stop("a historical-intelligence job for this import is queued or running");

  const where = { importId, tenantId, learningStatus: "PENDING" as const };
  const pending = await prisma.historicalCustomer.count({ where });
  if (pending !== expect) stop(`${pending} rows PENDING, expected ${expect}`);
  const callable = await prisma.historicalCustomer.count({ where: { ...where, conversationId: { not: null }, inboundCount: { gte: MIN_INBOUND } } });
  log(`import ${imp.status}; PENDING ${pending}; with ${MIN_INBOUND}+ inbound (a model call each, personal contacts excepted): ${callable}`);

  if (!paid) {
    const lots = await prisma.aiUnitLot.findMany({
      where: { tenantId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      select: { unitsRemaining: true },
    });
    const units = lots.reduce((s: number, l: any) => s + Number(l.unitsRemaining), 0);
    log(`tenant pays: units available ${units}, needed at most ${callable * UNITS_PER_ROW}`);
    if (units < callable * UNITS_PER_ROW) stop(`units ${units} below ${callable * UNITS_PER_ROW}`);
  }
  if (env.APPLY !== "1") { log("dry run: set APPLY=1 to learn"); return null; }

  for (let round = 0; round < Math.ceil(pending / 60) + 3; round++) {
    const r = await stage.runCustomerLearningStage({ tenantId, importId });
    log(`round ${round + 1}: ${JSON.stringify(r.detail ?? {})}`);
    const d: any = r.detail ?? {};
    if (!d.learned && !d.skipped && d.failed) stop(`round ${round + 1} learned nothing and failed ${d.failed}: the calls are broken; stopped`);
    if (r.done) break;
  }
  const groups = await prisma.historicalCustomer.groupBy({ by: ["learningStatus"], where: { importId, tenantId }, _count: true });
  const after = Object.fromEntries(groups.map((g: any) => [g.learningStatus, g._count]));
  log(`after: ${Object.entries(after).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return after;
}

if (require.main === module) {
  withHistoricalRecords(() => relearnPending())
    .then(async () => { await prisma.$disconnect(); await historicalIntelligenceQueue.close(); process.exit(0); })
    .catch(async (e) => {
      console.error(e instanceof Stop ? `STOP: ${e.message}` : (e?.message ?? e));
      await prisma.$disconnect().catch(() => {});
      await historicalIntelligenceQueue.close().catch(() => {});
      process.exit(e instanceof Stop ? 2 : 1);
    });
}
