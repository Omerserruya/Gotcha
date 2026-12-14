/** No code default names a retired model (2026-12-14: gpt-5-mini/nano 404 since 2026-12-11). */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PLATFORM_DEFAULT_MODEL, PLATFORM_MICRO_MODEL, isRetiredModel, liveModelOr } from "../lib/platform-models";
import { resolveModelPricing, AI_MODEL_PRICING } from "../lib/ai-usage";

const ROOT = join(__dirname, "../../../..");

describe("platform models", () => {
  it("★ the defaults are not retired ids", () => {
    expect(isRetiredModel(PLATFORM_DEFAULT_MODEL)).toBe(false);
    expect(isRetiredModel(PLATFORM_MICRO_MODEL)).toBe(false);
    expect(PLATFORM_DEFAULT_MODEL).toBe("gpt-6-luna");
  });
  it("retired ids, dated variants included; others are live", () => {
    for (const m of ["gpt-5-mini", "gpt-5-nano", "GPT-5-MINI", "gpt-5-mini-2025-08-07"]) expect(isRetiredModel(m)).toBe(true);
    for (const m of ["gpt-6-luna", "gpt-5", "gpt-6.1-terra", "", null]) expect(isRetiredModel(m as any)).toBe(false);
    expect(liveModelOr("gpt-5-nano")).toBe("gpt-6-luna");
    expect(liveModelOr("")).toBe("gpt-6-luna");
    expect(liveModelOr("gpt-6.1-terra")).toBe("gpt-6.1-terra");
  });
  it("pricing: unknown models price as the default; retired usage rows keep their own price", () => {
    expect(resolveModelPricing(null)).toEqual(AI_MODEL_PRICING["gpt-6-luna"]);
    expect(resolveModelPricing("some-new-model")).toEqual(AI_MODEL_PRICING["gpt-6-luna"]);
    expect(resolveModelPricing("gpt-5-mini-2025-08-07")).toEqual({ prompt: 0.25, completion: 2.0, cachedPrompt: 0.025 });
    expect(resolveModelPricing("gpt-5-nano").prompt).toBe(0.05);
  });
  it("no compose fallback names a retired id", () => {
    for (const f of ["docker-compose.yml", "docker-compose.prod.yml", ".env.example"]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src).not.toMatch(/:-gpt-5-(mini|nano)\}|^OPENAI_\w*MODEL=gpt-5-(mini|nano)\s*$/m);
    }
  });
});
