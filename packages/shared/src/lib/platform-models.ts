/**
 * The platform's model ids, in one place (2026-12-14). OpenAI retired gpt-5-mini and gpt-5-nano (calls 404 from
 * 2026-12-11); prod ran on its env (gpt-6-luna) while every code and compose fallback still named the dead ids, so
 * any service or script started without the env called a retired model.
 */
export const PLATFORM_DEFAULT_MODEL = "gpt-6-luna";
/** The micro tier (per-turn helper calls). No smaller live model is on the account, so it is the default model. */
export const PLATFORM_MICRO_MODEL = "gpt-6-luna";
/** Ids the provider no longer serves. Usage rows on them keep their price (lib/ai-usage); nothing may call them. */
export const RETIRED_MODELS: readonly string[] = ["gpt-5-mini", "gpt-5-nano"];

/** True for a retired id, dated variants included ("gpt-5-mini-2025-08-07"). */
export function isRetiredModel(model: string | null | undefined): boolean {
  const m = String(model ?? "").trim().toLowerCase();
  return !!m && RETIRED_MODELS.some((r) => m === r || m.startsWith(`${r}-`));
}

/** A configured id, unless it is empty or retired: then the platform's. */
export function liveModelOr(model: string | null | undefined, fallback: string = PLATFORM_DEFAULT_MODEL): string {
  const m = String(model ?? "").trim();
  return m && !isRetiredModel(m) ? m : fallback;
}
