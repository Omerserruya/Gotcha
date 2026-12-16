/** The import model A/B seams (2026-12-15): per-stage model envs and the no-notify flag. Unset = today's behaviour. */
import { describe, it, expect } from "vitest";
import { getStageModel, importNoNotify, getImportModel } from "../services/historical-intelligence/llm";
import { getDefaultModel } from "../services/ai.service";

describe("import A/B seams", () => {
  it("unset: every stage is the default model, as before", () => {
    for (const s of ["memory", "voice", "relevance"] as const) expect(getStageModel(s, {} as any)).toBe(getDefaultModel());
  });
  it("set: each stage reads its own env", () => {
    const env = { HISTORICAL_MEMORY_MODEL: "gpt-6.1-terra", HISTORICAL_VOICE_MODEL: "gpt-6.2-sol", HISTORICAL_RELEVANCE_MODEL: "gpt-6-luna" } as any;
    expect(getStageModel("memory", env)).toBe("gpt-6.1-terra");
    expect(getStageModel("voice", env)).toBe("gpt-6.2-sol");
    expect(getStageModel("relevance", env)).toBe("gpt-6-luna");
    expect(getImportModel({ HISTORICAL_IMPORT_MODEL: "gpt-6-luna" } as any)).toBe("gpt-6-luna");
  });
  it("a retired name falls back to the default", () => {
    expect(getStageModel("memory", { HISTORICAL_MEMORY_MODEL: "gpt-5-nano" } as any)).toBe(getDefaultModel());
  });
  it("no-notify is off unless set", () => {
    expect(importNoNotify({} as any)).toBe(false);
    expect(importNoNotify({ HISTORICAL_IMPORT_NO_NOTIFY: "1" } as any)).toBe(true);
  });
});
