/**
 * Publish the GLOBAL public estimation ratio from a terminal, without a console session.
 *
 * It calls the same function the console route calls (services/estimation-publish.service.ts): a new active GLOBAL
 * public_estimation_configs version, the previous one deactivated. It writes the estimation config and nothing else:
 * never the ledger, an invoice, a plan version or a subscription. The pricing page and every quote read it (each
 * billing process caches it for up to 30 seconds).
 *
 * Run inside the billing container, from /app/services/billing:
 *   npx tsx src/scripts/publish-estimation.ts --chat 5 --dry-run
 *   npx tsx src/scripts/publish-estimation.ts --chat 5 --note "Omer 2026-12-06, prod measured 3.23 / 6.45"
 *
 *   --chat      credits per estimated chat conversation (required, > 0)
 *   --voice     credits per estimated call (optional; default: the active GLOBAL row's, else 20)
 *   --days      business days a month (optional; default: the active GLOBAL row's, else 25)
 *   --note      internal note on the new row (optional)
 *   --actor     who to record as the actor (default "supervisor")
 *   --dry-run   do it inside one transaction, print the before and after, then roll it back. Nothing is kept,
 *               nothing is audited.
 *
 * A real run writes the console's audit row (pricing.estimation_published), actorType "system", the --actor id.
 */
import { prisma, writeAudit } from "@chatcenter/shared";
import { publishEstimation } from "../services/estimation-publish.service";
import type { PlanDb } from "../services/plan-versions.service";

const ROLLBACK = Symbol("dry-run rollback");

function arg(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : undefined;
}

function positive(name: string, raw: string | undefined): number | undefined {
  if (raw == null) return undefined;
  const n = Number(raw);
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`--${name} must be a number > 0, got "${raw}"`);
  return n;
}

const show = (r: any) =>
  r ? { version: r.version, active: r.active, chat: Number(r.chatCreditsPerEstimatedConversation), voice: Number(r.voiceCreditsPerEstimatedCall), businessDays: r.businessDaysPerMonth, note: r.internalNote ?? null } : null;

async function main(): Promise<void> {
  const chat = positive("chat", arg("chat"));
  if (chat == null) throw new Error("--chat is required");
  const voiceArg = positive("voice", arg("voice"));
  const daysArg = positive("days", arg("days"));
  if (daysArg != null && !Number.isInteger(daysArg)) throw new Error(`--days must be a whole number, got ${daysArg}`);
  const note = arg("note") ?? null;
  const actor = arg("actor") ?? "supervisor";
  const dryRun = process.argv.includes("--dry-run");

  type Outcome = { id: string; version: number; previousVersion: number | null; chat: number; voice: number; days: number };
  // Assigned inside the transaction callback, so TypeScript cannot see it change: read it through a cast below.
  let outcome = null as Outcome | null;
  try {
    await prisma.$transaction(
      async (tx) => {
        const db = tx as unknown as PlanDb;
        const current = await db.publicEstimationConfig.findFirst({
          where: { scope: "GLOBAL", planId: null, volumeOptionId: null, active: true },
          orderBy: { version: "desc" },
        });
        console.log("\n  GLOBAL estimation now:");
        console.log(JSON.stringify(show(current), null, 2));
        const others = await db.publicEstimationConfig.count({ where: { active: true, NOT: { scope: "GLOBAL" } } });
        if (others > 0) console.log(`\n  NOTE: ${others} active PLAN/VOLUME_OPTION row(s) outrank GLOBAL for their plans; this does not change them.`);

        const r = await publishEstimation(
          {
            scope: "GLOBAL",
            chatCreditsPerEstimatedConversation: chat,
            voiceCreditsPerEstimatedCall: voiceArg ?? Number(current?.voiceCreditsPerEstimatedCall ?? 20),
            businessDaysPerMonth: daysArg ?? current?.businessDaysPerMonth ?? 25,
            internalNote: note,
          },
          actor,
          db,
        );
        if (!r.ok) throw new Error(r.error);
        const after = await db.publicEstimationConfig.findUnique({ where: { id: r.config.id } });
        console.log(`\n  GLOBAL estimation ${dryRun ? "would be" : "is"}:`);
        console.log(JSON.stringify(show(after), null, 2));

        outcome = { id: r.config.id, version: r.config.version, previousVersion: r.previousVersion, chat: r.ratios.chatRatio, voice: r.ratios.voiceRatio, days: r.ratios.businessDays };
        if (dryRun) throw ROLLBACK;
      },
      { timeout: 30_000 },
    );
  } catch (err) {
    if (err !== ROLLBACK) throw err;
    console.log("\n  DRY RUN: rolled back. Nothing was written or audited.\n");
    return;
  }

  const o = outcome as Outcome | null;
  if (!o) throw new Error("the publish returned nothing");
  await writeAudit({
    tenantId: "platform", actorType: "system", actorId: actor, action: "pricing.estimation_published",
    targetType: "estimation", targetId: o.id,
    metadata: { scope: "GLOBAL", planId: null, volumeOptionId: null, chatRatio: o.chat, voiceRatio: o.voice, businessDays: o.days, version: o.version, previousVersion: o.previousVersion, via: "script" },
  });
  console.log(`\n  PUBLISHED GLOBAL estimation v${o.version} (chat ${o.chat}, voice ${o.voice}, ${o.days} business days). Audited as ${actor}.`);
  console.log("  Running billing processes pick it up within 30 seconds (their estimation cache).\n");
}

// Exit explicitly: importing @chatcenter/shared opens handles that keep the process alive after main() is done.
main()
  .then(async () => {
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(`\n  FAILED: ${err?.message ?? err}\n`);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
