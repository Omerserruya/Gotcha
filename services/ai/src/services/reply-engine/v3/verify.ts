/**
 * The claim verifier (the doc's component 8). The model declares every sensitive claim with its source; code checks
 * each against that source. Nothing is deleted from the reply: a failure is a reason for ONE re-ask, and a second
 * failure is a hand-over. The customer's own words are never a source (they are not in the source map at all).
 */
import { promoNotInSources, PROMO_REASON } from "./promos";
import { wordsAddedToName } from "./cards";
import { commitmentsIn, commitmentBacked, commitmentReason, commitmentIn, COMMITMENT_REASON } from "./commitments";

export type V3ClaimKind = "price" | "stock" | "status" | "material" | "size" | "action" | "fact";
export interface V3Claim { kind: V3ClaimKind; value: string; sourceId: string }
export interface V3Source { id: string; kind: "knowledge" | "product" | "order" | "tool"; text: string; ok?: boolean; action?: boolean }
export interface VerifyResult { ok: boolean; verified: number; failed: Array<{ claim?: V3Claim; reason: string }> }

const norm = (s: string) => String(s ?? "").toLowerCase().replace(/[֑-ׇ]/g, "").replace(/[״"׳']/g, "").replace(/\s+/g, " ").trim();
const numbers = (s: string) => (String(s ?? "").replace(/(\d),(\d{3})/g, "$1$2").match(/\d+(?:\.\d+)?/g) ?? []).map((n) => String(Number(n)));
/** A Hebrew word with its one-letter prefixes off (ב, ה, ו, ל, מ, ש, כ), so "מפרספקס" matches "פרספקס". */
const stems = (w: string) => { const out = [w]; let x = w; while (/^[בהולמשכ]/.test(x) && x.length > 3) { x = x.slice(1); out.push(x); } return out; };
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);

/** A link compared as a reader sees it: decoded, lower case, without its scheme, "www." or a final "/". */
const LINK = /https?:\/\/[^\s<>"'`]+/giu;
export function linkKey(raw: string): string {
  let d = String(raw ?? "").replace(/[.,!?;:…»"'*_~)\]]+$/, "");
  try { d = decodeURI(d); } catch { /* as written */ }
  return d.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, "").replace(/\/+$/, "");
}
/**
 * The links in a claim's value are in the source when the source has the same link, decoded and normalised either
 * side (2026-11-28, prod replay: a decoded vs escaped permalink). A link the source does not have fails: a broken
 * link is never sent. The rest of the value is checked as words.
 */
function linksIn(value: string, source: string): { ok: boolean; rest: string } {
  const links = String(value ?? "").match(LINK) ?? [];
  if (!links.length) return { ok: true, rest: value };
  const have = new Set((String(source ?? "").match(LINK) ?? []).map(linkKey));
  return { ok: links.every((l) => have.has(linkKey(l))), rest: String(value).replace(LINK, " ") };
}

/** A link without its query or fragment, as linkKey gives it. */
const pathKey = (k: string) => k.replace(/[?#].*$/, "").replace(/\/+$/, "");
/**
 * The reply's links that no source of the turn gives (2026-11-29, prod NE'A, chanivainberger: asked "אפשר קישור", the
 * reply sent ".../product/pretty-peach-blush/", a slug composed from the product's English name, a 404; the real one
 * is ".../product/סומק-magic-touch-face-collection-pretty-peach-blush/"). Only checked as a claim before, so a link
 * written with no claim went out unchecked. A link is the source's own link (decoded, normalised, its query aside),
 * or a site's home page whose host a source links to, or a wa.me / tel number a source has. Never composed.
 */
export function linksNotInSources(reply: string, sources: Map<string, V3Source>, knownLinks: readonly string[] = []): string[] {
  const links = String(reply ?? "").match(LINK) ?? [];
  if (!links.length) return [];
  const texts = [...sources.values()].map((x) => String(x.text ?? ""));
  // The store's own product pages it holds (its catalogue): a real page carried from an earlier turn is no invention.
  const keys = [...texts.flatMap((t) => t.match(LINK) ?? []), ...knownLinks.filter((l) => typeof l === "string" && /^https?:\/\//i.test(l))].map(linkKey);
  const have = new Set([...keys, ...keys.map(pathKey)]);
  const hosts = new Set(keys.map((k) => k.split("/")[0]).filter(Boolean));
  const digits = new Set(texts.flatMap((t) => (t.replace(/[\s\-()]/g, "").match(/\+?\d{7,}/g) ?? []).map((n) => n.replace(/^\+/, "").replace(/^0/, "972"))));
  const out: string[] = [];
  for (const l of links) {
    const k = linkKey(l);
    if (have.has(k) || have.has(pathKey(k))) continue;
    const [host, ...rest] = pathKey(k).split("/");
    if (!rest.length && hosts.has(host)) continue;
    if (host === "wa.me" && rest.length === 1 && digits.has(rest[0].replace(/^\+/, "").replace(/^0/, "972"))) continue;
    out.push(k);
  }
  return [...new Set(out)];
}
/**
 * A composed link (2026-12-15, P0, Omer's story reply on dev: ".../product/גקט-אלורי-בז" made from the item's name) is
 * never a hand-over by itself: a product of this turn whose own name has every word of the link's last part gives its
 * real link in its place; otherwise the link goes (dropComposedLinks).
 */
const linkWords = (t: string) => String(t ?? "").toLowerCase().replace(/[׳'"`’״]/g, "").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
export function realLinkFor(link: string, products: ReadonlyArray<{ title?: string | null; url?: string | null }>): string | null {
  const k = linkKey(link);
  const last = k.split("/").filter(Boolean).at(-1) ?? "";
  const words = linkWords(last);
  if (words.length < 2) return null;
  const hits = products.filter((p) => p?.url && /^https?:\/\//i.test(String(p.url)) && (() => { const tw = new Set(linkWords(String(p.title ?? ""))); return words.every((w) => tw.has(w)); })());
  // One product only: two that both fit are no answer to which one she meant.
  return hits.length === 1 ? String(hits[0].url) : null;
}
/** The reply with its composed links replaced by real ones where a product of this turn gives one. */
export function withRealLinks(reply: string, bad: readonly string[], products: ReadonlyArray<{ title?: string | null; url?: string | null }>): { text: string; replaced: number } {
  let replaced = 0;
  const badSet = new Set(bad);
  const text = String(reply ?? "").replace(LINK, (raw) => {
    if (!badSet.has(linkKey(raw))) return raw;
    const real = realLinkFor(raw, products);
    if (!real) return raw;
    replaced++;
    const tail = /[.,!?;:…»"'*_~)\]]+$/.exec(raw)?.[0] ?? "";
    return real + tail;
  });
  return { text, replaced };
}
/** The reply without the sentences that hold a composed link; null when nothing of substance is left. */
export function dropComposedLinks(reply: string, bad: readonly string[]): string | null {
  const badSet = new Set(bad);
  const pieces = (String(reply ?? "").match(/(?:https?:\/\/\S+|[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).map((x) => x.trim()).filter(Boolean);
  const kept = pieces.filter((x) => !(x.match(LINK) ?? []).some((l) => badSet.has(linkKey(l))));
  if (kept.length === pieces.length) return null;
  const text = kept.join(" ").trim();
  return text.split(/\s+/).filter(Boolean).length >= 3 ? text : null;
}
const LINK_REASON = /^the reply states a link no source of this turn gives \("(.+?)"\)/;

const HE_MONTHS = ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];
const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthOf = (w: string): number => {
  const x = String(w ?? "").toLowerCase().replace(/^[בלו]/, "");
  const he = HE_MONTHS.indexOf(x);
  if (he >= 0) return he + 1;
  const en = EN_MONTHS.indexOf(x.slice(0, 3));
  return en >= 0 && /^[a-z]+$/.test(x) ? en + 1 : 0;
};
const ok = (d: number, m: number) => d >= 1 && d <= 31 && m >= 1 && m <= 12;
/** Words that make a number pair a date ("עד 31.12", "valid until 31/12"), so "1.5 ליטר" is never one. */
const DATE_CONTEXT = /(?:(?<![\u0590-\u05FF])(?:עד|ועד|בתוקף|תוקף|תקף|תקפה|בתאריך|תאריך|מתאריך|החל\s+מ|מה-?|נגמר|נגמרת|מסתיים|מסתיימת)|\b(?:until|till|through|by|ends?|expires?|valid|from|on)\b)[\s:ה-]*$/iu;
/**
 * The calendar dates in a text, as "day-month" keys. `inContext`: only a pair a date word comes before, or one with
 * a year, or one written with a month's name (the reply's side); a source's every date counts.
 */
export function datesIn(text: string, inContext = false): Set<string> {
  const t = String(text ?? "");
  const out = new Set<string>();
  for (const m of t.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})/g)) if (ok(+m[3], +m[2])) out.add(`${+m[3]}-${+m[2]}`);
  // Never a price, a percent or a measure ("עד 12.5 ₪", "2.5 ליטר"): a pair a currency or unit follows is no date.
  for (const m of t.matchAll(/(?<![\d.,/])(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?(?![\d,]|\.\d|\s*(?:₪|ש["״]?ח|%|ק["״]?ג|גר?(?![\u0590-\u05FF])|ליטר|מ["״]?ל|ס["״]?מ|מ["״]?מ|מטר|cm|mm|kg|ml|l\b|nis|ils|\$|€))/giu)) {
    const d = +m[1], mo = +m[2];
    if (!ok(d, mo)) continue;
    if (inContext && !m[3] && !DATE_CONTEXT.test(t.slice(Math.max(0, (m.index ?? 0) - 20), m.index))) continue;
    out.add(`${d}-${mo}`);
  }
  for (const m of t.matchAll(/(?<!\d)(\d{1,2})\s+(?:ב|ל)?([\u0590-\u05FF]+|[A-Za-z]+)/gu)) { const mo = monthOf(m[2]); if (mo && ok(+m[1], mo)) out.add(`${+m[1]}-${mo}`); }
  for (const m of t.matchAll(/\b([A-Za-z]+)\s+(\d{1,2})(?!\d)/g)) { const mo = monthOf(m[1]); if (mo && ok(+m[2], mo)) out.add(`${+m[2]}-${mo}`); }
  return out;
}
/** A sale or a code said to end on a relative day ("המבצע בתוקף עד סוף השבוע", "the sale ends tomorrow"). */
const RELATIVE_END = /(?<![\u0590-\u05FF])(?:ה?מבצע|ה?הנחה|ה?קוד|ה?קופון|ה?הטבה)\s+(?:\S+\s+){0,2}?(?:בתוקף|תקף|תקפה|נגמר|נגמרת|מסתיים|מסתיימת)\s+(?:עד\s+)?(?:ה?יום|מחר|ה?שבוע|ה?חודש|סוף\s+ה?שבוע|סוף\s+ה?חודש)(?![\u0590-\u05FF])|\b(?:sale|offer|discount|code|coupon)\s+(?:\w+\s+){0,2}?(?:ends?|expires?|is\s+valid|lasts)\s+(?:until\s+)?(?:today|tomorrow|this\s+week|this\s+month|the\s+end\s+of\s+(?:the\s+)?(?:week|month))\b/iu;
/**
 * A date or an end the reply states that no source of the turn gives (2026-11-29, Omer: promotions "until when",
 * never a guessed date). Null when every date it states is in a source.
 */
export function dateNotInSources(reply: string, sources: Map<string, V3Source>): string | null {
  const said = datesIn(reply, true);
  const texts = [...sources.values()].map((x) => String(x.text ?? ""));
  if (said.size) {
    const have = new Set(texts.flatMap((x) => [...datesIn(x)]));
    for (const k of said) if (!have.has(k)) return k.replace("-", ".");
  }
  const rel = RELATIVE_END.exec(String(reply ?? ""));
  if (rel && !texts.some((x) => x.toLowerCase().includes(rel[0].toLowerCase()))) return rel[0].slice(0, 40);
  return null;
}
const DATE_REASON = /^the reply states a date no source of this turn gives \("(.+?)"\)/;

/**
 * Phone numbers as whole numbers (2026-12-03, replay of e996f2445: the business's WhatsApp line written as 972... and
 * its phone with other dashes failed as "not in the source"). Digits with spaces, dashes, dots or brackets between, 9 to
 * 13 of them, keyed in the local form: a leading +972/972 becomes 0.
 */
const PHONE = /(?<![\d])(?:\+?\d[\d\s\-.()]{7,18}\d)(?![\d])/g;
export function phonesIn(s: string): string[] {
  const out: string[] = [];
  for (const m of String(s ?? "").match(PHONE) ?? []) {
    let d = m.replace(/\D/g, "");
    if (d.length < 9 || d.length > 13) continue;
    if (/^972/.test(d)) d = "0" + d.slice(3);
    if (!/^0/.test(d)) continue;
    out.push(d);
  }
  return out;
}
const phoneKeys = (s: string) => {
  // A wa.me / tel: link holds the number too.
  const fromLinks = [...String(s ?? "").matchAll(/(?:wa\.me\/|tel:|phone=)\+?(\d{9,13})/gi)].map((m) => m[1]);
  return new Set([...phonesIn(s), ...phonesIn(fromLinks.join(" "))]);
};

function valueIn(value: string, source: string): boolean {
  // Every phone of the value is a phone of the source; then the value is checked without them.
  const ph = phonesIn(value);
  if (ph.length) {
    const have = phoneKeys(source);
    if (!ph.every((p) => have.has(p))) return false;
    value = String(value).replace(PHONE, (m) => (phonesIn(m).length ? " " : m));
    if (!words(value).some((w) => /\p{L}/u.test(w)) && !numbers(value).length) return true;
  }
  const l = linksIn(value, source);
  if (!l.ok) return false;
  if (l.rest !== value) {
    // Only a link (and words a label carries, "קישור:"): the link decides.
    const left = words(l.rest).filter((w) => !/^(?:קישור|לינק|link|url|here|כאן)$/.test(w));
    if (!left.length) return true;
    value = l.rest;
  }
  // Numbers as numbers ("2.2" splits into single digits as words): every number of the value is in the source.
  const ns = numbers(value);
  if (ns.length) {
    const have = new Set(numbers(source));
    if (!ns.every((n) => have.has(n))) return false;
    if (!words(value).some((w) => /\p{L}/u.test(w))) return true;
  }
  const src = norm(source);
  const srcWords = new Set(words(source).flatMap(stems));
  const ws = words(value).filter((w) => !/^(?:עשוי|עשויה|עשויים|מ|של|the|of|is|made)$/.test(w));
  if (!ws.length) return false;
  return ws.every((w) => stems(w).some((x) => srcWords.has(x) || src.includes(x)));
}

const STOCK_NEG = /(?<![\u0590-\u05FF])(?:לא|אין|אזל|נגמר)(?![\u0590-\u05FF])|\b(?:not|no|out|unavailable|sold)\b/iu;
const IN_STOCK = /instock|in[_ ]stock|במלאי|available|זמין|"stock_status":\s*"instock"|inventory_quantity":\s*[1-9]/i;
const OUT_STOCK = /outofstock|out[_ ]of[_ ]stock|אזל|לא במלאי|sold out|unavailable/i;

export function checkClaim(c: V3Claim, sources: Map<string, V3Source>): string | null {
  const named = sources.get(String(c?.sourceId ?? ""));
  const why = named ? checkAgainst(c, named) : `the ${c?.kind ?? "claim"} "${c?.value ?? ""}" names no source this turn has (sourceId ${c?.sourceId || "missing"})`;
  if (!why || c?.kind === "action") return why;
  // A fact is verified by any source that holds it, not only the id the model wrote (2026-11-23, prod replay: a pasted
  // description, "previous_reply" or "business" as the id failed facts that were in a block this turn).
  for (const s of sources.values()) if (s !== named && !checkAgainst(c, s)) return null;
  return why;
}

function checkAgainst(c: V3Claim, s: V3Source): string | null {
  switch (c.kind) {
    case "price": {
      const ns = numbers(c.value);
      if (!ns.length) return `the price "${c.value}" has no number`;
      const have = new Set(numbers(s.text));
      return ns.every((n) => have.has(n)) ? null : `the price ${c.value} is not in ${s.id}`;
    }
    case "stock": {
      // Stock is the store's own read of this turn, never a text (2026-11-29, prod Amazonas: the onboarding's sample
      // products were said to be "in stock now" from the knowledge while the store search timed out).
      // The business's own stock POLICY in its knowledge ("כל המוצרים באתר במלאי") is its word for every product
      // (2026-12-06, prod: handed over); a product's stock in a text still is not.
      // The owner's own rule ("X לא זמין ואין צפי", 2026-12-08, dev final round of c8a421a80: declared as a stock claim
      // from business_rules, refused, the right answer handed over): a fact the rule states, checked against the rule's
      // words like any rule fact (the prompt's precedence: a rule beats the knowledge).
      // Same words, same side: "במלאי" must not pass on a rule that says "אין צפי לחזרה למלאי".
      if (s.id === "business_rules") return valueIn(c.value, s.text) && STOCK_NEG.test(c.value) === STOCK_NEG.test(s.text) ? null : `the stock "${c.value}" is not what the business's rules say`;
      if (s.kind === "knowledge") return !/אזל|out|לא במלאי|sold|unavailable|אין/i.test(c.value) && stockPolicyIn(s.text) ? null : `${s.id} is not the store's own read: stock comes only from a product the store returned this turn`;
      const out = /אזל|out|לא במלאי|sold|unavailable|אין/i.test(c.value);
      if (out) return OUT_STOCK.test(s.text) ? null : `${s.id} does not say it is out of stock`;
      return IN_STOCK.test(s.text) && !OUT_STOCK.test(s.text) ? null : `${s.id} does not say it is in stock`;
    }
    case "action":
      // A policy or a business fact declared as an action (2026-11-23, prod replay: "התשלום מתבצע דרך האתר בלבד" as an
      // action failed, and the right answer was handed over): checked as a fact against its source.
      if (s.kind !== "tool") return valueIn(c.value, s.text) ? null : `the "${c.value}" is not in ${s.id}`;
      if (!s.action) return `the action "${c.value}" is backed by no action tool result`;
      return s.ok ? null : `the action tool behind "${c.value}" did not succeed`;
    default:
      return valueIn(c.value, s.text) ? null : `the ${c.kind} "${c.value}" is not in ${s.id}`;
  }
}

/** A sentence of the knowledge that says EVERYTHING (on the site) is in stock: the business's policy, not one product. */
const ALL_WORD = /(?<![\u0590-\u05FF])(?:כל|כלל)(?![\u0590-\u05FF])|\b(?:all|every(?:thing)?)\b/iu;
export function stockPolicyIn(text: string): boolean {
  return (String(text ?? "").match(/[^.!?\n]+/g) ?? []).some((x) => ALL_WORD.test(x) && IN_STOCK.test(x) && !OUT_STOCK.test(x));
}

/**
 * A sum the reply worked out itself ("quantity: 2 + 3 + 1 = 6"; 2026-12-06, prod): right arithmetic, and every addend
 * a figure of this turn's sources (or the customer's own message). Its inputs are in context, so it is supported.
 */
export function computedSumBacked(value: string, sources: Map<string, V3Source>, customerSaid = ""): boolean {
  const m = /((?:\d+(?:\.\d+)?\s*[+×x*]\s*)+\d+(?:\.\d+)?)\s*=\s*(\d+(?:\.\d+)?)/u.exec(String(value ?? "").replace(/(\d),(\d{3})/g, "$1$2"));
  if (!m) return false;
  const terms = m[1].split(/\s*\+\s*/);
  let total = 0;
  const inputs: string[] = [];
  for (const t of terms) {
    const f = t.split(/\s*[×x*]\s*/).map(Number);
    if (f.some((n) => !Number.isFinite(n))) return false;
    total += f.reduce((a, b) => a * b, 1);
    inputs.push(...f.map(String));
  }
  if (Math.abs(total - Number(m[2])) > 0.005) return false;
  const have = new Set([...[...sources.values()].filter((x) => !(x.kind === "tool" && x.action)).flatMap((x) => numbers(x.text)), ...numbers(customerSaid)]);
  return inputs.every((n) => have.has(String(Number(n))));
}

/** A done-action in the reply's own words. Allowed only with a verified action claim or a real hand-over. */
export const DONE_ACTION = /(?<![֐-׿])(?:עשיתי|ביטלתי|העברתי|שלחתי|עדכנתי|החזרתי|ביצעתי|זיכיתי|החלפתי|רשמתי|הזמנתי|ביטלנו|העברנו|שלחנו|עדכנו|החזרנו|ביצענו|זיכינו|רשמנו)(?![֐-׿])|\bI(?:'ve| have)? (?:cancelled|canceled|refunded|sent|updated|changed|forwarded|passed)\b/iu;
/** A price in the text: a number beside a currency. */
const BUDGET = /(?<![\u0590-\u05FF])[ובל]?(?:ה)?(?:תקציב|תקציבך|תקציבה)|\bbudget\b/iu;
/** The customer's figures, "10 אלף" and "10K" as 10000 too. */
function customerFigures(text: string): Set<string> {
  const out = new Set<string>();
  const t = String(text ?? "").replace(/(\d),(\d{3})/g, "$1$2");
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(אלף|אלפים|k\b|K\b)?/giu)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n)) continue;
    out.add(String(n));
    if (m[2]) out.add(String(n * 1000));
  }
  return out;
}
/** Numbers in the reply's budget sentences that the customer wrote herself: hers, said back. */
export function budgetFiguresSaidBack(reply: string, customerSaid: string | undefined): string[] {
  const hers = customerFigures(customerSaid ?? "");
  if (!hers.size) return [];
  const out: string[] = [];
  for (const sentence of String(reply ?? "").split(/(?<=[.!?])\s+|\n+/u)) {
    if (!BUDGET.test(sentence)) continue;
    for (const n of customerFigures(sentence)) if (hers.has(n)) out.push(n);
  }
  return out;
}
/**
 * Prices she listed herself, said back to her (2026-12-15, Support's audit: a supplier's own price list, "1590 ל-10
 * סרטונים 2190-15 סרטונים", acknowledged back, was the hand-over line). Only a message of hers that states two or more
 * figures and asks nothing: a single figure she suggests ("300?") still needs a source.
 */
export function listedFiguresOfHers(customerSaid: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const line of String(customerSaid ?? "").split(/\n+/)) {
    if (/[?？]/.test(line)) continue;
    const figs = [...customerFigures(line)].filter((n) => Number(n) >= 10);
    if (figs.length >= 2) for (const n of figs) out.add(n);
  }
  return out;
}
const PRICE_IN_TEXT = /(?:₪\s*\d|\d[\d,.]*\s*(?:₪|ש"ח|ש״ח|שח|nis|ils|\$|usd|eur|€))/iu;

/**
 * Style faults that are re-ask reasons, never edits (2026-11-23, first dev turn: "ספר/י לי" in a greeting): v2's own
 * style checker, the kinds that are wrong whatever the answer.
 */
import { checkReplyStyle } from "../../reply-style-check.service";
import { materialClaimContradicted } from "../gates";
const STYLE_REASKS = new Set(["banned_phrase", "slash_form", "gendered_address", "mixed_address", "self_gender", "foreign_script", "menu_greeting", "source_leak", "self_intro"]);
export function styleReasons(reply: string, i: { locale: "he" | "en"; incoming: string; firstReply: boolean; addressForm: "feminine" | null; smallTalk: boolean }): string[] {
  const out: string[] = [];
  let v: Array<{ kind: string; match: string }> = [];
  try {
    v = checkReplyStyle(reply, { locale: i.locale, isFirstReply: i.firstReply, incomingMessage: i.incoming, addressForm: i.addressForm, productFactsAvailable: true, shopFloor: true, toolsOffered: [], customerClosing: false } as any) as any;
  } catch { v = []; }
  for (const x of v) if (STYLE_REASKS.has(x.kind)) out.push(`style: ${x.kind.replace(/_/g, " ")} ("${String(x.match).slice(0, 40)}")`);
  // A bare greeting or thanks gets a short line (the doc: "היי, איך אפשר לעזור?").
  if (i.smallTalk && reply.split(/\s+/).filter(Boolean).length > 12) out.push("style: a greeting, a thanks or a yes/no gets one short line, nothing more");
  return [...new Set(out)];
}

const SIZE_IN_TEXT = /\d+(?:[.,]\d+)?\s*(?:ס["״']?מ|מ["״']?מ|cm|mm)(?![\u0590-\u05FF\w])/iu;
const UNDECLARED: Array<[V3ClaimKind, RegExp]> = [
  ["stock", /(?<![\u0590-\u05FF])(?:במלאי|אזל(?:ה|ו)?|לא\s+במלאי|חסר\s+במלאי|יש\s+במלאי)(?![\u0590-\u05FF])|\b(?:in stock|out of stock|sold out)\b/iu],
  ["material", /(?<![\u0590-\u05FF])(?:עשוי|עשויה|עשויים|עשויות|מיוצר|מיוצרת)\s+מ|\bmade (?:of|from)\b/iu],
  ["status", /(?<![\u0590-\u05FF])(?:ההזמנה|החבילה|המשלוח)\s+(?:שלך\s+|שלכם\s+)?(?:נשלחה|נשלח|בדרך|נמסרה|נמסר|בהכנה|בטיפול|בוטלה|הגיעה|מוכנה)(?![\u0590-\u05FF])|\b(?:has been|was) (?:shipped|delivered|cancelled)\b/iu],
  ["size", SIZE_IN_TEXT],
];

/**
 * The sentences of a reply that state the fact an "undeclared" reason names ("the reply states a size it did not
 * declare..."): by the same patterns the check found it with (price, stock, material, status, size). For the engine's
 * salvage, which drops failing sentences: an undeclared fact has no claim value to find its sentence by.
 */
export function statesUndeclared(reason: string, sentence: string): boolean {
  const dt = DATE_REASON.exec(String(reason ?? ""));
  if (dt) return [...datesIn(sentence, true)].some((k) => k.replace("-", ".") === dt[1]) || String(sentence ?? "").toLowerCase().includes(dt[1].toLowerCase());
  const pr = PROMO_REASON.exec(String(reason ?? ""));
  if (pr) return String(sentence ?? "").toLowerCase().includes(pr[1].toLowerCase()) || (pr[1].length > 3 && String(sentence ?? "").replace(/\s+/g, "").includes(pr[1].replace(/\s+/g, "")));
  const cm = COMMITMENT_REASON.exec(String(reason ?? ""));
  // The check already found her asking to come (or the match would not be there): a plain yes with a time counts here.
  if (cm) return !!commitmentIn(sentence, "להגיע") || String(sentence ?? "").includes(cm[1].slice(0, 40));
  const l = LINK_REASON.exec(String(reason ?? ""));
  if (l) return (String(sentence ?? "").match(LINK) ?? []).some((x) => linkKey(x) === l[1]);
  const m = /^the reply states an? (\w+) it did not declare/.exec(String(reason ?? ""));
  if (!m) return false;
  if (m[1] === "price") return PRICE_IN_TEXT.test(sentence);
  const re = UNDECLARED.find(([k]) => k === m[1])?.[1];
  return !!re && re.test(sentence);
}

/**
 * An undeclared fact this turn's sources back (2026-12-06), so it is no re-ask and no hand-over:
 *   size      every figure of every size the reply states is a figure of a source (the knowledge, a product, an order,
 *             a read tool's result; never an action's echo).
 *   stock     the turn read a product or a read tool answered: the stock words come from that data (a product's own
 *             availability), and a contradiction is not this check's (it never could tell one).
 *   material  the turn read a product or the knowledge (what the data says it is made of; materialClaimContradicted
 *             still fails a material the data contradicts).
 *   status    the turn read an order (an order source, or a read tool's ok result about an order).
 * Anything else (no such source) stays a reason: a value nothing in context supports.
 */
export function undeclaredSupported(kind: V3ClaimKind, reply: string, sources: Map<string, V3Source>): boolean {
  const read = [...sources.values()].filter((x) => !(x.kind === "tool" && (x.action || x.ok === false)));
  if (!read.length) return false;
  if (kind === "size") {
    const have = new Set(read.flatMap((x) => numbers(x.text)));
    const sizes = String(reply ?? "").match(new RegExp(SIZE_IN_TEXT.source, "giu")) ?? [];
    return sizes.length > 0 && sizes.every((m) => { const n = numbers(m); return n.length > 0 && n.every((x) => have.has(x)); });
  }
  if (kind === "stock") return read.some((x) => x.kind === "product" || x.kind === "tool");
  if (kind === "material") return read.some((x) => x.kind === "product" || x.kind === "knowledge");
  if (kind === "status") return read.some((x) => x.kind === "order" || (x.kind === "tool" && /order|הזמנ/i.test(x.text)));
  return false;
}

/** A sentence that says the store has, makes or sells something (in a size): an availability claim, never her need. */
const ASSERTS_AVAILABLE = /(?<![\u0590-\u05FF])(?:יש(?:\s+לנו)?|קיים|קיימת|קיימים|קיימות|מגיע(?:ה|ים|ות)?\s+ב|זמינ(?:ה|ים|ות)?|זמין|מייצרים|מייצרת|מייצר|מוכרים|אפשר\s+להזמין|ניתן\s+להזמין|אפשר\s+לקבל|ניתן\s+לקבל)(?![\u0590-\u05FF])|\b(?:we\s+have|in\s+stock|available\s+in|comes?\s+in|we\s+make|we\s+sell|can\s+(?:be\s+)?order(?:ed)?)\b/iu;
/** A source that says the business makes to measure: then her own size is one it can make. */
const MADE_TO_MEASURE = /(?<![\u0590-\u05FF])(?:לפי\s+מידה|לפי\s+(?:ה)?מידות|בכל\s+מידה|כל\s+מידה|בהתאמה\s+אישית|מידה\s+מדויקת|בהזמנה\s+אישית|במידה\s+אישית)(?![\u0590-\u05FF])|\b(?:made\s+to\s+measure|custom(?:\s+|-)?(?:size|made|sizes)|any\s+size)\b/iu;

/**
 * The reply's sizes that only repeat the customer's own (2026-11-25, prod Alea: "מפה שקופה לשולחן זכוכית קטן בקוטר 50"
 * was answered from the knowledge, echoed "בקוטר 50 ס״מ", and failed as an undeclared size). Per sentence with a size:
 * every number is one she wrote this turn or in her last messages, AND the sentence restates her need. A sentence that
 * says the store has, makes or sells it in that size ("יש מפה בקוטר 50 ס״מ") is an availability claim and needs a source,
 * unless a source of this turn says the business makes to measure (the Supervisor, 2026-11-25).
 */
/**
 * The numbers the customer gave, with her measure in centimetres too (2026-11-28: "1.20 מטר" answered as "120 ס״מ",
 * "800 מ״מ" as "80 ס״מ"): a metre size counts as itself and ×100, a millimetre one as itself and ÷10.
 */
export function customerNumbers(customerSaid: string): Set<string> {
  const out = new Set(numbers(customerSaid));
  const t = String(customerSaid ?? "").replace(/(\d),(\d{3})/g, "$1$2");
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(מטרים|מטר|מ['׳](?![\u0590-\u05FF])|m(?![a-z])|מ["״]מ|mm)/giu)) {
    const n = Number(m[1].replace(",", "."));
    if (!Number.isFinite(n)) continue;
    const unit = m[2].toLowerCase();
    const cm = /^(?:mm|מ["״]מ)$/u.test(unit) ? n / 10 : n * 100;
    out.add(String(Math.round(cm * 100) / 100));
  }
  return out;
}

/**
 * A size claim whose numbers are the customer's own (2026-11-28, prod replay: "120 ס״מ רוחב" declared with sourceId
 * "customer" failed as naming no source, and the turn was handed over). Her words are never a source for the store's
 * facts: this passes only a size she gave, said back as hers, never as something the store has or makes in it (unless
 * a source of the turn says it makes to measure), the same rule as an undeclared size (sizesAreTheCustomers).
 */
export function sizeIsTheCustomers(c: V3Claim, reply: string, customerSaid: string | undefined, sources?: Map<string, V3Source>): boolean {
  if (c?.kind !== "size" || !customerSaid) return false;
  const ns = numbers(String(c.value ?? ""));
  if (!ns.length) return false;
  const hers = customerNumbers(customerSaid);
  if (!ns.every((n) => hers.has(n))) return false;
  const custom = [...(sources?.values() ?? [])].some((x) => (x.kind === "knowledge" || x.kind === "product") && MADE_TO_MEASURE.test(x.text));
  const sentences = (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).filter((x) => ns.some((n) => numbers(x).includes(n)));
  return sentences.every((x) => !ASSERTS_AVAILABLE.test(x) || custom);
}

/** Words that say the figure is from HER document ("בחשבונית ששלחת", "בצילום", "in the receipt you sent"). */
const HER_IMAGE = /(?<![\u0590-\u05FF])(?:ששלחת|ששלחתם|ששלחת\s+לנו|שצילמת|שצירפת|בצילום|בתמונה|בחשבונית|בקבלה|באישור|במסמך|שלך)(?![\u0590-\u05FF])|\b(?:you sent|your (?:invoice|receipt|photo|screenshot|order confirmation)|in the (?:photo|picture|screenshot|invoice|receipt))\b/iu;
const HER_IMAGE_SOURCE = /customer|client|photo|image|picture|screenshot|upload|צילום|תמונה|לקוח|לקוחה|חשבונית|קבלה/iu;
/**
 * A figure read from the customer's own image (2026-11-28, prod replay: "the price '₪905.00' names no source this turn
 * has (sourceId [customer photo])", and ₪678.75 from "צילום שהלקוחה שלחה", both handed over). Her image is no source
 * for the store's prices: this passes only a price or fact said back as HERS, in every sentence that has its number
 * ("בחשבונית ששלחת הסכום הוא ₪905"), on a turn whose customer sent an image, cited as from her (customer, photo...).
 */
export function figureIsFromHerImage(c: V3Claim, reply: string, customerImage: boolean | undefined): boolean {
  if (!customerImage || (c?.kind !== "price" && c?.kind !== "fact")) return false;
  if (!HER_IMAGE_SOURCE.test(String(c.sourceId ?? ""))) return false;
  const ns = numbers(String(c.value ?? ""));
  if (!ns.length) return false;
  const sentences = (String(reply ?? "").match(/(?:[^.!?\n]|(?<=\d)\.(?=\d))+[.!?]*/g) ?? []).filter((x) => ns.some((n) => numbers(x).includes(n)));
  return sentences.length > 0 && sentences.every((x) => HER_IMAGE.test(x));
}

export function sizesAreTheCustomers(reply: string, customerSaid: string | undefined, sources?: Map<string, V3Source>): boolean {
  if (!customerSaid) return false;
  const hers = customerNumbers(customerSaid);
  const sentences = (String(reply ?? "").match(/[^.!?\n]+[.!?]*/g) ?? []).filter((x) => SIZE_IN_TEXT.test(x));
  if (!sentences.length) return false;
  const custom = [...(sources?.values() ?? [])].some((x) => (x.kind === "knowledge" || x.kind === "product") && MADE_TO_MEASURE.test(x.text));
  return sentences.every((x) => {
    const sizes = x.match(new RegExp(SIZE_IN_TEXT.source, "giu")) ?? [];
    if (!sizes.every((m) => numbers(m).every((n) => hers.has(n)))) return false;
    return !ASSERTS_AVAILABLE.test(x) || custom;
  });
}

const NUM_HE = "שני|שתי|שניים|שתיים|שלושה|שלוש|ארבעה|ארבע|חמישה|חמש|שישה|שש|שבעה|שבע|שמונה|תשעה|תשע|עשרה|עשר";
/**
 * A count of what the store has ("יש שני חרדונים", "יש לנו רק 3 דגמים", "we have two models"), not hedged ("לפחות",
 * "כמה", "למשל", "at least", "for example").
 */
const STORE_COUNT = new RegExp(
  `(?<![\u0590-\u05FF])(?:יש(?:\\s+לנו)?|קיימים|קיימות|מוכרים|מחזיקים)\\s+(?:כרגע\\s+|כעת\\s+)?(?:רק\\s+)?(${NUM_HE}|\\d+)\\s+[\u0590-\u05FF]{2,}|\\b(?:we\\s+(?:have|carry|sell)|there\\s+are)\\s+(?:only\\s+)?(two|three|four|five|six|seven|eight|nine|ten|\\d+)\\s+[a-z]{3,}`, "iu");
const NOT_PRODUCTS = /^(?:ה?(?:דברים|דרכים|אפשרויות|שאלות|שלבים|סניפים|ימים|שעות|דקות|שבועות|חודשים|שנים|פעמים|תשלומים|ש"ח|ש״ח)|ways|options|things|steps|days|hours|branches|payments)$/iu;
const HEDGED = /(?<![\u0590-\u05FF])(?:לפחות|כמה|למשל|בין\s+היתר|כגון|for\s+example|at\s+least|such\s+as|including)(?![\u0590-\u05FF])/iu;
/**
 * The reply counts the store's products from what one turn read (2026-11-28, prod, Amazonas: "שני חרדונים" from a
 * search of six, then "יש כרגע לפחות שישה דגמי חרדון... קודם הוזכרו רק שני הדגמים"). The turn's products are a search's
 * page, never the whole range: a count is a re-ask to give them as examples or "at least". A count the knowledge
 * states is the business's own fact and passes. Only on a turn that read products.
 */
export function countsFromPartialList(reply: string, sources: Map<string, V3Source>): string | null {
  const all = [...sources.values()];
  if (!all.some((x) => x.kind === "product")) return null;
  for (const sentence of String(reply ?? "").split(/[.!?\n]+/)) {
    const m = STORE_COUNT.exec(sentence);
    if (!m || HEDGED.test(sentence)) continue;
    // Not a count of products: ways, options, things, steps, days, branches.
    if (NOT_PRODUCTS.test(String(m[0].split(/\s+/).at(-1) ?? ""))) continue;
    const n = String(m[1] ?? m[2] ?? "").toLowerCase();
    const knowledge = all.filter((x) => x.kind === "knowledge").map((x) => x.text.toLowerCase()).join("\n");
    if (n && new RegExp(`(?<![\\p{L}\\p{N}])${n}(?![\\p{L}\\p{N}])`, "u").test(knowledge)) continue;
    return m[0].slice(0, 60);
  }
  return null;
}

/** An action claim that is only the hand-over itself. */
export const HANDOFF_ACTION = /^\s*(?:hand[\s_-]?(?:off|over)|handed[\s_-]?over|transfer(?:red)?\s+to\s+(?:a\s+)?(?:person|human|team|agent|representative)|escalat\w*|(?:ה)?העברה\s+(?:ל|אל\s+)(?:נציג|נציגה|צוות|אדם)|הועבר(?:ה)?\s+(?:ל|אל\s+)(?:נציג|נציגה|צוות))\s*\.?\s*$/iu;
export function verifyTurn(i: { reply: string; claims: V3Claim[]; sources: Map<string, V3Source>; handoff: boolean; customerSaid?: string; customerImage?: boolean; knownLinks?: readonly string[] }): VerifyResult {
  const failed: VerifyResult["failed"] = [];
  let verified = 0;
  for (const c of i.claims ?? []) {
    // The hand-over itself declared as an action ("handoff", "העברה לנציג") on a turn that does hand over: the code
    // does it, no tool result backs it, and it is no claim about the world (2026-11-30, replay of Teva's turn: the
    // courier read answered, then "the action handoff is backed by no action tool result" failed the draft).
    if (i.handoff && c.kind === "action" && HANDOFF_ACTION.test(String(c.value ?? ""))) { verified++; continue; }
    const why = checkClaim(c, i.sources);
    if (why && sizeIsTheCustomers(c, String(i.reply ?? ""), i.customerSaid, i.sources)) { verified++; continue; }
    if (why && figureIsFromHerImage(c, String(i.reply ?? ""), i.customerImage)) { verified++; continue; }
    // A fact read off her own image (sourceId customer_photo): the image is in context, and no text can check it
    // (2026-12-06, prod: "Powered by Valuecard" from her screenshot was a hand-over). Never a price, stock, status or
    // an action: those still need a source of this turn.
    if (why && i.customerImage && c.kind === "fact" && HER_IMAGE_SOURCE.test(String(c.sourceId ?? ""))) { verified++; continue; }
    if (why && (c.kind === "fact" || c.kind === "size") && computedSumBacked(String(c.value ?? ""), i.sources, i.customerSaid)) { verified++; continue; }
    if (why) failed.push({ claim: c, reason: why }); else verified++;
  }
  const reply = String(i.reply ?? "");
  const actionOk = (i.claims ?? []).some((c) => c.kind === "action" && !checkClaim(c, i.sources));
  if (DONE_ACTION.test(reply) && !actionOk && !i.handoff) failed.push({ reason: "the reply says something was done, and no tool did it" });
  // A time, a visit, a hold or a call-back promised with nothing of this turn behind it (2026-12-02, Omer: "tomorrow at
  // 15:00 works" with no calendar tool and nothing in the knowledge). A hand-over does not excuse it: the line still
  // promises.
  const checkedClaims = (i.claims ?? []).filter((c) => !checkClaim(c, i.sources));
  for (const c of commitmentsIn(reply, i.customerSaid ?? "")) {
    if (!commitmentBacked(c.sentence, i.sources, checkedClaims)) { failed.push({ reason: commitmentReason(c.match) }); break; }
  }
  // A material the business's own data contradicts fails whatever was declared (2026-11-23, prod replay: "משטח הבמבוק
  // עשוי מעץ" went out though the product says "בסיס : פרספקס").
  const evidence = [...i.sources.values()].filter((x) => x.kind === "product" || x.kind === "knowledge").map((x) => x.text).join("\n");
  if (evidence && materialClaimContradicted(reply, evidence)) failed.push({ reason: "the material the reply states is not the one the product's data gives: say what the data says it is made of" });
  // A product called by words its own data does not have (2026-11-28, prod, Teva: "קמח תורמוס לבן מתוק" for "קמח תורמוס
  // במשקל"): one re-ask with its own name. Classed with the style reasons (engine.ts styleOnlyFailure): never a
  // hand-over on its own, and no sentence is cut for it.
  const products = [...i.sources.values()].filter((x) => x.kind === "product").map((x) => {
    let title = "";
    try { const j = JSON.parse(x.text); title = String(j?.name ?? j?.title ?? ""); } catch { title = ""; }
    return { title, text: x.text };
  }).filter((x) => x.title);
  const knowledgeText = [...i.sources.values()].filter((x) => x.kind === "knowledge").map((x) => x.text).join("\n");
  for (const a of wordsAddedToName(reply, products, knowledgeText)) {
    failed.push({ reason: `names a product with words its data does not have ("${a.words.join(" ").slice(0, 40)}"): call it by its own name, "${a.title.slice(0, 80)}", and describe it only as its data does` });
  }
  for (const k of linksNotInSources(reply, i.sources, i.knownLinks ?? [])) {
    failed.push({ reason: `the reply states a link no source of this turn gives ("${k}"): a link is only ever copied whole from a product's or the knowledge's own link, never composed; give the product's own link, or none` });
  }
  // A deal, a percentage, a code or a way to redeem that no source of this turn holds (2026-11-30, Omer: "a coupon
  // field in the cart" was invented for a promotion never found; a "40%" was said for a "37%").
  const promo = promoNotInSources(reply, i.sources, i.customerSaid ?? "");
  if (promo) failed.push({ reason: `the reply states a promotion no source of this turn gives ("${promo}"): say a deal, a percentage, a condition or a code only as a source of this turn states it, and how a code is used only when a source gives a code promotion; otherwise say none was found` });
  const dated = dateNotInSources(reply, i.sources);
  if (dated) failed.push({ reason: `the reply states a date no source of this turn gives ("${dated}"): say until when only as a source states it, or say nothing of when it ends` });
  const counted = countsFromPartialList(reply, i.sources);
  if (counted) failed.push({ reason: `counts the store's products from one search ("${counted}"): the search shows some of them, not all; give them as examples ("למשל") or say "at least"` });
  // An undeclared price whose number a source holds is declared for the model (2026-11-23: re-asking it cost turns).
  if (PRICE_IN_TEXT.test(reply) && !(i.claims ?? []).some((c) => c.kind === "price")) {
    // A sentence's own full stop is not part of its number ("₪678.75." is 678.75).
    const said = (reply.match(/\d[\d,.]*/g) ?? []).map((n) => String(Number(n.replace(/[.,]+$/, "").replace(/,/g, "")))).filter((n) => n !== "NaN");
    const have = new Set([...i.sources.values()].filter((x) => x.kind !== "tool" || !x.action).flatMap((x) => numbers(x.text)));
    // Her image's figures, said back as hers.
    for (const c of i.claims ?? []) if (figureIsFromHerImage(c, reply, i.customerImage)) for (const n of numbers(String(c.value ?? ""))) have.add(n);
    // Her own budget said back to her (2026-12-04, dev Medina c4dfb820 turn 4: "התקציב שלי עד 10 אלף", the draft said
    // "בתקציב של עד 10,000 ש״ח" and was cut to a bare question): a figure she wrote, in a sentence about her budget, is
    // hers. Never a product's price she suggested ("300?" "כן, 300 ש״ח" still needs a source).
    for (const n of budgetFiguresSaidBack(reply, i.customerSaid)) have.add(n);
    for (const n of listedFiguresOfHers(i.customerSaid)) have.add(n);
    if (!said.length || !said.every((n) => have.has(n))) failed.push({ reason: "the reply states a price it did not declare as a claim with its source" });
  }
  // Every other sensitive fact found in the text in code (2026-11-23, prod replay: 124 of 150 turns declared no
  // claim): stock, material, an order's status, a size or measurement. Undeclared, it is a re-ask reason.
  for (const [kind, re] of UNDECLARED) {
    if (!re.test(reply) || (i.claims ?? []).some((c) => c.kind === kind)) continue;
    if (kind === "size" && sizesAreTheCustomers(reply, i.customerSaid, i.sources)) continue;
    // Undeclared, but this turn's own sources hold it: supported, sent as it is (2026-12-06, Omer: "better a mistake
    // from too little control than control that blocks correct answers"; prod Amazonas: a delivery cost "150₪ up to 80
    // cm" straight from the knowledge was re-asked, then handed over).
    if (undeclaredSupported(kind, reply, i.sources)) continue;
    failed.push({ reason: `the reply states a ${kind} it did not declare as a claim with its source` });
  }
  return { ok: failed.length === 0, verified, failed };
}
