/**
 * A feature that went silent (2026-12-14, Supervisor): gpt-5-mini's shutdown stopped suggestions, summaries and briefs
 * for 38 hours and nothing said so. Daily at noon, a feature with calls yesterday and none today is reported.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { silentFeatures, runFeatureSilenceCheck, FEATURE_SILENCE_MIN_YESTERDAY } from "../services/feature-silence.service";

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => undefined); vi.spyOn(console, "log").mockImplementation(() => undefined); });

describe("which features went silent", () => {
  it("ran yesterday (at least the minimum) and not once today; busiest first", () => {
    const rows = [
      { feature: "ai_bot", yesterday: 272, today: 140 },
      { feature: "summary", yesterday: 107, today: 0 },
      { feature: "suggestion", yesterday: 251, today: 0 },
      { feature: "agent_readiness", yesterday: 3, today: 0 },
      { feature: "voice_copilot_frame", yesterday: 0, today: 4 },
    ];
    expect(silentFeatures(rows, 20).map((r) => r.feature)).toEqual(["suggestion", "summary"]);
  });

  it("a rare feature (under the minimum) is not a silence, and a replay lane is not a feature", () => {
    expect(silentFeatures([{ feature: "onboarding_discovery", yesterday: 1, today: 0 }], 20)).toEqual([]);
    expect(silentFeatures([{ feature: "summary_replay", yesterday: 500, today: 0 }], 20)).toEqual([]);
    expect(FEATURE_SILENCE_MIN_YESTERDAY).toBeGreaterThanOrEqual(1);
  });
});

describe("the daily check", () => {
  it("reports each silent feature once, as ai_feature_silent tagged with the feature, and no tenant", async () => {
    const report = vi.fn();
    const silent = await runFeatureSilenceCheck({
      counts: async () => [
        { feature: "summary", yesterday: 107, today: 0 },
        { feature: "customer_brief", yesterday: 44, today: 0 },
        { feature: "ai_bot", yesterday: 480, today: 200 },
      ],
      report,
    });
    expect(silent.map((s) => s.feature)).toEqual(["summary", "customer_brief"]);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[0][0]).toEqual({
      errorCode: "ai_feature_silent", domain: "ai", service: "ai", tags: { feature: "summary" }, context: { yesterday: 107, today: 0 },
    });
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/tenant/i);
  });

  it("all features running: nothing reported", async () => {
    const report = vi.fn();
    expect(await runFeatureSilenceCheck({ counts: async () => [{ feature: "summary", yesterday: 107, today: 3 }], report })).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it("a failed read never throws and reports nothing", async () => {
    const report = vi.fn();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await runFeatureSilenceCheck({ counts: async () => { throw new Error("db down"); }, report })).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });
});
