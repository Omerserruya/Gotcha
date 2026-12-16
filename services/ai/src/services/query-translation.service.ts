/**
 * Cross-language retrieval.
 *
 * The embedding model (text-embedding-3-small) is multilingual but loses a
 * lot across languages: on dev, "איך אפשר ליצור איתכם קשר?" scored 0.308
 * against the Hebrew overview and "How can I reach you?" 0.122. An Israeli
 * business's Knowledge is usually Hebrew while some customers write English.
 *
 * So when the question's script differs from the script most of the tenant's
 * Knowledge is written in, the question is translated (one micro-model call,
 * through generateResponse: logged, audited and metered like every model
 * call, feature "knowledge_query_translation") and BOTH are searched. Any
 * refusal (no credits), failure or timeout falls back to the plain search:
 * a reply never fails because of it.
 */
import { prisma } from "@chatcenter/shared";
import { generateResponse, getMicroModel } from "./ai.service";

export type Script = "hebrew" | "arabic" | "latin";
const SCRIPT_NAME: Record<Script, string> = { hebrew: "Hebrew", arabic: "Arabic", latin: "English" };

/** The script most of the letters are in; null when there are too few to tell. */
export function dominantScript(text: string): Script | null {
  const s = String(text ?? "");
  const counts: Record<Script, number> = {
    hebrew: (s.match(/[֐-׿]/g) ?? []).length,
    arabic: (s.match(/[؀-ۿ]/g) ?? []).length,
    latin: (s.match(/[A-Za-z]/g) ?? []).length,
  };
  const [best, n] = (Object.entries(counts) as Array<[Script, number]>).sort((a, b) => b[1] - a[1])[0]!;
  return n >= 3 ? best : null;
}

const KNOWLEDGE_SCRIPT_TTL_MS = 60 * 60_000;
const knowledgeScriptCache = new Map<string, { script: Script | null; at: number }>();

/** The script most of this tenant's Knowledge is written in (cached an hour). */
export async function knowledgeScript(tenantId: string, now = Date.now()): Promise<Script | null> {
  const hit = knowledgeScriptCache.get(tenantId);
  if (hit && now - hit.at < KNOWLEDGE_SCRIPT_TTL_MS) return hit.script;
  const docs = await prisma.knowledgeDocument.findMany({
    where: { tenantId, knowledgeBase: { isActive: true } },
    select: { title: true, content: true },
    orderBy: { createdAt: "desc" },
    take: 20,
  }).catch(() => []);
  const sample = (docs as any[]).map((d) => `${d.title ?? ""} ${String(d.content ?? "").slice(0, 2000)}`).join(" ");
  const script = dominantScript(sample);
  knowledgeScriptCache.set(tenantId, { script, at: now });
  return script;
}

/** For tests. */
export function clearKnowledgeScriptCache(): void { knowledgeScriptCache.clear(); }

/**
 * It runs beside the embedding on the bot's turn, so it is short. 2500 was set
 * for gpt-5-nano, whose prod max was already 2439 ms (14 days to 2026-11-14).
 * gpt-5-mini answers the same short calls about twice as slowly (prod p50:
 * summary 5.5 s on mini, 2.8 s on nano), so with the micro tier on gpt-5-mini
 * 2500 would drop about half the translations and leave a Hebrew question
 * searching English Knowledge untranslated.
 */
export const TRANSLATION_TIMEOUT_MS = 5000;

/**
 * The question in the Knowledge's language, or null: no mismatch, nothing to
 * tell, or the call was refused / failed / timed out.
 */
export async function translatedQuery(tenantId: string, query: string): Promise<string | null> {
  const q = String(query ?? "").trim();
  const from = dominantScript(q);
  if (!q || !from) return null;
  let to: Script | null = null;
  try { to = await knowledgeScript(tenantId); } catch { return null; }
  if (!to || to === from) return null;
  try {
    const resp = await generateResponse({
      tenantId,
      model: getMicroModel(),
      // Output budget sized to the question (a translation is about as long).
      maxTokens: Math.min(300, Math.ceil(q.length * 2) + 20),
      temperature: 1,
      reasoningEffort: "minimal",
      signal: AbortSignal.timeout(TRANSLATION_TIMEOUT_MS),
      metadata: { type: "knowledge_query_translation" },
      messages: [
        { role: "system", content: `Translate the user's message into ${SCRIPT_NAME[to]}. Reply with the translation only, no quotes, no explanation.` },
        { role: "user", content: q.slice(0, 500) },
      ],
    });
    const out = String(resp?.content ?? "").trim();
    return out && out !== q ? out.slice(0, 500) : null;
  } catch (err: any) {
    // Out of credits, provider error, timeout: the plain search stands.
    console.warn(`[knowledge] query translation skipped: ${err?.name ?? ""} ${err?.message ?? err}`);
    return null;
  }
}

/**
 * A product search in Hebrew or Arabic on a store whose titles are English
 * (eval A05 on dev 2026-11-15: "גרביים" found nothing, "Crew Socks 3-Pack" is
 * the title, and the model said "לא מצאנו" instead of retrying in English as
 * the tool told it). The product word(s) in English, or null: already Latin,
 * or the call was refused / failed / timed out (the empty result stands).
 * One micro-model call, metered as "product_query_translation".
 */
const productQueryCache = new Map<string, { en: string; at: number }>();
const PRODUCT_QUERY_TTL_MS = 10 * 60_000;
/** For tests. */
export function clearProductQueryCache(): void { productQueryCache.clear(); }

export async function productQueryInEnglish(tenantId: string, query: string, now = Date.now()): Promise<string | null> {
  const q = String(query ?? "").trim();
  const from = dominantScript(q);
  if (!tenantId || !q || !from || from === "latin") return null;
  // One search can ask twice (in stock, then without it): one call for both.
  const key = `${tenantId}\u0000${q}`;
  const hit = productQueryCache.get(key);
  if (hit && now - hit.at < PRODUCT_QUERY_TTL_MS) return hit.en;
  try {
    const resp = await generateResponse({
      tenantId,
      model: getMicroModel(),
      maxTokens: 40,
      temperature: 1,
      reasoningEffort: "minimal",
      signal: AbortSignal.timeout(TRANSLATION_TIMEOUT_MS),
      metadata: { type: "product_query_translation" },
      messages: [
        { role: "system", content: "Translate this shop search into the English word(s) a product title would use. Reply with one to three English words only, no quotes, no explanation." },
        { role: "user", content: q.slice(0, 200) },
      ],
    });
    const out = String(resp?.content ?? "").trim().replace(/^["'\s]+|["'.\s]+$/g, "");
    if (!out || !/^[A-Za-z][A-Za-z0-9 '\-]{0,60}$/.test(out)) return null;
    if (productQueryCache.size > 500) productQueryCache.clear();
    productQueryCache.set(key, { en: out, at: now });
    return out;
  } catch (err: any) {
    console.warn(`[woo-search] product query translation skipped: ${err?.name ?? ""} ${err?.message ?? err}`);
    return null;
  }
}

/**
 * The other way (2026-12-15, AMITTA prod 12-14 09:42: "winter", "Taurus", "ocean" searched in English on a Hebrew store
 * found "צ׳ארם Summer", a bull terrier and nothing, and the reply said the store had no winter, Taurus or sea charm):
 * a Latin product query in the store's script, one micro-model call, cached ten minutes. Null: not Latin, the same
 * script, or the call was refused / failed / timed out (the first result stands). Metered as "product_query_translation".
 */
const storeQueryCache = new Map<string, { q: string; at: number }>();
/** A store's words do not change: a day. */
const STORE_QUERY_TTL_MS = 24 * 60 * 60_000;
/**
 * Its own bound, longer than the search's: it runs in the background (the turn never waits on it), and an abort at
 * 5 s left the cache empty on every turn (dev seam 12-16: 4 of 4 aborted, the micro model answered in 4.3 to 6 s).
 */
export const STORE_QUERY_TRANSLATION_TIMEOUT_MS = 15_000;
const storeKey = (tenantId: string, to: Script, q: string) => `${tenantId}\u0000${to}\u0000${q.trim().toLowerCase()}`;
/** The translation already made for this tenant, script and query, or null (no model call). */
export function cachedQueryInScript(tenantId: string, query: string, to: Script, now = Date.now()): string | null {
  const hit = storeQueryCache.get(storeKey(tenantId, to, String(query ?? "")));
  return hit && now - hit.at < STORE_QUERY_TTL_MS ? hit.q : null;
}
/**
 * At most this many new translations per tenant per UTC day (Supervisor 12-16: a scraper or a spammy chat must not
 * run up model calls). Per process; a cached word costs nothing and is never counted.
 */
export const STORE_QUERY_DAILY_CAP = 200;
/** A word that gave no translation is not asked again for an hour. */
const STORE_QUERY_MISS_TTL_MS = 60 * 60_000;
const storeQueryMiss = new Map<string, number>();
const storeQueryInFlight = new Map<string, Promise<string | null>>();
const storeQueryDay = new Map<string, { day: string; n: number }>();
/** For tests. */
export function clearStoreQueryCache(): void { storeQueryCache.clear(); storeQueryMiss.clear(); storeQueryInFlight.clear(); storeQueryDay.clear(); }
export async function productQueryInScript(tenantId: string, query: string, to: Script, now = Date.now()): Promise<string | null> {
  const q = String(query ?? "").trim();
  if (!tenantId || !q || to === "latin" || dominantScript(q) !== "latin") return null;
  const key = storeKey(tenantId, to, q);
  const hit = storeQueryCache.get(key);
  if (hit && now - hit.at < STORE_QUERY_TTL_MS) return hit.q;
  const missAt = storeQueryMiss.get(key);
  if (missAt != null && now - missAt < STORE_QUERY_MISS_TTL_MS) return null;
  // The same words missed on several turns at once: one call (Backend 12-16).
  const running = storeQueryInFlight.get(key);
  if (running) return running;
  const day = new Date(now).toISOString().slice(0, 10);
  const used = storeQueryDay.get(tenantId);
  const n = used?.day === day ? used.n : 0;
  if (n >= STORE_QUERY_DAILY_CAP) return null;
  if (storeQueryDay.size > 5000) storeQueryDay.clear();
  storeQueryDay.set(tenantId, { day, n: n + 1 });
  const p = translateStoreQuery(tenantId, q, to, key, now).finally(() => storeQueryInFlight.delete(key));
  storeQueryInFlight.set(key, p);
  return p;
}
async function translateStoreQuery(tenantId: string, q: string, to: Script, key: string, now: number): Promise<string | null> {
  const miss = () => { if (storeQueryMiss.size > 2000) storeQueryMiss.clear(); storeQueryMiss.set(key, now); return null; };
  try {
    const resp = await generateResponse({
      tenantId,
      model: getMicroModel(),
      maxTokens: 40,
      temperature: 1,
      reasoningEffort: "minimal",
      signal: AbortSignal.timeout(STORE_QUERY_TRANSLATION_TIMEOUT_MS),
      metadata: { type: "product_query_translation" },
      messages: [
        { role: "system", content: `Translate this shop search into the ${SCRIPT_NAME[to]} word(s) a product title in a ${SCRIPT_NAME[to]} store would use. Reply with one to three words only, no quotes, no explanation.` },
        { role: "user", content: q.slice(0, 200) },
      ],
    });
    const out = String(resp?.content ?? "").trim().replace(/^["'\s]+|["'.\s]+$/g, "");
    // Its letters in the store's script and none in Latin: a short word counts ("ים" for "sea" has two letters, below
    // dominantScript's three, and was dropped on dev 12-16).
    const inScript = to === "hebrew" ? /[\u0590-\u05FF]/ : /[\u0600-\u06FF]/;
    if (!out || out.length > 60 || !inScript.test(out) || /[A-Za-z]/.test(out)) return miss();
    if (storeQueryCache.size > 500) storeQueryCache.clear();
    storeQueryCache.set(key, { q: out, at: now });
    return out;
  } catch (err: any) {
    // A refusal or a timeout is not remembered as a miss: it may answer next time.
    console.warn(`[search] product query translation skipped: ${err?.name ?? ""} ${err?.message ?? err}`);
    return null;
  }
}
