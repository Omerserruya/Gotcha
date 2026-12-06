/**
 * Keeps the WooCommerce store caches warm OFF the customer's turn (prod replay
 * 7, Tehila: the first search of a process took 13.98s, cold categories plus the
 * catalogue, and timed out at 8s; warm it is 1.0 to 1.5s).
 *
 * At boot (after a short delay) and every 8 minutes (the catalogue is fresh for
 * 10, so every pass reloads it: it would go stale before the next one), for every tenant with a CONNECTED WooCommerce store (legacy searches the
 * same caches; prod replay 8: Tehila's engine is off and her search was cold).
 * WOO_CACHE_WARMER=engine limits it to reply-engine tenants, =off stops it: categories and the whole catalogue, in each
 * language a turn reads. Read-only GETs to the store, one store at a time;
 * a failure is logged and the next tick tries again. The caches are per
 * process, so every ai replica warms its own.
 */
import { prisma, withCrossTenantAccess } from "@chatcenter/shared";
import { loadConnection } from "./connectors/integration-framework";
import { warmWooCatalog, inBackgroundLane, asWooCaller } from "./connectors/woocommerce.adapter";
import { replyEngineMode } from "./reply-engine/flags";

export const WARM_EVERY_MS = 8 * 60_000;
const BOOT_DELAY_MS = 20_000;

export interface WarmDeps {
  tenants?: () => Promise<string[]>;
  load?: typeof loadConnection;
  warm?: typeof warmWooCatalog;
  mode?: typeof replyEngineMode;
  /** "engine": reply-engine tenants only; otherwise every Woo tenant. */
  scope?: string;
}

/** Tenants with a CONNECTED WooCommerce store. */
async function wooTenants(): Promise<string[]> {
  const rows: any[] = await withCrossTenantAccess(() => prisma.tenantIntegration.findMany({
    where: { status: "CONNECTED", integration: { slug: "woocommerce" } },
    select: { tenantId: true },
    distinct: ["tenantId"],
  } as any));
  return rows.map((r) => r.tenantId);
}

/** One pass: warm each engine tenant's store; returns what was warmed (for the log and tests). */
export async function warmWooCachesOnce(deps: WarmDeps = {}): Promise<Array<{ tenantId: string; ok: boolean; ms: number }>> {
  const mode = deps.mode ?? replyEngineMode;
  const engineOnly = (deps.scope ?? process.env.WOO_CACHE_WARMER) === "engine";
  const ids = (await (deps.tenants ?? wooTenants)().catch(() => [] as string[])).filter((t) => !engineOnly || mode(t) !== "off");
  const out: Array<{ tenantId: string; ok: boolean; ms: number }> = [];
  for (const tenantId of ids) {
    try {
      const conn = await (deps.load ?? loadConnection)({ tenantId, slug: "woocommerce" });
      if (!conn) continue;
      // The interval goes with it: a catalogue that would go stale before the next pass is reloaded in this one.
      // Nobody waits on the warm pass: it yields the store to a customer's read (inBackgroundLane).
      const r = await asWooCaller({ tenantId, caller: "warm" }, () => inBackgroundLane(() => (deps.warm ?? warmWooCatalog)(conn.credentials, conn.config, WARM_EVERY_MS)));
      out.push({ tenantId, ...r });
    } catch (err: any) {
      console.warn(`[woo-warm] tenant=${tenantId} failed:`, err?.message ?? err);
      out.push({ tenantId, ok: false, ms: 0 });
    }
  }
  return out;
}

let timer: NodeJS.Timeout | null = null;
let passRunning = false;
/**
 * One timer tick. A pass still running when the next tick comes is not doubled (2026-11-28: stores read one at a
 * time, each up to its eight category reads plus its catalogue pages; a slow night could pass the 8 minutes). The
 * skipped tick says so; the running pass already does what it would.
 */
export async function warmTick(once: () => Promise<Array<{ tenantId: string; ok: boolean; ms: number }>> = warmWooCachesOnce): Promise<"ran" | "skipped"> {
  if (passRunning) { console.warn("[woo-warm] previous pass still running: this tick skipped"); return "skipped"; }
  passRunning = true;
  try {
    const r = await once();
    if (r.length) console.log(`[woo-warm] ${r.map((x) => `${x.tenantId}:${x.ok ? `${x.ms}ms` : "failed"}`).join(" ")}`);
  } catch (err: any) {
    console.warn("[woo-warm] pass failed:", err?.message ?? err);
  } finally {
    passRunning = false;
  }
  return "ran";
}
export function startWooCacheWarmer(): void {
  if (timer || process.env.WOO_CACHE_WARMER === "off") return;
  const tick = () => { void warmTick(); };
  setTimeout(tick, BOOT_DELAY_MS).unref?.();
  timer = setInterval(tick, WARM_EVERY_MS);
  timer.unref?.();
}
