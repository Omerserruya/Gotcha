/**
 * ════════════════════════════════════════════════════════════════════════════
 * ★★ LINKS IN A MESSAGE, SAID IN A FEW WORDS (Omer, 29.11)
 * ════════════════════════════════════════════════════════════════════════════
 * A customer's link in the inbox was a dead run of text; an AI reply's could
 * be 200 characters of percent-encoded Hebrew and tracking tags. Both now
 * open, and read as their host and path, decoded and cut short
 * ("smoovee-ltd.com/mattress/king"). A markdown [label](url) reads as its
 * label. The same rules as the widget's (frontend/public/widget, the
 * `__gotchaLinks` module), so a link reads the same on both sides.
 *
 * ★ Only http and https become links. Anything else (javascript:, data:,
 *   ftp:, a relative path) stays text. `www.` alone gets https.
 * ★ Returns parts; nothing here writes HTML. The caller builds elements.
 */

export type MessagePart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'link';
      readonly href: string;
      readonly label: string;
      readonly given: boolean;
    };

/** A markdown link (a label, then a target that may hold bracket pairs), or a bare URL. */
const LINK =
  /\[([^[\]\n]{1,2000})\]\(\s*([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)\s*\)|(?:https?:\/\/|www\.)[^\s<>"'[\]]+/gi;
/** Punctuation that ends the sentence, not the URL. */
const TRAIL = /[.,;:!?…"'»׳״\]}>]/;
/** A label longer than this is cut, with an ellipsis. */
export const MAX_LINK_LABEL = 40;

function trimUrl(raw: string): { url: string; tail: string } {
  let url = raw;
  let tail = '';
  for (;;) {
    const c = url.charAt(url.length - 1);
    const unbalanced = c === ')' && url.split('(').length < url.split(')').length;
    if (!c || !(TRAIL.test(c) || unbalanced)) break;
    tail = c + tail;
    url = url.slice(0, -1);
  }
  return { url, tail };
}

/** The URL a click opens, as sent (a bare www. gets https); null unless http(s). */
export function linkHref(raw: string): string | null {
  const full = /^www\./i.test(raw) ? `https://${raw}` : raw;
  try {
    const url = new URL(full);
    return url.protocol === 'https:' || url.protocol === 'http:' ? full : null;
  } catch {
    return null;
  }
}

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function shorten(s: string): string {
  return s.length > MAX_LINK_LABEL ? `${s.slice(0, MAX_LINK_LABEL - 1).trimEnd()}…` : s;
}

/** Host and path, decoded, without www., the query or a trailing slash, cut short. */
export function readableUrl(href: string): string {
  try {
    const url = new URL(href);
    const host = url.hostname.toLowerCase();
    const rest = host.slice(4);
    const shown = host.startsWith('www.') && rest.includes('.') ? rest : host;
    return shorten(shown + decoded(url.pathname).replace(/\/+$/, ''));
  } catch {
    return href;
  }
}

export function splitLinks(text: string): readonly MessagePart[] {
  const out: MessagePart[] = [];
  const re = new RegExp(LINK.source, LINK.flags);
  let cursor = 0;
  const pushText = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === 'text') out[out.length - 1] = { kind: 'text', text: last.text + t };
    else out.push({ kind: 'text', text: t });
  };
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    pushText(text.slice(cursor, m.index));
    let given = m[1] != null ? m[1].trim() : '';
    let raw = m[1] != null ? (m[2] ?? '') : m[0];
    let tail = '';
    if (m[1] == null) {
      const trimmed = trimUrl(raw);
      raw = trimmed.url;
      tail = trimmed.tail;
    }
    const href = raw ? linkHref(raw) : null;
    if (!href) {
      pushText(given || m[0]);
    } else {
      if (/^(?:https?:\/\/|www\.)/i.test(given)) given = '';
      out.push({ kind: 'link', href, label: given || readableUrl(href), given: given !== '' });
    }
    pushText(tail);
    cursor = m.index + m[0].length;
  }
  pushText(text.slice(cursor));
  return out;
}
