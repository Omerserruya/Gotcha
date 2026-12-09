import type { CannedReply } from '@/api/contracts/canned-replies';

/**
 * The "/" in the composer: where it starts, what was typed after it, and
 * what choosing a reply makes of the text. Pure, so the rules are tested
 * without a component.
 */

/** Past this many characters after "/" it is a sentence, not a search. */
export const SLASH_QUERY_MAX = 40;
/** As many as fit above the box on a phone. */
export const CANNED_MENU_MAX = 8;

export interface SlashQuery {
  /** Index of the "/" itself. */
  readonly start: number;
  /** What follows it, up to the caret. */
  readonly query: string;
}

/**
 * The "/" before the caret opens the menu when it begins the text or follows
 * a space or a new line, so "a/b", "1/2" and a pasted URL never do. What
 * follows it may hold spaces ("/thank you"), but not a new line, may not
 * begin with a space ("and / or"), and stops being a search past
 * SLASH_QUERY_MAX.
 */
export function slashQueryAt(text: string, caret: number): SlashQuery | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('/');
  if (start < 0) return null;
  const prev = start === 0 ? '' : before[start - 1]!;
  if (prev !== '' && !/\s/.test(prev)) return null;
  const query = before.slice(start + 1);
  if (query.includes('\n') || /^\s/.test(query) || query.length > SLASH_QUERY_MAX) return null;
  return { start, query };
}

const fold = (s: string) => s.toLocaleLowerCase().normalize('NFC');

/**
 * Titles that begin with the query first, then titles that contain it, then
 * replies whose text contains it; each group in the list's own order. An
 * empty query is every reply.
 */
export function filterCanned(
  items: readonly CannedReply[],
  query: string,
  max = CANNED_MENU_MAX,
): readonly CannedReply[] {
  const q = fold(query.trim());
  if (!q) return items.slice(0, max);
  const starts: CannedReply[] = [];
  const inTitle: CannedReply[] = [];
  const inBody: CannedReply[] = [];
  for (const item of items) {
    const title = fold(item.title);
    if (title.startsWith(q)) starts.push(item);
    else if (title.includes(q)) inTitle.push(item);
    else if (fold(item.body).includes(q)) inBody.push(item);
  }
  return [...starts, ...inTitle, ...inBody].slice(0, max);
}

/** The "/query" replaced by the reply; the caret lands right after it. */
export function insertCanned(
  text: string,
  slash: SlashQuery,
  body: string,
): { readonly text: string; readonly caret: number } {
  const end = slash.start + 1 + slash.query.length;
  return {
    text: text.slice(0, slash.start) + body + text.slice(end),
    caret: slash.start + body.length,
  };
}
