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
const GENERIC = new Set(["משטח", "משטחים", "הזזה", "מגש", "סט", "דגם", "מוצר", "מארז", "חבילה", "ערכה", "גודל", "מידה", "מידות", "צבע", "לבן", "שחור", "אפור", "שקוף", "חדש", "חדשה", "מבצע", "מתאים", "מתאימה", "של", "עם", "בלי", "לכל", "גדול", "קטן", "בינוני", "product", "set", "pack", "new", "the", "and", "with", "for"]);
const nameWords = (title: string): string[] =>
  [...new Set((String(title ?? "").toLowerCase().match(/[\p{L}]+/gu) ?? []).filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^(?:ס"?מ|cm|mm)$/.test(w)))];
/** The word said in the reply as a word, with at most one Hebrew prefix letter (ו, ה, ב, ל, מ, ש, כ). */
const says = (reply: string, w: string) => new RegExp(`(?<![${H}\\p{L}])(?:[והבלמשכ])?${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![${H}\\p{L}])`, "iu").test(reply);

/** A clause that sets a product aside ("לא מגיע ל...", "בניגוד לאלכסה", "במקום", "unlike X"): never a card from it. */
const SETS_ASIDE = new RegExp(`(?<![${H}])(?:[וש]?לא|אין|בניגוד|במקום|לעומת|פחות|unlike|instead|rather|not)(?![${H}\\p{L}])`, "iu");
/** The words a product is referred to by ("משטח אלכסה", "הדגם אדם"). */
const REF_NOUNS = new Set(["משטח", "משטחים", "דגם", "דגמים", "מוצר", "סט", "מגש", "מארז", "ערכה", "model", "product"]);
/** An outlet or second-grade item loses a tie ("אלכסה מציאון"). */
const OUTLET = /מציאון|outlet|סוג\s*ב|פגום|refurb/iu;
const PREFIX = "והבלמשכ";
const tok = (s: string) => [...String(s ?? "").toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ w: m[0], at: m.index ?? 0 }));
/** A reply word is the name word, or the name word with one Hebrew prefix letter. */
const same = (t: string, w: string) => t === w || (t.length === w.length + 1 && PREFIX.includes(t[0]) && t.slice(1) === w);
const letters = (w: string) => /^\p{L}{2,}$/u.test(w);

/**
 * The products the reply names (2026-11-24, prod replays). Per clause of the reply, never one that sets a product aside:
 *   - strong: two consecutive words of the product's name, one of them its own (in no other name, or only in an outlet
 *     twin of it): "סמובי אלכסה", "וסמובי אדם"; never a phrase several names share ("לבר מים")
 *   - weaker: a word in only this product's name (and in under 40% of the pool's names), right after a word a product is
 *     referred to by or the brand ("משטח אלכסה"); never for a product whose name is one word ("גלגלים": "הגלגלים
 *     מסתובבים" names no product)
 * Where two products match at the same place, the one more of whose name the clause says wins; a true tie names none.
 * An outlet twin never ties its main item: the word they share is the main item's own, not the twin's.
 */
export function namedByWord(reply: string, pool: ShownProduct[]): Array<{ p: ShownProduct; word: string; pos: number }> {
  const words = pool.map((p) => nameWords(p.title));
  const df = new Map<string, number>();
  for (const ws of words) for (const w of ws) df.set(w, (df.get(w) ?? 0) + 1);
  const common = (w: string) => pool.length >= 4 && (df.get(w) ?? 0) / pool.length >= 0.4;
  const brandish = new Set([...df.keys()].filter(common));
  const clauses = [...String(reply ?? "").matchAll(/[^,.;:!?\n]+/g)].map((m) => ({ text: m[0], at: m.index ?? 0 })).filter((c) => !SETS_ASIDE.test(c.text));
  const hits: Array<{ p: ShownProduct; word: string; pos: number; score: number }> = [];
  pool.forEach((p, k) => {
    const title = tok(p.title).map((x) => x.w).filter(letters);
    const mine = new Set(words[k]);
    // A word that identifies this product: in no other name, or only in outlet twins of it ("אלכסה מציאון" beside
    // "סמובי אלכסה"); never one most names share.
    const own = (x: string) => mine.has(x) && !common(x) && ((df.get(x) ?? 0) === 1 || (!OUTLET.test(p.title) && pool.every((o, m) => m === k || !words[m].includes(x) || OUTLET.test(o.title))));
    let best: { word: string; pos: number; score: number } | null = null;
    for (const c of clauses) {
      const ts = tok(c.text);
      const said = new Set(words[k].filter((w) => ts.some((t) => same(t.w, w))));
      const score = said.size;
      let hit: { word: string; at: number } | null = null;
      // Strong: two consecutive name words, in order.
      for (let j = 0; j + 1 < title.length && !hit; j++) {
        const [w1, w2] = [title[j], title[j + 1]];
        // The pair must hold a word that is this product's own ("לבר מים" is in three names: it names none).
        if (!own(w1) && !own(w2)) continue;
        for (let q = 0; q + 1 < ts.length; q++) if (same(ts[q].w, w1) && ts[q + 1].w === w2) { hit = { word: `${w1} ${w2}`, at: ts[q].at }; break; }
      }
      // Weaker: its own word, where a product is referred to.
      if (!hit && mine.size >= 2) {
        for (let q = 1; q < ts.length && !hit; q++) {
          const w = words[k].find((x) => own(x) && same(ts[q].w, x));
          if (!w) continue;
          const prev = ts[q - 1].w;
          if ([...REF_NOUNS, ...brandish].some((r) => same(prev, r))) hit = { word: w, at: ts[q].at };
        }
      }
      if (hit && (!best || score > best.score)) best = { word: hit.word, pos: c.at + hit.at, score };
    }
    if (best) hits.push({ p, ...best });
  });
  // One product per place: more of its name said wins; a true tie names none.
  const out: Array<{ p: ShownProduct; word: string; pos: number }> = [];
  const byPos = new Map<number, typeof hits>();
  for (const h of hits) byPos.set(h.pos, [...(byPos.get(h.pos) ?? []), h]);
  for (const group of byPos.values()) {
    const top = Math.max(...group.map((h) => h.score));
    let lead = group.filter((h) => h.score === top);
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
