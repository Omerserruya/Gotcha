/**
 * v3's product cards (2026-11-24, prod: Smoovee's widget got "...יש במלאי: https://smoovee-ltd.com/he/product/alexa/"
 * as bare text and no card; v2 sends a card for the same answer). The same builder and the same message shape as
 * v2: the conversation's own product turn (prepareWebchatCommerceTurn for a web chat with Woo products on,
 * prepareShopifyTurn for Shopify chat), its sendShopifyProducts staging, its staged records as the turn's
 * structuredMessages. Only on a channel that shows cards (the product turn exists only there), never on a hand-over.
 *
 * Which products: the ones the reply is about, from the turn's own data only, never invented:
 *   - a prefetched product the reply names (its title) or a claim cites (its source's id)
 *   - a product of the store's catalogue (the search hits and the catalogue this process holds) whose distinctive
 *     name word the reply says (2026-11-24, prod: "לתמי 4 מתאים משטח אלכסה" named "סמובי אלכסה - משטח הזזה 35*28
 *     ס"מ" with no link, and no card went). Distinctive: not a number or a size, not a generic product word, not
 *     a word most of the catalogue's names share (the brand "סמובי", "משטח", "הזזה"), and in this product's name only.
 *   - a link in the reply to the store's product page (Woo /product/<slug>, Shopify /products/<handle>): the
 *     prefetched product with that page, else the store's own product by that slug (the stager re-reads it; an
 *     unknown slug gives no card)
 * In the reply's order, each product once, at most V3_CARD_CAP (v2's cap); the stager also caps to the carousel.
 *
 * Never in the reply's way: a failure or a slow store gives no card, the reply goes as it is.
 */
import { storeHostKey } from "@chatcenter/shared";
import type { V3Claim, V3Source } from "./verify";

/** v2's cap (engine.ts: picked.slice(0, 6)). */
export const V3_CARD_CAP = 6;
/** The store's reads for the cards, at most this long; later, no card. */
export const V3_CARD_TIMEOUT_MS = 2500;

export interface ShownProduct { ref: string; title: string; url?: string | null; handle?: string | null }
export interface CardRef { productId?: string; handle?: string }
export interface StructuredMessage { messageType: string; body: string; metadata: Record<string, unknown> }
/** The part of v2's product turn the cards need (WooTurn and ShopifyTurn both have it). */
export interface CardTurn {
  staged: StructuredMessage[];
  sendShopifyProducts?: (args: { products: Array<{ productId?: string; handle?: string }> }) => Promise<{ ok: boolean; reason?: string }>;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = /[.,!?;:…»"'*_~״׳\])}]+$/;

/** The slug of a store product page: Woo /product/<slug>/ (any language prefix), Shopify /products/<handle>. */
export function productSlug(raw: string, hosts: ReadonlySet<string>): string | null {
  let u: URL;
  try { u = new URL(String(raw ?? "").replace(TRAILING, "")); } catch { return null; }
  const host = storeHostKey(u.href);
  if (!host || !hosts.has(host)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const at = parts.findIndex((p) => p === "product" || p === "products");
  const slug = at >= 0 ? parts[at + 1] : null;
  if (!slug) return null;
  try { return decodeURIComponent(slug).toLowerCase(); } catch { return slug.toLowerCase(); }
}

const named = (reply: string, title: string) => {
  const t = String(title ?? "").replace(/[‐-―−]/g, "-").trim();
  if (!t || !reply) return false;
  if (reply.includes(t)) return true;
  const head = t.split(/\s+/).slice(0, 3).join(" ");
  return head.length >= 6 && reply.includes(head);
};
const sourceProductId = (s: V3Source | undefined): string | null => {
  if (!s || s.kind !== "product") return null;
  try { const id = JSON.parse(s.text)?.id; return id == null || id === "" ? null : String(id); } catch { return null; }
};

const H = "\u0590-\u05FF";
/** Words no product name makes distinctive. */
/**
 * Words of the language that never name a product by themselves. No store's own product noun is listed here: those are
 * read from each store's catalogue (storeNouns in namedByWord; Omer 2026-11-24: no business's policy in the engine).
 */
const GENERIC = new Set(["מגש", "סט", "דגם", "מוצר", "מארז", "חבילה", "ערכה", "גודל", "מידה", "מידות", "צבע", "לבן", "שחור", "אפור", "שקוף", "חדש", "חדשה", "מבצע", "מתאים", "מתאימה", "של", "עם", "בלי", "לכל", "גדול", "קטן", "בינוני", "product", "set", "pack", "new", "the", "and", "with", "for"]);
const nameWords = (title: string): string[] =>
  [...new Set((String(title ?? "").toLowerCase().match(/[\p{L}]+/gu) ?? []).filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^(?:ס"?מ|cm|mm)$/.test(w)))];
/** The word said in the reply as a word, with at most one Hebrew prefix letter (ו, ה, ב, ל, מ, ש, כ). */
const says = (reply: string, w: string) => new RegExp(`(?<![${H}\\p{L}])(?:[והבלמשכ])?${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![${H}\\p{L}])`, "iu").test(reply);

/** A clause that sets a product aside ("לא מגיע ל...", "בניגוד לאלכסה", "במקום", "unlike X"): never a card from it. */
const SETS_ASIDE = new RegExp(`(?<![${H}])(?:[וש]?לא|אין|בניגוד|במקום|לעומת|פחות|unlike|instead|rather|not)(?![${H}\\p{L}])`, "iu");
/** The words a product is referred to by ("משטח אלכסה", "הדגם אדם"). */
const REF_NOUNS = new Set(["דגם", "דגמים", "מוצר", "מוצרים", "סט", "מארז", "ערכה", "model", "product"]);
const PREFIX = "והבלמשכ";
const tok = (s: string) => [...String(s ?? "").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ w: m[0], at: m.index ?? 0 }));
/** A reply word is the name word, or the name word with one Hebrew prefix letter. */
const same = (t: string, w: string) => t === w || (t.length === w.length + 1 && PREFIX.includes(t[0]) && t.slice(1) === w);
const letters = (w: string) => /^\p{L}{2,}$/u.test(w);

/** Ordinary Hebrew words that are also model names: said bare, they name nothing (with the brand or "משטח" they do). */
const COMMON_HE = new Set([
  // Hebrew words of everyday speech that are also given names (and so model names): said bare, they are the word.
  "אדם", "גפן", "אור", "חן", "גל", "ים", "שחר", "ענבר", "פז", "לב", "רון", "טל", "שקד", "בר", "שיר", "עדי", "נגה", "שמש",
  "דגן", "אלון", "ארז", "תמר", "רימון", "הדס", "ורד", "נועם", "רז", "אביב", "סתיו", "ליבנה", "אגם", "נחל", "יער", "שלום",
  "דור", "עוז", "חיים", "מאור", "אושר", "רוני", "שני", "יהלום", "פנינה", "כוכב", "זיו", "הוד", "גיל", "רעות", "אמת",
]);
/** A product's head: its name before the first " - " / " – " ("סמובי וודי אלכסה - משטח הזזה 35*28"). */
const headOf = (title: string) => tok(String(title ?? "").split(/\s[-–—]\s/)[0]).map((x) => x.w).filter(letters);

/**
 * The products the reply names (2026-11-24, prod replays on Smoovee's real catalogue: each model has a main item, a
 * "וודי" twin and a "מציאון" outlet, beside one-word items such as "גלגלים").
 *
 * Each name's head is read as brand + model + qualifiers. The brand is a word in 40% of the heads or more ("סמובי"); a
 * qualifier is a word that marks a variant of several models (in three heads or more beside other words: "וודי",
 * "מציאון"); the model words are the rest ("אלכסה"). Per clause of the reply, never one that sets a product aside:
 *   - a product is named when every one of its model words is said; a variant only when its qualifiers are said too
 *   - a bare model word that is an ordinary word ("אדם", "גפן") needs the brand or a product noun right before it
 *   - a head with no brand and one word ("גלגלים", "מעצור") is never named by its word
 *   - at one place: the whole head said in order wins, then more of the name, then the main item (no qualifier); a
 *     true tie names none
 */
export function namedByWord(reply: string, pool: ShownProduct[]): Array<{ p: ShownProduct; word: string; pos: number }> {
  const heads = pool.map((p) => headOf(p.title));
  const n = pool.length;
  const headDf = new Map<string, number>();
  for (const h of heads) for (const w of new Set(h)) headDf.set(w, (headDf.get(w) ?? 0) + 1);
  // The brand: in 40% of the heads (four names or more), or the first word of two heads or more (a small pool).
  const firstDf = new Map<string, number>();
  for (const h of heads) if (h[0]) firstDf.set(h[0], (firstDf.get(h[0]) ?? 0) + 1);
  const brand = new Set([...headDf.keys()].filter((w) => (n >= 4 && (headDf.get(w) ?? 0) / n >= 0.4) || (firstDf.get(w) ?? 0) >= 2));
  const cores = heads.map((h) => h.filter((w) => !brand.has(w)));
  const coreDf = new Map<string, number>();
  for (const c of cores) for (const w of new Set(c)) if (c.length > 1) coreDf.set(w, (coreDf.get(w) ?? 0) + 1);
  const qualifier = new Set([...coreDf.keys()].filter((w) => (coreDf.get(w) ?? 0) >= 3));
  // This store's own product nouns: words in 60% of its full names ("משטח", "הזזה" at a store of sliding surfaces: 30 of
  // 33; "חולצה" at a shirt store). A material in half the names ("עץ") is not one. Never a model word; a word a
  // product is referred to by ("משטח אלכסה").
  const titleDf = new Map<string, number>();
  for (const p of pool) for (const w of new Set(tok(p.title).map((x) => x.w).filter(letters))) titleDf.set(w, (titleDf.get(w) ?? 0) + 1);
  const storeNouns = new Set([...titleDf.keys()].filter((w) => n >= 4 && (titleDf.get(w) ?? 0) / n >= 0.6 && !brand.has(w)));
  const clauses = [...String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)].map((m) => ({ text: m[0], at: m.index ?? 0 })).filter((c) => !SETS_ASIDE.test(c.text));
  const hits: Array<{ p: ShownProduct; word: string; pos: number; score: number }> = [];
  pool.forEach((p, k) => {
    const head = heads[k];
    const model = cores[k].filter((w) => !qualifier.has(w) && !GENERIC.has(w) && !storeNouns.has(w));
    const quals = cores[k].filter((w) => qualifier.has(w));
    if (!model.length) return;
    if (!head.some((w) => brand.has(w)) && head.length < 2) return;
    for (const c of clauses) {
      const ts = tok(c.text);
      const at = (w: string) => ts.findIndex((t) => same(t.w, w));
      const idx = model.map(at);
      if (idx.some((i) => i < 0)) continue;
      if (quals.some((w) => at(w) < 0)) continue;
      // A bare ordinary word: only right after the brand or a product noun.
      if (model.length === 1 && COMMON_HE.has(model[0])) {
        const i = idx[0];
        const prev = i > 0 ? ts[i - 1].w : "";
        if (!(prev && ([...brand, ...REF_NOUNS, ...storeNouns].some((r) => same(prev, r)) || quals.some((q) => same(prev, q))))) continue;
      }
      const whole = ts.some((_, q) => head.every((w, j) => ts[q + j] && (j === 0 ? same(ts[q + j].w, w) : ts[q + j].w === w)));
      const said = new Set(cores[k].filter((w) => at(w) >= 0)).size;
      const score = (whole ? 100 : 0) + said * 10 + (quals.length ? 0 : 1);
      const pos = c.at + ts[Math.min(...idx)].at;
      hits.push({ p, word: model.join(" "), pos, score });
      break;
    }
  });
  // One product per model at one place: the best score; a true tie names none.
  const out: Array<{ p: ShownProduct; word: string; pos: number }> = [];
  const byPlace = new Map<string, typeof hits>();
  for (const h of hits) { const key = `${h.pos}`; byPlace.set(key, [...(byPlace.get(key) ?? []), h]); }
  for (const group of byPlace.values()) {
    const top = Math.max(...group.map((h) => h.score));
    const lead = group.filter((h) => h.score === top);
    if (lead.length === 1) out.push({ p: lead[0].p, word: lead[0].word, pos: lead[0].pos });
  }
  return out;
}

export interface CardPick { refs: CardRef[]; pool: number; named: string[] }

/** The products the reply is about, in its order, each once, capped. */
export function cardRefs(i: { reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string>; catalogue?: ShownProduct[] | null }): CardRef[] {
  return pickCards(i).refs;
}
/** cardRefs, with what it chose from (for the trace: the next "no_product" is explained). */
export function pickCards(i: { reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string>; catalogue?: ShownProduct[] | null }): CardPick {
  const reply = String(i.reply ?? "");
  const poolMap = new Map<string, ShownProduct>();
  for (const p of [...i.shown, ...(i.catalogue ?? [])]) if (p?.ref && p.title && !poolMap.has(p.ref)) poolMap.set(p.ref, p);
  const pool = [...poolMap.values()];
  if (!reply.trim()) return { refs: [], pool: pool.length, named: [] };
  const at: Array<{ pos: number; ref: CardRef; key: string }> = [];
  const bySlug = new Map<string, ShownProduct>();
  for (const p of pool) {
    const s = (p.url && productSlug(p.url, i.hosts)) || (p.handle ? String(p.handle).toLowerCase() : null);
    if (s && !bySlug.has(s)) bySlug.set(s, p);
  }
  const keptText = [...reply.matchAll(/[^,.;:!?\n]+/g)].map((m) => m[0]).filter((c) => !SETS_ASIDE.test(c)).join(" | ");
  for (const p of i.shown) {
    if (!named(keptText, p.title)) continue;
    const t = String(p.title).replace(/[‐-―−]/g, "-");
    const pos = reply.indexOf(t) >= 0 ? reply.indexOf(t) : reply.indexOf(t.split(/\s+/).slice(0, 3).join(" "));
    at.push({ pos, ref: { productId: p.ref }, key: `id:${p.ref}` });
  }
  const byWord = namedByWord(reply, pool);
  for (const x of byWord) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  for (const c of i.claims ?? []) {
    if (c?.kind === "action") continue;
    const id = sourceProductId(i.sources.get(String(c?.sourceId ?? "")));
    if (id) at.push({ pos: Math.max(0, reply.indexOf(String(c.value ?? ""))), ref: { productId: id }, key: `id:${id}` });
  }
  for (const m of reply.matchAll(URL_IN_TEXT)) {
    const slug = productSlug(m[0], i.hosts);
    if (!slug) continue;
    const p = bySlug.get(slug);
    at.push(p ? { pos: m.index ?? 0, ref: { productId: p.ref }, key: `id:${p.ref}` } : { pos: m.index ?? 0, ref: { handle: slug }, key: `slug:${slug}` });
  }
  at.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const out: CardRef[] = [];
  for (const x of at) {
    if (seen.has(x.key)) continue;
    seen.add(x.key);
    out.push(x.ref);
    if (out.length >= V3_CARD_CAP) break;
  }
  const titleOf = (r: CardRef) => (r.productId ? poolMap.get(r.productId)?.title : null) ?? r.handle ?? "";
  return { refs: out, pool: pool.length, named: out.map((r) => String(titleOf(r)).slice(0, 80)) };
}

/** The cards for these products through the conversation's own stager; [] on any failure or past the timeout. */
export async function stageV3Cards(turn: CardTurn | null, refs: CardRef[], timeoutMs = V3_CARD_TIMEOUT_MS): Promise<{ cards: StructuredMessage[]; why: string | null }> {
  if (!turn?.sendShopifyProducts) return { cards: [], why: "no_card_channel" };
  if (!refs.length) return { cards: [], why: "no_product" };
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<"late">((r) => { timer = setTimeout(() => r("late"), timeoutMs); });
    const r = await Promise.race([turn.sendShopifyProducts({ products: refs }), late]);
    if (r === "late") return { cards: [], why: "late" };
    if (!r.ok) return { cards: [], why: String(r.reason ?? "not_staged").slice(0, 80) };
    return { cards: [...turn.staged], why: null };
  } catch (err) {
    return { cards: [], why: `error: ${String((err as Error)?.message ?? err).slice(0, 80)}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
