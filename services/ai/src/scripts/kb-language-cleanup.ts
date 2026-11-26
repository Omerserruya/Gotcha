/**
 * One business's knowledge in its own language (2026-11-25, Omer: "Translate Alea's KB to Hebrew"). The import's
 * approved documents carry the generator's English labels ("How we approach this:", the live-availability sentence)
 * inside Hebrew text; some carry other English sentences. This rewrites them:
 *   - the generator's labels -> the business language's labels (KNOWLEDGE_LABELS, the table the generator now uses)
 *   - any other English sentence (three Latin words or more, no Hebrew) -> natural Hebrew, one model call per document
 *     (names, numbers, links kept), only when the translation comes back whole
 *   - then the normal ingest path (processDocument: re-chunk, re-embed)
 *
 * Run INSIDE the ai container, from /app/services/ai, so it uses that container's code and env:
 *   npx tsx src/scripts/kb-language-cleanup.ts --tenant <id>                                      dry run (translates, writes nothing)
 *   npx tsx src/scripts/kb-language-cleanup.ts --tenant <id> --no-translate                       dry run, labels only, no model call
 *   npx tsx src/scripts/kb-language-cleanup.ts --tenant <id> --write --backup /tmp/kb-<id>.jsonl  write
 * --write needs --backup: every document it will change is written there first ({ id, title, content }, one per line).
 * Platform-paid (platformPaidScope): the tenant is not billed for the clean-up. The output: the counts before and after,
 * and three sample diffs (business text only).
 */
import fs from "fs";
import { prisma, withCrossTenantAccess, closeRedis } from "@chatcenter/shared";
import { initAIService, generateResponse, getDefaultModel, platformPaidScope } from "../services/ai.service";
import { processDocument } from "../services/embedding.service";
import { KNOWLEDGE_LABELS, type KnowledgeLang } from "../services/historical-intelligence/approve";

export interface CleanupArgs { tenantId: string; write: boolean; backup: string | null; translate: boolean; lang: KnowledgeLang }

export function parseCleanupArgs(argv: string[]): CleanupArgs {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const tenantId = String(get("--tenant") ?? "").trim();
  if (!tenantId) throw new Error("--tenant <id> is required");
  const write = argv.includes("--write");
  const backup = get("--backup") ?? null;
  if (write && !backup) throw new Error("--write needs --backup <file>: the originals are saved first");
  const lang = (get("--lang") ?? "he") as KnowledgeLang;
  if (lang !== "he" && lang !== "en") throw new Error("--lang is he or en");
  return { tenantId, write, backup, translate: !argv.includes("--no-translate"), lang };
}

/** Every language's labels, so a document in either is put into the target one. */
export function relabel(content: string, lang: KnowledgeLang): string {
  let out = String(content ?? "");
  for (const l of Object.keys(KNOWLEDGE_LABELS) as KnowledgeLang[]) {
    if (l === lang) continue;
    out = out.split(KNOWLEDGE_LABELS[l].approach).join(KNOWLEDGE_LABELS[lang].approach);
    out = out.split(KNOWLEDGE_LABELS[l].liveLookup).join(KNOWLEDGE_LABELS[lang].liveLookup);
  }
  return out;
}

/** The English sentences of a Hebrew text: three Latin words or more and no Hebrew letter; links and emails are not words. */
export function englishSentences(content: string): string[] {
  const sentences = String(content ?? "").split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  return sentences.filter((s) => {
    if (/[֐-׿]/.test(s)) return false;
    const words = s.replace(/https?:\/\/\S+|\S+@\S+/g, " ").match(/[A-Za-z]{2,}/g) ?? [];
    return words.length >= 3;
  });
}

/** One call: the sentences in natural Hebrew, in order; null unless every one came back. */
export async function translateSentences(tenantId: string, sentences: string[], generate = generateResponse): Promise<string[] | null> {
  if (!sentences.length) return [];
  const r: any = await generate({
    tenantId,
    model: getDefaultModel(),
    messages: [
      { role: "system", content: "You translate a business's knowledge-base sentences into natural, plain Hebrew, as the business itself would write them. Keep product names, brand names, numbers, prices, links and emails exactly as they are. Answer with JSON only: {\"items\":[\"<Hebrew sentence>\", ...]}, the same count and order as given." },
      { role: "user", content: JSON.stringify({ items: sentences }) },
    ],
    responseFormat: { type: "json_object" },
    maxTokens: 2000,
    metadata: { type: "kb_translation" },
  } as any);
  try {
    const items = JSON.parse(String(r?.content ?? "{}"))?.items;
    return Array.isArray(items) && items.length === sentences.length && items.every((x: unknown) => typeof x === "string" && /[֐-׿]/.test(x)) ? items : null;
  } catch {
    return null;
  }
}

/** The document's new text: its labels in the target language, its English sentences translated (when given). */
export function rewrite(content: string, lang: KnowledgeLang, translations: Map<string, string>): string {
  let out = relabel(content, lang);
  for (const [en, he] of translations) out = out.split(en).join(he);
  return out;
}

const labelCount = (docs: Array<{ content: string }>, lang: KnowledgeLang) =>
  docs.filter((d) => (Object.keys(KNOWLEDGE_LABELS) as KnowledgeLang[]).some((l) => l !== lang && (d.content.includes(KNOWLEDGE_LABELS[l].approach) || d.content.includes(KNOWLEDGE_LABELS[l].liveLookup)))).length;

function diff(before: string, after: string): string {
  const a = before.split("\n"), b = after.split("\n");
  const out: string[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (a[i] != null) out.push(`- ${a[i].slice(0, 240)}`);
    if (b[i] != null) out.push(`+ ${b[i].slice(0, 240)}`);
  }
  return out.join("\n");
}

export async function cleanup(a: CleanupArgs, log: (s: string) => void = console.log): Promise<{ docs: number; labelled: number; changed: number; translated: number; after: number | null }> {
  const docs: Array<{ id: string; title: string; content: string }> = await withCrossTenantAccess(() =>
    prisma.knowledgeDocument.findMany({ where: { tenantId: a.tenantId }, select: { id: true, title: true, content: true }, orderBy: { createdAt: "asc" } }));
  const labelled = labelCount(docs, a.lang);
  log(`tenant ${a.tenantId}: ${docs.length} documents; ${labelled} carry another language's label`);

  const changes: Array<{ id: string; title: string; before: string; after: string }> = [];
  let translated = 0;
  for (const d of docs) {
    const english = a.lang === "he" ? englishSentences(relabel(d.content, a.lang)) : [];
    const tr = new Map<string, string>();
    if (english.length && a.translate) {
      const got = await platformPaidScope.run({ reason: "kb_language_cleanup" }, () => translateSentences(a.tenantId, english)).catch(() => null);
      if (got) english.forEach((s, i) => tr.set(s, got[i]));
      else log(`  ${d.id}: ${english.length} English sentence(s) left as they are (the translation did not come back whole)`);
    } else if (english.length) {
      log(`  ${d.id}: ${english.length} English sentence(s) (not translated: --no-translate)`);
    }
    const after = rewrite(d.content, a.lang, tr);
    if (after !== d.content) { changes.push({ id: d.id, title: d.title, before: d.content, after }); translated += tr.size; }
  }
  log(`would change ${changes.length} documents (${translated} sentence(s) translated)`);
  for (const c of changes.slice(0, 3)) log(`\n=== ${c.id} ${c.title.slice(0, 80)}\n${diff(c.before, c.after)}`);

  if (!a.write) { log("\ndry run: nothing written. --write --backup <file> to apply."); return { docs: docs.length, labelled, changed: changes.length, translated, after: null }; }

  fs.writeFileSync(a.backup!, changes.map((c) => JSON.stringify({ id: c.id, title: c.title, content: c.before })).join("\n") + "\n");
  log(`backup: ${changes.length} originals in ${a.backup}`);
  for (const c of changes) {
    await withCrossTenantAccess(() => prisma.knowledgeDocument.updateMany({ where: { id: c.id, tenantId: a.tenantId }, data: { content: c.after } }));
    await processDocument(c.id).catch((err: any) => log(`  ${c.id}: re-embedding failed: ${err?.message}`));
  }
  const now: Array<{ content: string }> = await withCrossTenantAccess(() => prisma.knowledgeDocument.findMany({ where: { tenantId: a.tenantId }, select: { content: true } }));
  const after = labelCount(now, a.lang);
  log(`written: ${changes.length} documents; another language's label now in ${after} (was ${labelled})`);
  return { docs: docs.length, labelled, changed: changes.length, translated, after };
}

/**
 * The one-off run, start to end (2026-11-25, prod: the dry run and the write each kept their container up 18h after the
 * summary, holding connections). Whatever the shared imports opened (Redis, queues, clients) keeps the event loop alive,
 * so it ends explicitly: connections closed, best-effort, then the exit code (0 done, 1 failed).
 */
export async function main(argv: string[], deps: { run?: typeof cleanup; close?: () => Promise<void>; exit?: (code: number) => void } = {}): Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const close = deps.close ?? (async () => {
    await Promise.allSettled([prisma.$disconnect(), closeRedis()]);
  });
  let code = 0;
  try {
    const a = parseCleanupArgs(argv);
    if (!deps.run) {
      if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set: run this inside the ai container");
      initAIService({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL || undefined, defaultModel: process.env.OPENAI_DEFAULT_MODEL || undefined, defaultEmbeddingModel: process.env.EMBEDDING_MODEL || undefined });
    }
    await (deps.run ?? cleanup)(a);
  } catch (err: any) {
    console.error(err?.message ?? err);
    code = 1;
  }
  await close().catch(() => undefined);
  exit(code);
}

if (require.main === module) void main(process.argv.slice(2));
