/**
 * A model the provider no longer serves is an alert of its own (2026-12-14, Supervisor): gpt-5-mini was shut down on
 * 2026-12-11 and summaries, suggestions, briefs and daily learning failed for 38 hours without one, because a
 * low-volume feature never reached the provider-failure alert's rate. One error-level ai_model_unavailable event per
 * model per hour, tagged with the model and the feature.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const S = vi.hoisted(() => ({ reports: [] as any[] }));
vi.mock("@chatcenter/shared", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, reportOperationalFailure: (f: any) => { S.reports.push(f); } };
});

import {
  isModelUnavailable, reportModelUnavailable, resetModelAlerts, classifyLlmFailure, callWithRetry, MODEL_ALERT_EVERY_MS,
} from "../services/ai.service";

const apiErr = (status: number | undefined, message: string, code?: string) =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const RETIRED = apiErr(404, "The model `gpt-5-mini` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations");
const MISSING = apiErr(404, "The model `gpt-9` does not exist or you do not have access to it.", "model_not_found");

beforeEach(() => { S.reports = []; resetModelAlerts(); vi.spyOn(console, "error").mockImplementation(() => undefined); });

describe("which failures are a model the provider does not serve", () => {
  it("a retired model (404 deprecated) and an unknown one (model_not_found)", () => {
    expect(isModelUnavailable(RETIRED)).toBe(true);
    expect(isModelUnavailable(MISSING)).toBe(true);
    expect(isModelUnavailable(apiErr(400, "The model `gpt-5-nano` has been deprecated."))).toBe(true);
    expect(isModelUnavailable(apiErr(undefined, "whatever", "model_not_found"))).toBe(true);
  });

  it("not an unsupported parameter, a rate limit, an outage, a bad request or a cancelled turn", () => {
    expect(isModelUnavailable(apiErr(400, "Unsupported parameter: 'temperature' is not supported with this model."))).toBe(false);
    expect(isModelUnavailable(apiErr(429, "Rate limit reached for model gpt-6-luna"))).toBe(false);
    expect(isModelUnavailable(apiErr(503, "The model is overloaded"))).toBe(false);
    expect(isModelUnavailable(apiErr(400, "Invalid 'messages[2].content': string too long"))).toBe(false);
    expect(isModelUnavailable(Object.assign(new Error("aborted"), { name: "APIUserAbortError" }))).toBe(false);
    expect(isModelUnavailable(null)).toBe(false);
  });

  it("is classified as its own alert code, not as a provider failure", () => {
    expect(classifyLlmFailure(RETIRED)).toBe("ai_model_unavailable");
    expect(classifyLlmFailure(apiErr(500, "server error"))).toBe("ai_provider_failure");
  });
});

describe("one event per model per hour, naming the model and the feature", () => {
  it("first failure reports, the next ones that hour do not, a new hour reports again", () => {
    const t0 = 1_000_000;
    expect(reportModelUnavailable(RETIRED, "gpt-5-mini", "summary", t0)).toBe(true);
    expect(reportModelUnavailable(RETIRED, "gpt-5-mini", "customer_brief", t0 + 60_000)).toBe(false);
    expect(reportModelUnavailable(RETIRED, "gpt-5-mini", "summary", t0 + MODEL_ALERT_EVERY_MS - 1)).toBe(false);
    expect(reportModelUnavailable(RETIRED, "gpt-5-mini", "suggestion", t0 + MODEL_ALERT_EVERY_MS)).toBe(true);
    expect(S.reports).toHaveLength(2);
    expect(S.reports[0]).toMatchObject({ errorCode: "ai_model_unavailable", domain: "ai", service: "ai", provider: "openai", tags: { model: "gpt-5-mini", feature: "summary" }, context: { status: 404 } });
    expect(S.reports[1].tags).toEqual({ model: "gpt-5-mini", feature: "suggestion" });
  });

  it("each model has its own hour", () => {
    expect(reportModelUnavailable(RETIRED, "gpt-5-mini", "summary", 0)).toBe(true);
    expect(reportModelUnavailable(RETIRED, "gpt-5-nano", "ai_bot", 0)).toBe(true);
    expect(S.reports.map((r) => r.tags.model)).toEqual(["gpt-5-mini", "gpt-5-nano"]);
  });

  it("the call path reports it once, with the call's model and feature, without retrying and without a provider-failure event", async () => {
    const fn = vi.fn().mockRejectedValue(RETIRED);
    await expect(callWithRetry(fn, undefined, { baseDelayMs: 1, model: "gpt-5-mini", feature: "daily_learning" })).rejects.toThrow("deprecated");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(S.reports).toHaveLength(1);
    expect(S.reports[0]).toMatchObject({ errorCode: "ai_model_unavailable", tags: { model: "gpt-5-mini", feature: "daily_learning" } });
    await expect(callWithRetry(fn, undefined, { baseDelayMs: 1, model: "gpt-5-mini", feature: "summary" })).rejects.toThrow();
    expect(S.reports).toHaveLength(1);
  });

  it("any other failure still reports as before", async () => {
    const fn = vi.fn().mockRejectedValue(apiErr(400, "bad request"));
    await expect(callWithRetry(fn, undefined, { baseDelayMs: 1, model: "gpt-6-luna", feature: "summary" })).rejects.toThrow();
    expect(S.reports).toHaveLength(1);
    expect(S.reports[0].errorCode).toBe("ai_provider_failure");
  });
});
