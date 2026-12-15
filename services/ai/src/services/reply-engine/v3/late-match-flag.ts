/**
 * ENGINE_V3_LATE_MATCH (2026-12-15, contract with Backend's worker): unset or "off" is off; "on" is every v3 tenant;
 * otherwise a comma list of tenant ids. The ai and the worker read it the same way, so either side alone does nothing.
 */
export function lateMatchOn(tenantId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = String(env.ENGINE_V3_LATE_MATCH ?? "").trim();
  if (!v || v.toLowerCase() === "off") return false;
  if (v.toLowerCase() === "on") return true;
  return v.split(",").map((x) => x.trim()).filter(Boolean).includes(tenantId);
}
