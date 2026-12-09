/**
 * One-off (Omer 2026-12-09): the unanswered questions that items daily learning ALREADY wrote answer, closed the way
 * every run closes them from now on (src/services/learning/close-unanswered.ts): the same meaning match, the same
 * record on the learned document (metadata.closedQuestions), so an undo of that item reopens them.
 *
 * Per workspace with open questions: every learned document (metadata.origin "daily_learning") is a candidate; each
 * open question is asked of the knowledge once (one embedding each, at most MAX_OPEN_QUESTIONS_PER_RUN per workspace).
 *
 * Run inside the ai container (embeddings and the vector store are there). If the image has no scripts/ folder, copy
 * the file to /app/services/ai/scripts first:
 *   /app/node_modules/.bin/tsx scripts/close-unanswered-from-learning.ts            # dry run: per workspace, open / would close
 *   /app/node_modules/.bin/tsx scripts/close-unanswered-from-learning.ts --apply    # write
 * Prints tenant ids and counts only, never a question's text.
 */
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { questionsAnsweredBy, closeQuestionsAnsweredBy } from "../src/services/learning/close-unanswered";

const ORIGIN = "daily_learning";
const db = prisma as any;

async function main(write: boolean) {
  // Only this scan crosses workspaces (the tenant guard refuses a where without tenantId); everything after names its tenant.
  const tenants: Array<{ tenantId: string; _count: { _all: number } }> = await withCrossTenantAccess(() => db.unansweredQuestion.groupBy({
    by: ["tenantId"],
    where: { resolvedAt: null },
    _count: { _all: true },
  }));
  let totalOpen = 0;
  let totalClose = 0;
  for (const t of tenants) {
    const docs: Array<{ id: string }> = await db.knowledgeDocument.findMany({
      where: { tenantId: t.tenantId, metadata: { path: ["origin"], equals: ORIGIN } },
      select: { id: true },
    });
    const open = t._count._all;
    totalOpen += open;
    if (!docs.length) { console.log(`  ${t.tenantId} open=${open} learned=0 close=0`); continue; }
    const ids = docs.map((d) => d.id);
    let close: number;
    if (write) close = await closeQuestionsAnsweredBy(t.tenantId, ids, { runId: "backfill-2026-12-09" });
    else close = [...(await questionsAnsweredBy(t.tenantId, ids)).values()].reduce((n, l) => n + l.length, 0);
    totalClose += close;
    console.log(`  ${t.tenantId} open=${open} learned=${docs.length} close=${close}`);
  }
  console.log(`[close-unanswered] workspaces=${tenants.length} open=${totalOpen} ${write ? "closed" : "would_close"}=${totalClose} apply=${write}`);
}

if (require.main === module) {
  main(process.argv.includes("--apply"))
    .then(() => process.exit(0))
    .catch((err) => { console.error(`[close-unanswered] failed: ${err?.message ?? err}`); process.exit(1); });
}
