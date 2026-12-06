/**
 * Refresh only the MEASURED lines of every stored voice (2026-12-01, brand voice step 2): the reply length, the opening,
 * the customer address, the emoji share and the greeting words, counted again from each business's own people (import
 * and live: voice-learn collectHumanVoice). The learned guidance, situations and examples stay exactly as they are; no
 * model call is made.
 *
 *   npx tsx src/scripts/voice-measures-refresh.ts [--tenant <id>] [--out <file>]     (dry run, every voice or one)
 *   npx tsx src/scripts/voice-measures-refresh.ts --write --from <file>              (writes exactly the dry run)
 *   npx tsx src/scripts/voice-measures-refresh.ts --undo --from <file>               (puts the old voices back)
 *
 * DRY RUN (the default) writes NO tenant data: it prints, per tenant, each measured line before and after, and saves
 * { tenantId, before, after } to --out (default /tmp/voice-measures-<time>.json, mode 600).
 * WRITE sets BusinessProfile.observedVoice to `after` only where the stored voice is still exactly `before` (nothing
 * changed since the dry run) and no person edited it by hand. UNDO sets `before` back only where it is still `after`.
 * The file is the rollback.
 */
import fs from "fs";
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { collectHumanVoice } from "../services/voice-learn";
import { voiceAddressLine, voiceEmojiLine, voiceGreetingWordsLine, voiceLengthLine, voiceOpeningLine } from "../services/historical-intelligence/voice-examples";

/** The measured lines a voice carries, by their own prefixes. */
export const MEASURED_LINE = /^- (?:Reply length|Opening|Customer address|Emoji|Greeting words): .*$/;

/**
 * The voice with its measured lines replaced: the old ones out, the new ones where the renderer puts them (after the
 * guidance, before the emoji palette, the situations or the examples). A line that cannot be measured now is dropped
 * only when it was measured before too (its prefix is gone from the new set): an old line is never kept beside a new one.
 */
export function withMeasuredLines(voice: string, lines: Array<string | null>): string {
  const fresh = lines.filter((l): l is string => !!l);
  // Only above the examples: an example line ("- Opening: היי מותק") is the business's words, never a measured line.
  const all = String(voice ?? "").split("\n");
  const ex = all.findIndex((l) => /^Examples of how this business writes/.test(l));
  const head = ex < 0 ? all : all.slice(0, ex);
  const tail = ex < 0 ? [] : all.slice(ex);
  const kept = [...head.filter((l) => !MEASURED_LINE.test(l)), ...tail];
  const at = kept.findIndex((l) => /^- Emoji this business actually uses:|^How this business handles each moment|^Examples of how this business writes/.test(l));
  const blankBefore = at > 0 && kept[at - 1] === "" ? at - 1 : at;
  const i = at < 0 ? kept.length : blankBefore;
  return [...kept.slice(0, i), ...fresh, ...kept.slice(i)].join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface Refresh { tenantId: string; status: "changed" | "same" | "too_little_writing" | "edited_by_hand" | "no_voice" | "failed"; before: string | null; after: string | null; lines?: { before: string[]; after: string[] }; error?: string }

export async function planRefresh(tenantId: string, db: any = prisma): Promise<Refresh> {
  const profile = await db.businessProfile.findUnique({ where: { tenantId }, select: { observedVoice: true, observedVoiceEditedAt: true } });
  const before = String(profile?.observedVoice ?? "").trim();
  if (!before) return { tenantId, status: "no_voice", before: null, after: null };
  if (profile.observedVoiceEditedAt) return { tenantId, status: "edited_by_hand", before, after: null };
  const human = await collectHumanVoice(tenantId, db);
  if (human.stats.messagesAnalyzed < 20) return { tenantId, status: "too_little_writing", before, after: null };
  const agents = human.pairs.map((p: any) => p.agent);
  const after = withMeasuredLines(before, [
    human.stats.medianWords ? voiceLengthLine(human.stats.medianWords) : null,
    voiceOpeningLine(human.pairs),
    voiceAddressLine(agents),
    voiceEmojiLine(human.replies.map((r) => r.body)),
    voiceGreetingWordsLine(human.pairs),
  ]);
  const measured = (t: string) => { const ls = t.split("\n"); const ex = ls.findIndex((l) => /^Examples of how this business writes/.test(l)); return (ex < 0 ? ls : ls.slice(0, ex)).filter((l) => MEASURED_LINE.test(l)); };
  return { tenantId, status: after === before ? "same" : "changed", before, after, lines: { before: measured(before), after: measured(after) } };
}

export async function applyRefresh(r: Refresh, mode: "write" | "undo", db: any = prisma): Promise<{ written: boolean; why?: string }> {
  if (r.status !== "changed" || !r.before || !r.after) return { written: false, why: r.status };
  const [from, to] = mode === "write" ? [r.before, r.after] : [r.after, r.before];
  const profile = await db.businessProfile.findUnique({ where: { tenantId: r.tenantId }, select: { observedVoice: true, observedVoiceEditedAt: true } });
  if (!profile) return { written: false, why: "no business profile" };
  if (profile.observedVoiceEditedAt) return { written: false, why: "edited by hand since" };
  if (String(profile.observedVoice ?? "").trim() !== from) return { written: false, why: "the voice changed since the dry run" };
  await db.businessProfile.update({ where: { tenantId: r.tenantId }, data: { observedVoice: to } });
  return { written: true };
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const mode = argv.includes("--write") ? "write" : argv.includes("--undo") ? "undo" : "dry";
  if (mode !== "dry") {
    const from = get("--from");
    if (!from) throw new Error(`--${mode} needs --from <the dry run's file>`);
    const plan = JSON.parse(fs.readFileSync(from, "utf8")) as Refresh[];
    for (const r of plan) {
      const w = await withCrossTenantAccess(() => applyRefresh(r, mode));
      console.log(`[voice-measures] ${mode.toUpperCase()} tenant=${r.tenantId}: ${w.written ? "done" : `skipped (${w.why})`}`);
    }
    return;
  }
  const one = get("--tenant");
  const tenants: string[] = one ? [one] : (await withCrossTenantAccess(() => prisma.businessProfile.findMany({ where: { observedVoice: { not: null } }, select: { tenantId: true } }))).map((p: any) => p.tenantId);
  const out = get("--out") ?? `/tmp/voice-measures-${Date.now()}.json`;
  const plan: Refresh[] = [];
  for (const t of tenants) {
    const r = await withCrossTenantAccess(() => planRefresh(t)).catch((e: any): Refresh => ({ tenantId: t, status: "failed", before: null, after: null, error: String(e?.message ?? e).slice(0, 120) }));
    plan.push(r);
    console.log(`\n[voice-measures] DRY RUN tenant=${t}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
    if (r.lines) { for (const l of r.lines.before) console.log(`  - before ${l}`); for (const l of r.lines.after) console.log(`  + after  ${l}`); }
  }
  fs.writeFileSync(out, JSON.stringify(plan, null, 2), { mode: 0o600 });
  console.log(`\n[voice-measures] nothing written. ${plan.filter((r) => r.status === "changed").length} of ${plan.length} would change. Saved ${out}; write exactly this with --write --from ${out}`);
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => { console.error("[voice-measures] failed:", err?.message ?? err); process.exit(1); });
}
