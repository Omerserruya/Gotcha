/** The ai service never falls back to a retired model (2026-12-14). */
import { describe, it, expect, afterEach } from "vitest";
import { isRetiredModel } from "@chatcenter/shared/src/lib/platform-models";
import { getDefaultModel, getMicroModel, initAIService } from "../services/ai.service";
import { v3Models } from "../services/reply-engine/v3/flags";

const keep = { ...process.env };
afterEach(() => { process.env = { ...keep }; });

describe("default models", () => {
  it("★ without env, the default and micro models are live", () => {
    delete process.env.OPENAI_MICRO_MODEL;
    expect(isRetiredModel(getDefaultModel())).toBe(false);
    expect(isRetiredModel(getMicroModel())).toBe(false);
    expect(isRetiredModel(v3Models("x", {} as any).micro)).toBe(false);
  });
  it("a retired id in the env is refused, a live one is used", () => {
    process.env.OPENAI_MICRO_MODEL = "gpt-5-nano";
    expect(getMicroModel()).toBe("gpt-6-luna");
    expect(v3Models("x", { ENGINE_V3_MICRO_MODEL: "gpt-5-nano" } as any).micro).toBe("gpt-6-luna");
    expect(v3Models("x", { ENGINE_V3_MICRO_MODEL: "gpt-6.1-terra" } as any).micro).toBe("gpt-6.1-terra");
    initAIService({ apiKey: "sk-test", defaultModel: "gpt-5-mini" });
    expect(getDefaultModel()).toBe("gpt-6-luna");
    initAIService({ apiKey: "sk-test", defaultModel: "gpt-6.1-terra" });
    expect(getDefaultModel()).toBe("gpt-6.1-terra");
  });
});
