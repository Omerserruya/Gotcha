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
export interface CardRef { productId?: string; handle?: string; options?: Record<string, string> }

/**
 * The options the shopper named for each product, from respond.products[].options, by store id (2026-12-15): strings
 * only, at most 6 per product, 40 characters each. The card resolves them against its own options (card-options.ts).
 */
export function namedOptionsById(raw: unknown, resolve: (id: unknown) => unknown): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  if (!Array.isArray(raw)) return out;
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const o = (x as any).options;
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(o).slice(0, 6)) if (typeof v === "string" && k.trim() && v.trim()) clean[k.trim().slice(0, 40)] = v.trim().slice(0, 40);
    const id = String(resolve((x as any).id) ?? "").trim();
    if (id && Object.keys(clean).length && !out.has(id)) out.set(id, clean);
  }
  return out;
}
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
// "במקום" sets aside only before what it replaces ("במקום הטייץ"); at a clause's end it is "in place" (2026-12-05, live
// rerun of 4a1bcae81, Strongful c11e6efa turn 3: "...ועוזר לשמור על הטייץ במקום" lost the leggings it named).
const SETS_ASIDE = new RegExp(`(?<![${H}])(?:[וש]?לא|אין|בניגוד|במקום(?=\\s+[${H}\\p{L}])|לעומת|פחות|unlike|instead|rather|not)(?![${H}\\p{L}])`, "iu");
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
export function namedByWord(reply: string, pool: ShownProduct[], incoming = ""): Array<{ p: ShownProduct; word: string; pos: number }> {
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
  // Collections: a first word that starts two names or more ("Astra טייץ ...", "Oasis חזיית ..."), as namedByCollection.
  const startDf = new Map<string, number>();
  for (const h of heads) if (h[0] && h.length >= 2) startDf.set(h[0], (startDf.get(h[0]) ?? 0) + 1);
  const collections = new Set([...startDf.keys()].filter((w) => (startDf.get(w) ?? 0) >= 2 && !GENERIC.has(w)));
  const hits: Array<{ p: ShownProduct; word: string; pos: number; score: number; clause: number; words: string[] }> = [];
  pool.forEach((p, k) => {
    const head = heads[k];
    const model = cores[k].filter((w) => !qualifier.has(w) && !GENERIC.has(w) && !storeNouns.has(w));
    const quals = cores[k].filter((w) => qualifier.has(w));
    if (!model.length) return;
    if (!head.some((w) => brand.has(w)) && head.length < 2) return;
    for (const [ci, c] of clauses.entries()) {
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
      // The clause names another collection and not this one's (2026-12-04, Supervisor's dev demo, Strongful c14a4e3f
      // turn 3: "חזיית ספורט תומכת מבד Astra" carded "Oasis חזיית ספורט תומכת"): the named collection's product that
      // has these same words is the one, when exactly one does; else none.
      // The clause's collection, else the one the reply names, else the one her message names (one only).
      const own = head[0];
      const inText = (text: string) => [...collections].filter((x) => tok(text).some((t) => same(t.w, x)));
      const scope = [[...collections].filter((x) => at(x) >= 0), inText(String(reply ?? "")), inText(String(incoming ?? ""))].find((cs) => cs.length > 0) ?? [];
      const others = collections.has(own) && !scope.includes(own) && scope.length === 1 ? scope : [];
      if (others.length) {
        const subs = pool.map((_, j) => j).filter((j) => others.includes(heads[j][0]) && model.every((w) => heads[j].some((h) => same(h, w) || h === w)));
        if (subs.length === 1) hits.push({ p: pool[subs[0]], word: model.join(" "), pos, score, clause: ci, words: model });
        break;
      }
      hits.push({ p, word: model.join(" "), pos, score, clause: ci, words: model });
      break;
    }
  });
  // Named only by words inside a fuller name said in the same clause (2026-12-04, Supervisor's dev demo, Strongful
  // c352c094 turn 3: "ה-Astra טייץ V עם פס סיליקון" also carded "Astra טייץ סיליקון" by its one word "סיליקון").
  const inside = (h: (typeof hits)[number]) => hits.some((o) => o !== h && o.p.ref !== h.p.ref && o.clause === h.clause && o.score > h.score
    && h.words.every((w) => headOf(o.p.title).some((x) => same(x, w) || x === w)));
  const kept = hits.filter((h) => !inside(h));
  hits.length = 0; hits.push(...kept);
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

/**
 * A pair of words that follow each other in exactly one product's name, said together in a clause (2026-12-04,
 * Supervisor's dev demo, Strongful c352c094 turn 3: "גזרת פלייר עם V אחורי" is "Astra טייץ מתרחב עם V אחורי", the only
 * name with "V אחורי"). One word of the pair has three letters or more and is not a joining or generic word.
 */
export function namedByPair(reply: string, pool: ShownProduct[], incoming = ""): Array<{ p: ShownProduct; pos: number }> {
  const strong = (w: string) => /\p{L}{3,}/u.test(w) && !GENERIC.has(w) && !JOINING.has(w);
  const pairsOf = (title: string) => {
    const ws = tok(String(title ?? "").split(/\s[-–—]\s/)[0]).map((x) => x.w);
    const out = new Set<string>();
    for (let i = 0; i + 1 < ws.length; i++) if (strong(ws[i]) || strong(ws[i + 1])) out.add(`${ws[i]} ${ws[i + 1]}`);
    return out;
  };
  const owners = new Map<string, number[]>();
  pool.forEach((p, k) => { for (const pr of pairsOf(p.title)) owners.set(pr, [...(owners.get(pr) ?? []), k]); });
  // Several products with the pair, of different collections ("טייץ מתרחב" in Astra and Oasis): the collection the
  // clause names, else the reply, else her message, decides when it leaves one (2026-12-04, dev rerun, Strongful
  // cc92079b turn 3 "יש לכם Astra טייץ?" ... "וטייץ מתרחב", c860855f turn 3 "חזיית ספורט מאותו בד Astra").
  const heads = pool.map((p) => headOf(p.title));
  const startDf = new Map<string, number>();
  for (const h of heads) if (h[0] && h.length >= 2) startDf.set(h[0], (startDf.get(h[0]) ?? 0) + 1);
  const collections = [...startDf.keys()].filter((w) => (startDf.get(w) ?? 0) >= 2 && !GENERIC.has(w));
  const namedIn = (text: string) => collections.filter((c) => tok(text).some((t) => same(t.w, c)));
  const replyCols = namedIn(String(reply ?? "")), askCols = namedIn(String(incoming ?? ""));
  const narrow = (own: number[], clause: string): number | null => {
    if (own.length === 1) return own[0];
    for (const cols of [namedIn(clause), replyCols, askCols]) {
      if (cols.length !== 1) continue;
      const in1 = own.filter((k) => heads[k][0] === cols[0]);
      if (in1.length === 1) return in1[0];
      if (in1.length > 1) return null;
    }
    return null;
  };
  const hits: Array<{ p: ShownProduct; pos: number }> = [];
  for (const m of String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)) {
    if (SETS_ASIDE.test(m[0])) continue;
    const ts = tok(m[0]);
    for (let i = 0; i + 1 < ts.length; i++) {
      // Each word as said, without one prefix letter, and without a plural or construct ending (2026-12-05, live
      // rerun of 4a1bcae81, Strongful c11e6efa turn 3: "דגם ה-V עם פסי הסיליקון" for "Astra טייץ v עם פס סיליקון").
      const forms = (w: string) => {
        const out = new Set<string>([w]);
        const base = [w, PREFIX.includes(w[0]) && w.length > 2 ? w.slice(1) : null].filter((x): x is string => !!x);
        for (const b of base) { out.add(b); const m = /^(\p{L}{2,}?)(?:ים|ות|י)$/u.exec(b); if (m && /[\u0590-\u05FF]/.test(b)) out.add(m[1]); }
        return [...out];
      };
      const firsts = forms(ts[i].w);
      const seconds = forms(ts[i + 1].w);
      for (const f of firsts) {
        const own = seconds.map((sw) => owners.get(`${f} ${sw}`)).find((x) => !!x);
        const k = own ? narrow(own, m[0]) : null;
        if (k !== null) { hits.push({ p: pool[k], pos: (m.index ?? 0) + ts[i].at }); break; }
      }
    }
  }
  return hits;
}

/**
 * The products whose whole name head the reply says (2026-11-28, prod, Teva: "כן - קמח תורמוס לבן מתוק, במשקל" with the
 * product in the pool and no card). namedByWord reads a pool of one kind of product (six lupin flours) as brand words
 * and qualifiers and so finds no model word left; the head said in full names the product whatever the pool.
 * In the reply's words, never those of a clause that sets a product aside:
 *   - every letter word of the head (two or more) is said, in any order, each with at most one Hebrew prefix letter,
 *     words of the model's own between them or not ("קמח תורמוס לבן מתוק, במשקל" names "קמח תורמוס במשקל")
 *   - a head of four words or more with one not said is named when no product's whole head is said and it is the only
 *     such product ("קמח תורמוס לבן מתוק" for "קמח תורמוס לבן מתוק אורגני")
 *   - a head whose words are all inside another named head's is not named beside it (the longer name is the product)
 *   - two listings with the same head: a true tie names none (as namedByWord)
 * Only when nothing else named a product (title, model word, a cited source, a link): the finer readings come first.
 */
export function namedByHead(reply: string, pool: ShownProduct[]): Array<{ p: ShownProduct; pos: number }> {
  // The reply's words outside the clauses that set a product aside, each at its place in the reply. The whole reply,
  // not one clause: "קמח תורמוס לבן מתוק, במשקל" says the head of "קמח תורמוס במשקל" across a comma.
  const ts = [...String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)].filter((m) => !SETS_ASIDE.test(m[0]))
    .flatMap((m) => tok(m[0]).map((t) => ({ w: t.w, at: (m.index ?? 0) + t.at })));
  const at = (w: string) => ts.findIndex((t) => same(t.w, w));
  const full: Array<{ p: ShownProduct; words: string[]; pos: number }> = [];
  const near: Array<{ p: ShownProduct; words: string[]; pos: number }> = [];
  for (const p of pool) {
    const words = [...new Set(headOf(p.title))];
    if (words.length < 2) continue;
    const said = words.map(at).filter((i) => i >= 0);
    // Its place: its last word said ("סמובי אדם או סמובי אריאל": the shared brand word is not where either is named).
    const pos = said.length ? ts[Math.max(...said)].at : 0;
    if (said.length === words.length) full.push({ p, words, pos });
    else if (words.length >= 4 && said.length === words.length - 1) near.push({ p, words, pos });
  }
  const keep = (xs: typeof full) => xs.filter((x) => !xs.some((y) => y.words.length > x.words.length && x.words.every((w) => y.words.includes(w))));
  // Two listings with the same head: a true tie names none (as namedByWord).
  const unique = (xs: typeof full) => xs.filter((x) => xs.filter((y) => [...y.words].sort().join(" ") === [...x.words].sort().join(" ")).length === 1);
  const chosen = full.length ? unique(keep(full)) : near.length === 1 ? near : [];
  return chosen.map((x) => ({ p: x.p, pos: x.pos }));
}

/** Words that join or point, never describe ("קמח תורמוס של טבע", "the X and Y"). */
const JOINING = new Set(["של", "עם", "בלי", "או", "גם", "את", "זה", "זו", "הוא", "היא", "יש", "כן", "לא", "the", "and", "of", "with", "for", "or", "in", "a", "an"]);
/** Words that say something of the product, never name it ("הבובון עשוי קטיפה", "המשטח מגיע במידה", "עולה 29"). */
const PREDICATE = /^[וש]?(?:עשוי|עשויה|עשויים|עשויות|מיוצר|מיוצרת|מיוצרים|מגיע|מגיעה|מגיעים|מגיעות|זמין|זמינה|זמינים|קיים|קיימת|קיימים|אין|מתאים|מתאימה|מתאימים|מתאימות|נמכר|נמכרת|נמכרים|עולה|עולים|עולות|כולל|כוללת|כוללים|במלאי|נשאר|נשארה|is|are|comes|costs|made|fits|includes)$/u;
/**
 * Words the reply puts INSIDE a product's name that its own data does not have (2026-11-28, prod, Teva: the model saw
 * one product, "קמח תורמוס במשקל", and wrote "קמח תורמוס לבן מתוק, במשקל"; nothing in its data says white or
 * sweet). Per product whose whole head the reply says: the shortest stretch of the reply's words (outside a clause
 * that sets a product aside) holding every head word, at most three words longer than the head; its other words of
 * three letters or more, not joining words and not words that say something of it (PREDICATE), are added. One counts only when neither that product's own data nor the
 * knowledge has it (with at most one Hebrew prefix letter either way). Another product's data never counts.
 */
export function wordsAddedToName(reply: string, products: Array<{ title: string; text: string }>, knowledge = ""): Array<{ title: string; words: string[] }> {
  const ts = [...String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)].filter((m) => !SETS_ASIDE.test(m[0]))
    .flatMap((m) => tok(m[0]).map((t) => ({ w: t.w, at: (m.index ?? 0) + t.at })));
  const out: Array<{ title: string; words: string[] }> = [];
  for (const p of products) {
    const head = [...new Set(headOf(p.title))];
    if (head.length < 2) continue;
    let best: [number, number] | null = null;
    for (let a = 0; a < ts.length; a++) {
      if (!head.some((w) => same(ts[a].w, w))) continue;
      const need = new Set(head);
      for (let b = a; b < ts.length && b - a <= head.length + 3; b++) {
        for (const w of head) if (same(ts[b].w, w)) need.delete(w);
        if (!need.size) { if (!best || b - a < best[1] - best[0]) best = [a, b]; break; }
      }
    }
    if (!best) continue;
    const evidence = tok(`${p.title} ${p.text} ${knowledge}`).map((x) => x.w);
    const known = new Set(evidence);
    const has = (w: string) => known.has(w) || (PREFIX.includes(w[0]) && known.has(w.slice(1))) || evidence.some((e) => e.length === w.length + 1 && PREFIX.includes(e[0]) && e.slice(1) === w);
    const added = ts.slice(best[0], best[1] + 1).map((t) => t.w)
      .filter((w) => letters(w) && w.length >= 3 && !JOINING.has(w) && !PREDICATE.test(w) && !head.some((h) => same(w, h)) && !has(w));
    if (added.length) out.push({ title: p.title, words: [...new Set(added)] });
  }
  return out;
}

/** A product whose head is inside a longer head the reply says whole: the longer name is the one named. */
function outnamedBy(reply: string, pool: ShownProduct[]): (p: ShownProduct) => boolean {
  const whole = namedByHead(reply, pool).map((x) => new Set(headOf(x.p.title)));
  return (p) => {
    const h = [...new Set(headOf(p.title))];
    return whole.some((w) => w.size > h.length && h.every((x) => w.has(x)));
  };
}

/**
 * The pool's products the reply names, in its order, each once: by its title or first words, by its model word, or by
 * its whole head (namedByHead). One reading for the cards and for the conversation's product in focus (engine.ts), so a
 * product carded is the product the next turn's "מה המחיר?" or "איפה המוצר?" is about.
 */
export function namedInReply(reply: string, pool: ShownProduct[]): ShownProduct[] {
  const r = String(reply ?? "");
  if (!r.trim()) return [];
  const keptText = [...r.matchAll(/[^,.;:!?\n]+/g)].map((m) => m[0]).filter((c) => !SETS_ASIDE.test(c)).join(" | ");
  const hits: Array<{ p: ShownProduct; pos: number }> = [];
  const outnamed = outnamedBy(r, pool);
  for (const p of pool) {
    if (!named(keptText, p.title) || outnamed(p)) continue;
    const t = String(p.title).replace(/[‐-―−]/g, "-");
    hits.push({ p, pos: r.indexOf(t) >= 0 ? r.indexOf(t) : r.indexOf(t.split(/\s+/).slice(0, 3).join(" ")) });
  }
  for (const x of namedByWord(r, pool)) hits.push({ p: x.p, pos: x.pos });
  for (const x of namedByPair(r, pool)) hits.push(x);
  if (!hits.length) for (const x of namedByHead(r, pool)) hits.push(x);
  hits.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  return hits.filter((h) => !seen.has(h.p.ref) && !!seen.add(h.p.ref)).map((h) => h.p);
}

/**
 * The customer asks about the product in play without naming it (2026-11-28, prod, Teva: "מה המחיר ?" and then
 * "איפה המוצר ?" after the lupin flour): its price, its page, where to buy it, its stock.
 */
export const FOLLOW_UP_ASK = /(?<![\u0590-\u05FF])(?:[וה]?מחיר|כמה\s+(?:זה\s+)?עולה|עולה|איפה|היכן|קישור|לינק|להזמין|לקנות|אפשר\s+לקנות|במלאי|מלאי|יש\s+במלאי|price|cost|how\s+much|where|link|buy|order\s+it|in\s+stock)(?![\u0590-\u05FF\p{L}])/iu;

export interface CardPick { refs: CardRef[]; pool: number; named: string[]; focusKept?: boolean }

/**
 * The product the bot's own reply showed last (2026-11-29, prod replay of 08953455, NE'A: the reply LINKED the
 * highlighter, the state still held the blush, and "קריסטל או פטאל" read the blush): only by what names it surely, a
 * link to its page or its whole title, never a word. By the link: the catalogue's product with that page, else the
 * slug (the caller reads the store for it). The one shown last in the text wins.
 */
export function shownLastIn(reply: string, catalogue: ShownProduct[] | null, hosts: ReadonlySet<string>): { product: ShownProduct } | { slug: string } | null {
  const text = String(reply ?? "");
  const hits: Array<{ pos: number; hit: { product: ShownProduct } | { slug: string } }> = [];
  const bySlug = new Map<string, ShownProduct>();
  for (const p of catalogue ?? []) {
    const sl = (p.url && productSlug(p.url, hosts)) || (p.handle ? String(p.handle).toLowerCase() : null);
    if (sl && !bySlug.has(sl)) bySlug.set(sl, p);
  }
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const sl = productSlug(m[0], hosts);
    if (!sl) continue;
    const p = bySlug.get(sl);
    hits.push({ pos: m.index ?? 0, hit: p ? { product: p } : { slug: sl } });
  }
  const plain = text.replace(URL_IN_TEXT, " ");
  for (const p of catalogue ?? []) {
    const t = String(p.title ?? "").replace(/[‐-―−]/g, "-").trim();
    if (t.split(/\s+/).filter((w) => /[\p{L}\p{N}]{2,}/u.test(w)).length < 3) continue;
    const at = plain.replace(/[‐-―−]/g, "-").indexOf(t);
    if (at >= 0) hits.push({ pos: at, hit: { product: p } });
  }
  hits.sort((a, b) => a.pos - b.pos);
  return hits.at(-1)?.hit ?? null;
}

/** The products the reply is about, in its order, each once, capped. */
type PickInput = {
  reply: string; shown: ShownProduct[]; claims: V3Claim[]; sources: Map<string, V3Source>; hosts: ReadonlySet<string>; catalogue?: ShownProduct[] | null;
  /** The product in focus, read this turn (prefetch's focus product), and the customer's message. */
  focus?: ShownProduct | null; incoming?: string;
  /** Her earlier messages, newest last: the product type she asked for ("מחפשת טייץ מתרחב") still names the kind. */
  earlier?: string[];
  /** The product a "what goes with it" turn is about: a bare kind resolves inside its collection first. */
  anchor?: ShownProduct | null;
};
export function cardRefs(i: PickInput): CardRef[] {
  return pickCards(i).refs;
}
/** cardRefs, with what it chose from (for the trace: the next "no_product" is explained). */
export function pickCards(i: PickInput): CardPick {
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
  const outnamed = outnamedBy(reply, pool);
  // The turn's products, and the catalogue's by their whole title (2026-11-29, prod NE'A: "סומק - Magic touch face
  // collection - Pretty peach blush" written whole beside "סומק קרמי" in the catalogue was named by neither its word
  // nor its head, and nothing was in play).
  // A catalogue title of three words or more only: a one- or two-word title is an ordinary word too ("גלגלים").
  const byTitle = [...i.shown, ...(i.catalogue ?? []).filter((p) => !i.shown.some((s) => s.ref === p.ref) && String(p.title ?? "").split(/\s+/).filter((w) => /[\p{L}\p{N}]{2,}/u.test(w)).length >= 3)];
  for (const p of byTitle) {
    if (!named(keptText, p.title) || outnamed(p)) continue;
    const t = String(p.title).replace(/[‐-―−]/g, "-");
    const pos = reply.indexOf(t) >= 0 ? reply.indexOf(t) : reply.indexOf(t.split(/\s+/).slice(0, 3).join(" "));
    at.push({ pos, ref: { productId: p.ref }, key: `id:${p.ref}` });
  }
  const byWord = namedByWord(reply, pool, String(i.incoming ?? ""));
  const byPair = namedByPair(reply, pool, String(i.incoming ?? ""));
  // A word hit whose every title word lies in a fuller title a pair named in the same clause is that product's words
  // (2026-12-05, live rerun of 4a1bcae81, c11e6efa turn 3: "פסי הסיליקון" also named "Astra טייץ סיליקון").
  const clauseAt = (pos: number) => [...reply.matchAll(/[^,.;:!?\n]+/g)].findIndex((m) => pos >= (m.index ?? 0) && pos < (m.index ?? 0) + m[0].length);
  const wordsOf = (t: string) => new Set(tok(String(t ?? "").split(/\s[-–—]\s/)[0]).map((x) => x.w));
  const insidePair = (x: { p: ShownProduct; pos: number }) => byPair.some((q) => q.p.ref !== x.p.ref && clauseAt(q.pos) === clauseAt(x.pos)
    && [...wordsOf(x.p.title)].every((w) => wordsOf(q.p.title).has(w)));
  for (const x of byWord) if (!insidePair(x)) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  // And the reverse: a pair inside another product's longer word match is that product's words (2026-12-09, dev
  // Strongful: "Second Skin חזיית משולשים או גופייה עם כתפיות מתכווננות" also carded "Brush גופייה עם מחשוף מרובע" by
  // "גופייה עם", where "גופייה כתפיות מתכווננות" named the Second Skin top).
  const insideWord = (x: { p: ShownProduct; pos: number }) => byWord.some((w) => w.p.ref !== x.p.ref && x.pos >= w.pos && x.pos < w.pos + String(w.word ?? "").length
    && tok(w.word).length > 2);
  // A pair whose content word another product named in the same clause also carries is that product's mention
  // (2026-12-09, dev: "או הגופייה עם הכתפיות המתכווננות" named the Second Skin tank, and "גופייה עם" carded Brush).
  const pairWords = (x: { pos: number }) => tok(reply.slice(x.pos)).slice(0, 2).map((t) => t.w);
  const namedElse = (x: { p: ShownProduct; pos: number }) => [...byWord, ...byPair, ...namedByHead(reply, pool)]
    .filter((y) => y.p.ref !== x.p.ref && clauseAt(y.pos) === clauseAt(x.pos));
  const sharedContent = (x: { p: ShownProduct; pos: number }) => {
    const content = pairWords(x).map((w) => (PREFIX.includes(w[0]) && w.length > 3 ? w.slice(1) : w)).filter((w) => !GENERIC.has(w) && w.length >= 3);
    return content.length > 0 && namedElse(x).some((y) => content.every((w) => tok(y.p.title).some((t) => same(t.w, w) || t.w === w)));
  };
  for (const x of byPair) if (!insideWord(x) && !sharedContent(x)) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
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
  // Nothing named by its title, model word, a cited source or a link: its whole head in the model's own words.
  if (!at.length) for (const x of namedByHead(reply, pool)) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  // A collection and a kind of product (2026-12-03, dev Strongful: titles start with a collection, "Lisse טייץ V",
  // "Lisse טופ כיווצים", and "Astra, Brush או Lisse" or "יש טופ מאותו בד" named none): namedByCollection.
  if (!at.length) for (const x of namedByCollection(reply, String(i.incoming ?? ""), pool, i.focus ?? null, (i.earlier ?? []).slice(-4))) at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  // A clause that names a collection and a kind of product, the noun before or after it ("חזיית Second Skin עדינה",
  // "שורט Second Skin"), and none of whose products is named yet: that collection's product of that kind (2026-12-09,
  // dev 390px: the shorts were carded, the bra beside them in the same reply was not; the collection reading ran only
  // when nothing at all was named).
  // Sub-clauses: "גופיית Second Skin או חזיית Second Skin" is two mentions (2026-12-09, dev v4a: the tank's hit
  // blocked the bra in the same clause).
  const subAt = (pos: number) => subClauses(reply).findIndex((c) => pos >= c.at && pos < c.at + c.text.length);
  for (const x of namedByCollectionPerClause(reply, pool, String(i.incoming ?? ""), (i.earlier ?? []).slice(-4))) {
    if (at.some((y) => y.key === `id:${x.p.ref}` || subAt(y.pos) === subAt(x.pos))) continue;
    at.push({ pos: x.pos, ref: { productId: x.p.ref }, key: `id:${x.p.ref}` });
  }
  // A bare kind, no collection named (2026-12-09, dev v5c: "חזיית המשולשים ... או גופיית הכתפיות" after the Second
  // Skin shirt carded "Oasis חזיית משולשים" and nothing for the tank): resolved by resolveBareKinds.
  resolveBareKinds(reply, pool, i.anchor ?? null, at);
  // Nothing else named, and the customer asked about the product in play ("מה המחיר ?", "איפה המוצר ?") or the reply
  // cites it: its card again, so the price and the way to it stay beside the answer (2026-11-28, prod, Teva).
  let focusKept = false;
  const f = i.focus;
  if (!at.length && f?.ref) {
    const cites = (i.claims ?? []).some((c) => c?.kind !== "action" && sourceProductId(i.sources.get(String(c?.sourceId ?? ""))) === f.ref);
    if (cites || FOLLOW_UP_ASK.test(String(i.incoming ?? ""))) { at.push({ pos: 0, ref: { productId: f.ref }, key: `id:${f.ref}` }); focusKept = true; if (!poolMap.has(f.ref)) poolMap.set(f.ref, f); }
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
  return { refs: out, pool: pool.length, named: out.map((r) => String(titleOf(r)).slice(0, 80)), ...(focusKept ? { focusKept } : {}) };
}

/**
 * A collection's product by its kind (2026-12-03, dev, a sportswear store whose every title starts with its collection:
 * "Astra טייץ סיליקון", "Lisse טייץ V", "Lisse טופ כיווצים"). A collection is a first word that starts two titles or
 * more; a product's kind is the word right after it ("טייץ", "טופ", "גופייה"). Never a card when it stays ambiguous:
 *   - collections the reply names, each with a kind said in its clause, else in the reply, else in the customer's
 *     message: that collection's first product of that kind in the turn's order (the search's own ranking);
 *   - no collection named, and the product in play belongs to one: a kind the reply names gives that collection's
 *     product of that kind, only when exactly one other product of the collection has it.
 * A kind is compared without a final ה/ת ("הגופייה" is "גופיית"), and with one Hebrew prefix letter.
 */
/** A title or an ask for the short variant of a garment. */
const SHORT_VARIANT = /(?<![\u0590-\u05FF])(?:ו|ה|ב|ל)?(?:קצר|קצרה|קצרים|קצרות|שורט|שורטס|ביקר|בייקר|טייץ\s+ברך)(?![\u0590-\u05FF])|\b(?:shorts?|biker|bike\s+shorts)\b/iu;
export function namedByCollection(reply: string, incoming: string, pool: ShownProduct[], focus: ShownProduct | null, earlier: string[] = [], herText: string | null = null): Array<{ p: ShownProduct; pos: number }> {
  const heads = pool.map((p) => headOf(p.title));
  const firstDf = new Map<string, number>();
  for (const h of heads) if (h[0] && h.length >= 2) firstDf.set(h[0], (firstDf.get(h[0]) ?? 0) + 1);
  const collections = new Set([...firstDf.keys()].filter((w) => (firstDf.get(w) ?? 0) >= 2 && !GENERIC.has(w)));
  if (!collections.size) return [];
  const stem = (w: string) => { let x = w.toLowerCase(); if (x.length >= 4 && /[הת]$/.test(x)) x = x.slice(0, -1); return x; };
  // The word after the whole collection ("Second Skin חזיית": "חזיית", not "Skin"; 2026-12-09).
  const kindOf = (k: number) => {
    if (heads[k].length < 2 || !collections.has(heads[k][0])) return null;
    const n = Math.max(1, collectionLength(heads[k], heads));
    return heads[k][n] ? stem(heads[k][n]) : null;
  };
  const kindsIn = (text: string): Array<{ kind: string; at: number }> => {
    const out: Array<{ kind: string; at: number }> = [];
    const kinds = new Set(pool.map((_, k) => kindOf(k)).filter((x): x is string => !!x && x.length >= 2 && !GENERIC.has(x)));
    for (const t of tok(text)) {
      // Up to two prefix letters ("ולטייץ", "והגופייה").
      const cands = [t.w, PREFIX.includes(t.w[0]) && t.w.length > 3 ? t.w.slice(1) : null, PREFIX.includes(t.w[0]) && PREFIX.includes(t.w[1]) && t.w.length > 4 ? t.w.slice(2) : null].filter((x): x is string => !!x).map(stem);
      const hit = cands.find((c) => kinds.has(c));
      if (hit) out.push({ kind: hit, at: t.at });
    }
    return out;
  };
  const clauses = [...String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)].map((m) => ({ text: m[0], at: m.index ?? 0 })).filter((c) => !SETS_ASIDE.test(c.text));
  const keptReply = clauses.map((c) => c.text).join(" | ");
  const said = [...collections].map((c) => ({ c, at: tok(keptReply).find((t) => same(t.w, c))?.at ?? -1 })).filter((x) => x.at >= 0).sort((a, b) => a.at - b.at);
  const hits: Array<{ p: ShownProduct; pos: number }> = [];
  if (said.length) {
    const replyKinds = kindsIn(keptReply);
    const askKinds = kindsIn(incoming);
    for (const { c } of said) {
      const clause = clauses.find((cl) => tok(cl.text).some((t) => same(t.w, c)));
      // Then her earlier messages, newest first (2026-12-04, dev rerun of 45e6f2351, Strongful ca2b6763 turn 2: "Lisse,
      // Brush, Astra" after "מחפשת טייץ מתרחב" one message back got no card).
      const earlierKinds = [...earlier].reverse().flatMap((m) => kindsIn(m));
      const kinds = (clause ? kindsIn(clause.text) : []).concat(replyKinds, askKinds, earlierKinds).map((x) => x.kind);
      const kind = kinds.find((kd) => pool.some((_, k) => heads[k][0] === c && kindOf(k) === kd));
      if (!kind) continue;
      // The first of that kind in the turn's order; two listings under the very same name are a true tie, and a tie names none.
      // Her own words rank them ("טייץ מתרחב": the flared one of the collection before its other leggings); a draw keeps the turn's order.
      const herWords = tok(herText ?? [incoming, ...earlier].join(" ")).map((t) => t.w).filter((w) => w.length >= 3);
      const score = (j: number) => tok(pool[j].title).filter((t) => herWords.some((w) => same(w, t.w))).length;
      // A draw goes to the plainest title, the fewest words (2026-12-04, dev rerun of c5b7daf76, Strongful cb20e368 turn 1:
      // "Oasis" for "טייץ לפילאטיס בשחור" carded "Oasis טייץ קצר קלאסי" before "Oasis טייץ קלאסי"); then the turn's order.
      const words = (j: number) => tok(pool[j].title).length;
      // A short variant ("קצר", "שורט", "ביקר", "shorts") only when she asked for one (2026-12-05, live rerun of 4a1bcae81,
      // Strongful ccd27658 and c11e6efa turn 1: "Astra" carded "Astra טייץ קצר" for "טייץ לפילאטיס" two builds running).
      const shortAsked = SHORT_VARIANT.test(herText ?? [incoming, ...earlier].join(" "));
      const isShort = (j: number) => !shortAsked && SHORT_VARIANT.test(pool[j].title) ? 1 : 0;
      const ks = pool.map((_, j) => j).filter((j) => heads[j][0] === c && kindOf(j) === kind).sort((a, b) => isShort(a) - isShort(b) || score(b) - score(a) || words(a) - words(b));
      const norm = (t: string) => String(t ?? "").trim().replace(/\s+/g, " ").toLowerCase();
      const pos = String(reply).toLowerCase().indexOf(c);
      if (ks.length && ks.filter((j) => norm(pool[j].title) === norm(pool[ks[0]].title)).length === 1) hits.push({ p: pool[ks[0]], pos: pos >= 0 ? pos : 0 });
    }
    return hits;
  }
  const fc = focus ? headOf(focus.title)[0] : null;
  if (!fc || !collections.has(fc)) return [];
  for (const { kind, at } of kindsIn(keptReply)) {
    const ks = pool.map((p, k) => ({ p, k })).filter(({ p, k }) => heads[k][0] === fc && kindOf(k) === kind && p.ref !== focus!.ref);
    if (ks.length === 1) hits.push({ p: ks[0].p, pos: at });
  }
  return hits;
}

/**
 * The customer asks what goes WITH a product (card task b, 2026-12-09: "מה מתאים לזה?", "עם מה לשלב?", "יש טופ מאותו
 * סט?"; dev Strongful c8bbf…: the carousel for "what goes with it" led with the product itself). Generic words only.
 */
export const COMPLEMENT_ASK = /(?<![\u0590-\u05FF])(?:מה\s+(?:מתאים|מתאימה|הולך|הולכת|משתלב|משתלבת)\s+(?:ל|עם|איתו|איתה|לזה)|עם\s+מה\s+(?:ל?שלב|ל?התאים|ללבוש|זה\s+הולך)|ל?השלים\s+(?:את\s+)?(?:ה?לוק|ה?סט)|מאותו\s+(?:ה?סט|ה?בד|ה?קולקציה)|ש?מתאים\s+ל(?:ו|ה|זה))|\b(?:what\s+goes\s+with|goes\s+well\s+with|pair(?:s)?\s+with|match(?:es)?\s+(?:it|this|with)|complete\s+the\s+(?:look|set)|same\s+(?:set|collection))\b/iu;

/** How many leading words of this title head are its collection (0: none), read against all the pool's heads. */
function collectionLength(h: string[], heads: string[][]): number {
  const sharing = (n: number) => heads.filter((x) => x.length > n && h.slice(0, n).every((w, i) => x[i] === w)).length;
  if (h.length < 2 || GENERIC.has(h[0]) || sharing(1) < 2) return 0;
  let n = 1;
  while (n + 1 < h.length && sharing(n + 1) >= 2 && sharing(n + 1) === sharing(n)) n++;
  return n;
}

/**
 * A product's kind from its title: the word after its collection, else its first word. A collection is the leading
 * words two titles or more share, as long as the number of titles sharing them does not drop: "Second Skin" in
 * "Second Skin חולצה ארוכה" (2026-12-09, dev: "Skin" was read as the kind and dropped every Second Skin product), but
 * "Lisse" alone in "Lisse טייץ V" beside "Lisse טופ".
 */
export function kindOfTitle(title: string, pool: ShownProduct[]): string | null {
  const heads = pool.map((p) => headOf(p.title));
  const h = headOf(title);
  if (!h.length) return null;
  const n = collectionLength(h, heads);
  const stem = (w: string) => { let x = w.toLowerCase(); if (x.length >= 4 && /[הת]$/.test(x)) x = x.slice(0, -1); return x; };
  const w = h[n];
  return w && !GENERIC.has(w) ? stem(w) : null;
}

/**
 * Cards for a "what goes with it" turn: never the anchor itself, never another product of its kind (the rule
 * complementary_products already keeps). The anchor is a product by id (the one in focus), never found by its name.
 */
export function complementRefs(refs: CardRef[], anchor: ShownProduct | null, pool: ShownProduct[]): { refs: CardRef[]; dropped: string[] } {
  if (!anchor?.ref) return { refs, dropped: [] };
  const byRef = new Map(pool.map((p) => [p.ref, p] as const));
  const kind = kindOfTitle(anchor.title, pool);
  const dropped: string[] = [];
  const kept = refs.filter((r) => {
    if (!r.productId) return true;
    if (r.productId === anchor.ref) { dropped.push(r.productId); return false; }
    const p = byRef.get(r.productId);
    if (kind && p && kindOfTitle(p.title, pool) === kind) { dropped.push(r.productId); return false; }
    return true;
  });
  return { refs: kept, dropped };
}

/**
 * Bare kinds against the anchor's collection, in place on the pick list:
 *   - a sub-clause naming no collection, with a kind said, gets the anchor's collection's ONE product of that kind, in
 *     place of any other collection's product picked in that sub-clause;
 *   - a product whose collection the reply never names, whose title after its collection is also another collection's
 *     product's ("חזיית משולשים" in Oasis and in Second Skin), is ambiguous: it goes, unless it is the anchor's
 *     collection's own.
 */
export function resolveBareKinds(reply: string, pool: ShownProduct[], anchor: ShownProduct | null, at: Array<{ pos: number; ref: CardRef; key: string }>): void {
  const heads = pool.map((p) => headOf(p.title));
  const colOf = (title: string) => { const h = headOf(title); const n = collectionLength(h, heads); return { col: h.slice(0, n).join(" "), rest: h.slice(n).join(" "), first: n ? h[0] : "" }; };
  const replyWords = tok(reply).map((t) => t.w);
  const said = (first: string) => !!first && replyWords.some((w) => same(w, first));
  const byRef = new Map(pool.map((p) => [p.ref, p] as const));
  const anchorCol = anchor ? colOf(anchor.title) : null;
  const subs = subClauses(reply);
  const subAt = (pos: number) => subs.findIndex((c) => pos >= c.at && pos < c.at + c.text.length);
  // 1. The anchor's collection for a bare kind.
  if (anchorCol?.col) {
    const kinds = new Map<string, ShownProduct[]>();
    for (const p of pool) {
      const c = colOf(p.title);
      if (c.col !== anchorCol.col || p.ref === anchor!.ref) continue;
      const k = kindOfTitle(p.title, pool);
      if (k) kinds.set(k, [...(kinds.get(k) ?? []), p]);
    }
    subs.forEach((sc, idx) => {
      const words = tok(sc.text);
      if (pool.some((p) => { const c = colOf(p.title); return c.first && words.some((t) => same(t.w, c.first)); })) return;
      const stem = (w: string) => { let x = w.toLowerCase(); if (x.length >= 4 && /[הת]$/.test(x)) x = x.slice(0, -1); return x; };
      for (const t of words) {
        const cands = [t.w, PREFIX.includes(t.w[0]) && t.w.length > 3 ? t.w.slice(1) : null].filter((x): x is string => !!x).map(stem);
        const hit = cands.map((c) => kinds.get(c)).find((v) => v && v.length === 1);
        if (!hit) continue;
        const prod = hit[0];
        // Another collection's product picked in this sub-clause gives way to it.
        for (let j = at.length - 1; j >= 0; j--) {
          const q = at[j].ref.productId ? byRef.get(at[j].ref.productId!) : undefined;
          if (q && subAt(at[j].pos) === idx && colOf(q.title).col !== anchorCol.col && !said(colOf(q.title).first)) at.splice(j, 1);
        }
        if (!at.some((y) => y.key === `id:${prod.ref}`)) at.push({ pos: sc.at + t.at, ref: { productId: prod.ref }, key: `id:${prod.ref}` });
        break;
      }
    });
  }
  // 2. Ambiguous across collections: the same name after the collection, its collection never named.
  for (let j = at.length - 1; j >= 0; j--) {
    const q = at[j].ref.productId ? byRef.get(at[j].ref.productId!) : undefined;
    if (!q) continue;
    const c = colOf(q.title);
    if (!c.col || said(c.first) || (anchorCol && c.col === anchorCol.col)) continue;
    const twin = pool.some((o) => o.ref !== q.ref && (() => { const d = colOf(o.title); return d.col && d.col !== c.col && d.rest === c.rest; })());
    if (twin) at.splice(j, 1);
  }
}

/** The reply's clauses, each split again at "או" / "וגם" (one mention each); text and start offset. */
export function subClauses(reply: string): Array<{ text: string; at: number }> {
  const out: Array<{ text: string; at: number }> = [];
  for (const m of String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)) {
    const base = m.index ?? 0;
    let last = 0;
    for (const j of m[0].matchAll(/\s(?:או|וגם)\s/g)) {
      out.push({ text: m[0].slice(last, j.index), at: base + last });
      last = (j.index ?? 0) + j[0].length;
    }
    out.push({ text: m[0].slice(last), at: base + last });
  }
  return out.filter((c) => c.text.trim());
}

/**
 * Per clause: a collection the clause names (a first word that starts two titles or more, as namedByCollection reads
 * it) with a kind said in that same clause gives that collection's product of that kind, ranked as namedByCollection
 * ranks, and only when it is the ONE product of that collection and kind; no kind in the clause, nothing.
 */
export function namedByCollectionPerClause(reply: string, pool: ShownProduct[], incoming = "", earlier: string[] = []): Array<{ p: ShownProduct; pos: number }> {
  const out: Array<{ p: ShownProduct; pos: number }> = [];
  for (const sc of subClauses(reply)) {
    const m = { 0: sc.text, index: sc.at };
    const clause = sc.text;
    if (SETS_ASIDE.test(clause)) continue;
    // namedByCollection on the clause alone, with only that clause's own kinds (no reply, ask or earlier fallback).
    for (const h of namedByCollection(clause, "", pool, null, [], [incoming, ...earlier].join(" "))) {
      // Only with confidence: the one product of that collection and kind ("כמה דגמי טייץ Astra" names none of them).
      const col = headOf(h.p.title)[0];
      const kind = kindOfTitle(h.p.title, pool);
      if (pool.filter((q) => headOf(q.title)[0] === col && kindOfTitle(q.title, pool) === kind).length !== 1) continue;
      out.push({ p: h.p, pos: (m.index ?? 0) + Math.max(0, h.pos) });
    }
  }
  return out;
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

/**
 * Structured product ids, SHADOW (Omer, 2026-12-09: build it, shadow first; the switch to live needs his word). The
 * model's respond.products against the text pick, for the trace only; the cards still come from the text.
 *   valid      ids the turn's pool holds (its search hits, the catalogue, the products shown in the last turns)
 *   unknown    ids the pool does not hold: never carded, even when live
 *   agree      the valid ids and the text pick are the same set
 *   onlyIds    ids the text pick did not card;  onlyText: text-picked ids the model did not list
 *   unmentioned  valid ids whose product the reply's text never mentions (title, model word or content word)
 */
export interface IdShadow { given: number; valid: string[]; unknown: string[]; text: string[]; agree: boolean; onlyIds: string[]; onlyText: string[]; unmentioned: string[] }
export function idShadow(raw: unknown, pool: ShownProduct[], textIds: string[], reply: string): IdShadow | null {
  if (!Array.isArray(raw)) return null;
  const byRef = new Map<string, ShownProduct>();
  for (const p of pool) if (p?.ref && !byRef.has(String(p.ref))) byRef.set(String(p.ref), p);
  const ids: string[] = [];
  for (const x of raw) {
    const id = String((x && typeof x === "object" ? (x as any).id : x) ?? "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  const valid = ids.filter((id) => byRef.has(id));
  const unknown = ids.filter((id) => !byRef.has(id)).map((id) => id.slice(0, 40));
  const text = [...new Set(textIds.filter(Boolean))];
  const replyToks = tok(reply).map((t) => t.w);
  const mentions = (p: ShownProduct) => {
    if (text.includes(p.ref) || namedInReply(reply, [p]).length) return true;
    const content = tok(p.title).map((t) => t.w).filter((w) => w.length >= 3 && !GENERIC.has(w));
    return content.some((w) => replyToks.some((t) => same(t, w)));
  };
  const onlyIds = valid.filter((id) => !text.includes(id));
  const onlyText = text.filter((id) => !valid.includes(id));
  return { given: ids.length, valid, unknown, text, agree: onlyIds.length === 0 && onlyText.length === 0, onlyIds, onlyText, unmentioned: valid.filter((id) => !mentions(byRef.get(id)!)) };
}
