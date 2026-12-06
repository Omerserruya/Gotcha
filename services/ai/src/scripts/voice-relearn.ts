/**
 * Re-learn one tenant's voice from its people's writing (2026-11-24, Alea first).
 *
 *   npx tsx src/scripts/voice-relearn.ts --tenant <id> [--out /tmp/voice-<id>.json]            (dry run)
 *   npx tsx src/scripts/voice-relearn.ts --tenant <id> --write --from /tmp/voice-<id>.json       (the write)
 *
 * DRY RUN (the default): reads the tenant's messages, keeps the people's replies (brand-voice-input.ts), makes the
 * ONE model call that turns the counts into guidance, and prints the counts, what was left out, the examples (masked:
 * voice-examples.ts) and the whole voice text the prompt would carry. It writes NO tenant data; the model call leaves
 * its usual usage row. The result is saved to --out (default /tmp/voice-<tenant>.json) for the write.
 *
 * WRITE: --write --from <file> writes EXACTLY the dry run's result (the same text that was reviewed, not a new model
 * call), only for the --tenant the file was made for. It sets BusinessProfile.observedVoice, and on the tenant's
 * latest import (when there is one) brandVoice gets the new counts, guidance and examples, with the voice it replaced
 * kept as brandVoice.previousObservedVoice for a rollback. A voice a person edited by hand is never overwritten.
 */
import fs from "fs";
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { initAIService } from "../services/ai.service";
import { collectHumanVoice, learnVoice } from "../services/voice-learn";

export interface RelearnArgs { tenant: string; write: boolean; from: string | null; out: string }

export function parseRelearnArgs(argv: string[]): RelearnArgs {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const tenant = String(get("--tenant") ?? "").trim();
  if (!tenant || tenant.includes(",") || tenant === "*") throw new Error("--tenant <one tenant id> is required");
  const write = argv.includes("--write");
  const from = get("--from") ?? null;
  if (write && !from) throw new Error("--write needs --from <the dry run's file>: the reviewed voice is written, never a new one");
  return { tenant, write, from, out: get("--out") ?? `/tmp/voice-${tenant}.json` };
}

export interface RelearnResult {
  tenantId: string;
  at: string;
  peoplesReplies: number;
  conversations: number;
  excluded: Record<string, number>;
  medianWords: number;
  status: string;
  text: string | null;
  examples: Array<{ situation: string; text: string; feminine?: true }>;
  voice: unknown;
  stats: unknown;
}

export async function dryRun(tenantId: string, db: any = prisma): Promise<RelearnResult> {
  const human = await collectHumanVoice(tenantId, db);
  const learned = await learnVoice(tenantId, human, "voice_relearn");
  return {
    tenantId,
    at: new Date().toISOString(),
    peoplesReplies: human.stats.messagesAnalyzed,
    conversations: human.stats.conversationsAnalyzed,
    excluded: human.excluded,
    medianWords: human.stats.medianWords,
    status: learned.status,
    text: learned.status === "learned" ? learned.text : null,
    examples: learned.status === "learned" ? learned.examples : [],
    voice: learned.status === "learned" ? learned.voice : null,
    stats: human.stats,
  };
}

export async function writeVoice(tenantId: string, r: RelearnResult, db: any = prisma): Promise<{ written: boolean; why?: string; import?: string | null }> {
  if (r.tenantId !== tenantId) return { written: false, why: `the file is for tenant ${r.tenantId}, not ${tenantId}` };
  if (r.status !== "learned" || !r.text) return { written: false, why: `the dry run did not learn a voice (${r.status})` };
  const profile = await db.businessProfile.findUnique({ where: { tenantId }, select: { observedVoice: true, observedVoiceEditedAt: true } });
  if (!profile) return { written: false, why: "no business profile" };
  if (profile.observedVoiceEditedAt) return { written: false, why: "the voice was edited by hand; clear the edit in the workspace first" };
  const imp = await db.historicalImport.findFirst({ where: { tenantId }, orderBy: { createdAt: "desc" }, select: { id: true, brandVoice: true } });
  if (imp) {
    const prev = (imp.brandVoice && typeof imp.brandVoice === "object") ? imp.brandVoice : {};
    await db.historicalImport.update({
      where: { id: imp.id },
      data: { brandVoice: { ...(r.stats as object), ...(r.voice as object), examples: r.examples, relearnedAt: r.at, previousObservedVoice: profile.observedVoice ?? null, previousBrandVoice: prev } },
    });
  }
  await db.businessProfile.update({ where: { tenantId }, data: { observedVoice: r.text } });
  return { written: true, import: imp?.id ?? null };
}

async function main() {
  const args = parseRelearnArgs(process.argv.slice(2));
  if (args.write) {
    const r = JSON.parse(fs.readFileSync(args.from!, "utf8")) as RelearnResult;
    const w = await withCrossTenantAccess(() => writeVoice(args.tenant, r));
    console.log(`[voice-relearn] ${w.written ? `WRITTEN to tenant ${args.tenant}${w.import ? ` (import ${w.import}: previous voice kept as brandVoice.previousObservedVoice)` : ""}` : `NOT written: ${w.why}`}`);
    return;
  }
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set: run this inside the ai container");
  initAIService({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL || undefined, defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined, defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined });
  const r = await withCrossTenantAccess(() => dryRun(args.tenant));
  fs.writeFileSync(args.out, JSON.stringify(r, null, 2), { mode: 0o600 });
  console.log(`[voice-relearn] DRY RUN, nothing written to the tenant. tenant=${args.tenant} status=${r.status}`);
  console.log(`people's replies ${r.peoplesReplies} in ${r.conversations} conversations; median ${r.medianWords} words; excluded ${JSON.stringify(r.excluded)}`);
  console.log(`examples (${r.examples.length}):`);
  for (const e of r.examples) console.log(`  [${e.situation}${e.feminine ? ", feminine" : ""}] ${e.text}`);
  console.log("---- the voice text ----");
  console.log(r.text ?? "(none)");
  console.log("------------------------");
  console.log(`saved to ${args.out}; to write exactly this: --tenant ${args.tenant} --write --from ${args.out}`);
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[voice-relearn] failed:", err?.message ?? err); process.exit(1); });
}
