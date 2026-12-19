import type { V4Mode } from "./contract";

/**
 * ENGINE_V4: off (default) | shadow | on. ENGINE_V4_TENANTS: a comma list of tenant ids the mode applies to, or "*"
 * for every tenant. A tenant not on the list is off whatever the mode. Unset list = nobody (v4 is opt-in per tenant).
 * Any other value of ENGINE_V4 is off.
 */
export function v4Mode(tenantId: string, env: NodeJS.ProcessEnv = process.env): V4Mode {
  const raw = String(env.ENGINE_V4 ?? "").trim().toLowerCase();
  // "on" needs a second, deliberate switch in this build (ENGINE_V4_ALLOW_ON=1): a typo never makes v4 answer
  // customers before the eval gate and Omer's word. Without it, "on" is off.
  const allowOn = String(env.ENGINE_V4_ALLOW_ON ?? "").trim() === "1";
  const mode: V4Mode = raw === "shadow" ? "shadow" : raw === "on" && allowOn ? "on" : "off";
  if (mode === "off") return "off";
  const list = String(env.ENGINE_V4_TENANTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length) return "off";
  return list.includes("*") || list.includes(String(tenantId)) ? mode : "off";
}

/** Minutes after a resolved turn before the quiet close (ENGINE_V4_CLOSE_MINUTES, 1 to 240; default 10). */
export function v4CloseMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V4_CLOSE_MINUTES);
  return Number.isFinite(n) && n >= 1 && n <= 240 ? Math.round(n) : 10;
}

/** The turn's wall clock (ENGINE_V4_TURN_MS, 3000 to 60000; default 25000: WhatsApp/IG may take up to 25 s). */
export function v4TurnMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V4_TURN_MS);
  return Number.isFinite(n) && n >= 3000 && n <= 60000 ? Math.round(n) : 25000;
}

/** Model rounds in the agent loop, the final structured output included (ENGINE_V4_ROUNDS, 2 to 8; default 5). */
export function v4MaxRounds(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.ENGINE_V4_ROUNDS);
  return Number.isFinite(n) && n >= 2 && n <= 8 ? Math.round(n) : 5;
}
