/**
 * The visual match eval (Instagram plan P2, 2026-12-14): 40 cases on a fixed catalog, any model.
 *
 *   python3 src/__tests__/fixtures/visual-match-eval/prepare.py <cache>      # once: the pictures
 *   npx tsx scripts/visual-match-eval.ts --cache <cache> --tenant <id> [--model gpt-6-luna] [--out report.json]
 *
 * The catalog's photos are described once per model (kept in <cache>/desc.<model>.json), then every case runs
 * through matchProductFromImage exactly as production does, with the catalog from catalog.json instead of the
 * database and no match cache. Real model calls (OPENAI_API_KEY), logged under --tenant like any AI call.
 *
 * Scored:
 *   top1            in-catalog cases whose first product (high or medium) is the right one
 *   high_right      in-catalog cases answered high with the right product
 *   medium_with     in-catalog cases answered medium with the right product among the two or three
 *   correct_none    out-of-catalog cases (lookalike, not_in_catalog) answered none
 *   wrong_confident any case answered high with the wrong product, or high on an out-of-catalog case (target ~0)
 * plus latency per match (p50, p95), tokens per call (describe and compare apart), and cost per match.
 */
import fs from "fs";
import path from "path";
import { AI_MODEL_PRICING } from "@chatcenter/shared/src/lib/ai-usage";
import { initAIService, generateResponse } from "../src/services/ai.service";
import { matchProductFromImage, describeImage, imagePart, descText, type ModelCall, type VisualDesc, type MatchResult, type Usage } from "../src/services/visual-match.service";

const FIX = path.resolve(__dirname, "../src/__tests__/fixtures/visual-match-eval");

function arg(name: string, dflt?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > 0 ? process.argv[i + 1] : undefined;
  if (v) return v;
  if (dflt !== undefined) return dflt;
  throw new Error(`--${name} is required`);
}

interface CallLog { kind: "describe" | "compare"; inputTokens: number; outputTokens: number; ms: number }

function pct(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

async function main() {
  const cache = arg("cache");
  const tenantId = arg("tenant");
  const model = arg("model", process.env.VISUAL_MATCH_MODEL || "gpt-6-luna");
  const out = arg("out", path.join(cache, `report.${model}.json`));
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");
  initAIService({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL || undefined, defaultModel: model });

  const catalog: any[] = JSON.parse(fs.readFileSync(path.join(FIX, "catalog.json"), "utf8"));
  const { cases } = JSON.parse(fs.readFileSync(path.join(FIX, "cases.json"), "utf8"));
  const photo = (pid: string) => fs.readFileSync(path.join(cache, "catalog", `${pid}.jpg`));
  const byUrl = new Map(catalog.map((p) => [p.imageUrl, p.productId]));

  const calls: CallLog[] = [];
  const modelCall: ModelCall = async ({ tenantId: t, model: m, messages, maxTokens }) => {
    const first = messages[0]?.content?.[0]?.text ?? "";
    const t0 = Date.now();
    const r = await generateResponse({ tenantId: t, model: m, temperature: 0, maxTokens, responseFormat: { type: "json_object" }, metadata: { type: "visual_match_eval" }, messages } as any);
    const log: CallLog = { kind: first.startsWith("You match") ? "compare" : "describe", inputTokens: Number(r.usage?.input_tokens ?? 0), outputTokens: Number(r.usage?.output_tokens ?? 0), ms: Date.now() - t0 };
    calls.push(log);
    return { content: r.content, inputTokens: log.inputTokens, outputTokens: log.outputTokens };
  };

  // 1. The catalog described, once per model.
  const descFile = path.join(cache, `desc.${model}.json`);
  const descs: Record<string, VisualDesc | null> = fs.existsSync(descFile) ? JSON.parse(fs.readFileSync(descFile, "utf8")) : {};
  const catalogCallsBefore = calls.length;
  for (const p of catalog) {
    if (p.productId in descs) continue;
    const part = imagePart(photo(p.productId), "auto");
    const u: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };
    descs[p.productId] = part ? await describeImage(tenantId, part, { model: modelCall, modelName: model }, u).catch(() => null) : null;
    process.stdout.write(".");
  }
  fs.writeFileSync(descFile, JSON.stringify(descs, null, 1));
  const catalogCalls = calls.slice(catalogCallsBefore);
  console.log(`\ncatalog: ${catalog.length} products, ${catalogCalls.length} described now, ${Object.values(descs).filter(Boolean).length} with a description`);

  const rows = catalog.map((p) => ({ ...p, visualText: descs[p.productId] ? descText(descs[p.productId]!) : null }));
  const db = { productIndex: { findMany: async () => rows } };
  const noCache = { get: async () => null, set: async () => "OK" };
  const fetchImage = async (url: string) => { const pid = byUrl.get(url); return pid ? photo(pid) : null; };

  // 2. Every case, as production runs it.
  const results: any[] = [];
  for (const c of cases) {
    const bytes = fs.readFileSync(path.join(cache, "cases", `${c.id}.jpg`));
    const before = calls.length;
    const t0 = Date.now();
    const r: MatchResult = await matchProductFromImage(tenantId, { bytes }, { caption: c.caption ?? null, text: c.text ?? null }, { model: modelCall, modelName: model, db, redis: noCache, fetchImage });
    const ms = Date.now() - t0;
    const ids = r.products.map((p) => p.productId);
    const inCat = !!c.expect;
    const verdict = inCat
      ? (r.confidence === "high" ? (ids[0] === c.expect ? "high_right" : "wrong_confident") : r.confidence === "medium" ? (ids.includes(c.expect) ? "medium_with" : "medium_without") : "none")
      : (r.confidence === "high" ? "wrong_confident" : r.confidence === "medium" ? "medium" : "correct_none");
    const ownCalls = calls.slice(before);
    results.push({ id: c.id, kind: c.kind, expect: c.expect, confidence: r.confidence, products: ids, top1: inCat && ids[0] === c.expect, verdict, reason: r.reason, described: r.described, candidateIds: r.candidateIds ?? [], candidates: r.candidates, candidateHasTarget: inCat ? (r.candidateIds ?? []).includes(c.expect) : null, ms, tokensIn: ownCalls.reduce((a, x) => a + x.inputTokens, 0), tokensOut: ownCalls.reduce((a, x) => a + x.outputTokens, 0) });
    console.log(`${c.id.padEnd(22)} ${r.confidence.padEnd(6)} ${verdict.padEnd(16)} ${ids.join(",").padEnd(16)} ${ms}ms  ${inCat ? ((r.candidateIds ?? []).includes(c.expect) ? "cand:yes " : "cand:NO ") : ""}${r.reason.slice(0, 70)}`);
  }

  // 3. The report.
  const price = AI_MODEL_PRICING[model] ?? null;
  const cost = (i: number, o: number) => (price ? (i * price.prompt + o * price.completion) / 1e6 : null);
  const inCat = results.filter((r) => r.expect);
  const outCat = results.filter((r) => !r.expect);
  const per = (xs: CallLog[]) => ({ calls: xs.length, avgIn: Math.round(xs.reduce((a, x) => a + x.inputTokens, 0) / Math.max(1, xs.length)), avgOut: Math.round(xs.reduce((a, x) => a + x.outputTokens, 0) / Math.max(1, xs.length)), p50ms: pct(xs.map((x) => x.ms), 50) });
  const matchCalls = calls.slice(catalogCallsBefore + catalogCalls.length);
  const byKind: Record<string, any> = {};
  for (const r of results) {
    const k = (byKind[r.kind] ??= { n: 0, top1: 0, high_right: 0, medium_with: 0, correct_none: 0, wrong_confident: 0 });
    k.n++; if (r.top1) k.top1++; if (r.verdict in k) k[r.verdict]++;
  }
  const report = {
    model, at: new Date().toISOString(), cases: results.length,
    top1: `${inCat.filter((r) => r.top1).length}/${inCat.length}`,
    highRight: `${inCat.filter((r) => r.verdict === "high_right").length}/${inCat.length}`,
    mediumWith: `${inCat.filter((r) => r.verdict === "medium_with").length}/${inCat.length}`,
    correctNone: `${outCat.filter((r) => r.verdict === "correct_none").length}/${outCat.length}`,
    wrongConfident: results.filter((r) => r.verdict === "wrong_confident").map((r) => r.id),
    latencyMs: { p50: pct(results.map((r) => r.ms), 50), p95: pct(results.map((r) => r.ms), 95) },
    tokensPerCall: { describe: per(matchCalls.filter((x) => x.kind === "describe")), compare: per(matchCalls.filter((x) => x.kind === "compare")), catalogDescribe: per(catalogCalls) },
    costPerMatchUsd: cost(matchCalls.reduce((a, x) => a + x.inputTokens, 0) / results.length, matchCalls.reduce((a, x) => a + x.outputTokens, 0) / results.length),
    costPer1000ProductsUsd: catalogCalls.length ? (cost(catalogCalls.reduce((a, x) => a + x.inputTokens, 0), catalogCalls.reduce((a, x) => a + x.outputTokens, 0))! / catalogCalls.length) * 1000 : null,
    byKind, results,
  };
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  const { results: _r, ...summary } = report;
  console.log(JSON.stringify(summary, null, 1));
  console.log(`report: ${out}`);
  process.exit(0);
}

main().catch((err) => { console.error(err?.message ?? err); process.exit(1); });
