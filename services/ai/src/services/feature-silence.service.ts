/**
 * A feature that went silent (2026-12-14, Supervisor). gpt-5-mini was shut down on 2026-12-11 and suggestions,
 * summaries, customer briefs, relevance and daily learning wrote no usage row for 38 hours; nothing said so, because
 * each failure was one more provider error among many. Every day at noon (Israel time) this compares, per feature,
 * yesterday's usage rows with today's so far: a feature that ran at least FEATURE_SILENCE_MIN_YESTERDAY times
 * yesterday and not once today is reported (ai_feature_silent, tagged with the feature), and logged.
 *
 * Read only: one aggregate over usage_logs, across tenants, no tenant in the report. Replay lanes ("_replay") are not
 * a feature of their own. Off with FEATURE_SILENCE=off.
 */
import { prisma, reportOperationalFailure, ERROR_CODES, withCrossTenantAccess } from "@chatcenter/shared";

export const FEATURE_SILENCE_MIN_YESTERDAY = Math.max(1, Number(process.env.FEATURE_SILENCE_MIN_YESTERDAY) || 20);
export const FEATURE_SILENCE_TZ = "Asia/Jerusalem";

export interface FeatureCount { feature: string; yesterday: number; today: number }

/** The features that ran yesterday (at least `min` rows) and not once today, busiest first. Pure. */
export function silentFeatures(rows: FeatureCount[], min: number = FEATURE_SILENCE_MIN_YESTERDAY): FeatureCount[] {
  return rows
    .filter((r) => r.feature && !r.feature.endsWith("_replay") && r.yesterday >= min && r.today === 0)
    .sort((a, b) => b.yesterday - a.yesterday);
}

/** Per feature: rows yesterday and rows today so far, days in Israel time. usage_logs.created_at is UTC. */
async function countsByFeature(db: any = prisma): Promise<FeatureCount[]> {
  const rows: Array<{ feature: string; yesterday: bigint | number; today: bigint | number }> = await withCrossTenantAccess(() => db.$queryRawUnsafe(`
    with d as (select ((date_trunc('day', now() at time zone '${FEATURE_SILENCE_TZ}') at time zone '${FEATURE_SILENCE_TZ}') at time zone 'UTC') as today0)
    select feature,
           count(*) filter (where created_at < d.today0) as yesterday,
           count(*) filter (where created_at >= d.today0) as today
    from usage_logs, d
    where created_at >= d.today0 - interval '1 day' and feature is not null
    group by feature`));
  return rows.map((r) => ({ feature: String(r.feature), yesterday: Number(r.yesterday), today: Number(r.today) }));
}

export interface SilenceDeps {
  counts?: () => Promise<FeatureCount[]>;
  report?: typeof reportOperationalFailure;
}

/** One check: report every silent feature. Returns them. Never throws. */
export async function runFeatureSilenceCheck(deps: SilenceDeps = {}): Promise<FeatureCount[]> {
  let rows: FeatureCount[];
  try {
    rows = await (deps.counts ?? countsByFeature)();
  } catch (err: any) {
    console.warn(`[feature-silence] could not read usage: ${err?.message ?? err}`);
    return [];
  }
  const silent = silentFeatures(rows);
  const report = deps.report ?? reportOperationalFailure;
  for (const f of silent) {
    console.error(`[feature-silence] ${f.feature}: ${f.yesterday} calls yesterday, none today by midday`);
    report({
      errorCode: ERROR_CODES.ai_feature_silent,
      domain: "ai",
      service: "ai",
      tags: { feature: f.feature },
      context: { yesterday: f.yesterday, today: f.today },
    });
  }
  if (!silent.length) console.log(`[feature-silence] ok: ${rows.filter((r) => r.yesterday >= FEATURE_SILENCE_MIN_YESTERDAY).length} features ran yesterday, all ran today`);
  return silent;
}

const QUEUE = "feature-silence";
const CRON = process.env.FEATURE_SILENCE_CRON || "0 12 * * *";

let started = false;
/** The daily repeatable, at noon Israel time. */
export async function startFeatureSilenceScheduler(): Promise<void> {
  if (started || String(process.env.FEATURE_SILENCE ?? "").toLowerCase() === "off") return;
  started = true;
  const { Queue } = await import("bullmq");
  const { createWorker } = await import("@chatcenter/shared");
  const queue = new Queue(QUEUE, { connection: { url: process.env.REDIS_URL || "redis://localhost:6379" } });
  await queue
    .add("tick", { type: "feature_silence_tick" }, { repeat: { pattern: CRON, tz: FEATURE_SILENCE_TZ }, jobId: "feature-silence-tick", removeOnComplete: { count: 10 }, removeOnFail: { count: 20 } })
    .catch((err) => console.error("[feature-silence] failed to schedule tick:", err?.message));
  createWorker(QUEUE, async () => { await runFeatureSilenceCheck(); }, 1);
  console.log(`[feature-silence] scheduler started (cron="${CRON}" ${FEATURE_SILENCE_TZ})`);
}
