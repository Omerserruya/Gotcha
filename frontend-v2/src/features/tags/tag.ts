import { z } from 'zod';

import type { InboxView } from '@/features/inbox/inbox-views';

/**
 * A conversation tag as the phone draws it (Omer's roadmap, 2026-12-06: labels like WhatsApp Business, per chat,
 * with a colour). ★ LOOSE ON PURPOSE: Backend's Tag model (a table with a colour, conversation and customer joins,
 * a socket event) has no written contract yet. Whatever arrives is read tolerantly - a tag without an id or a name
 * is dropped, a colour that is not `#rrggbb` is no colour - so the UI lights up when the API lands and draws
 * nothing before. Tighten to the contract when Backend sends it.
 */
export type MobileTag = {
  readonly id: string;
  readonly name: string;
  /** `#rrggbb`, or null: the neutral chip. */
  readonly color: string | null;
  /** How many conversations carry it, when the list says. */
  readonly count: number | null;
  /** Archived (Backend contract 12-06): stays on what carries it, greyed; never newly applied or filtered by. */
  readonly archived: boolean;
};

const looseTag = z.looseObject({
  id: z.union([z.string(), z.number()]).transform(String),
  name: z.string().trim().min(1),
  color: z.unknown().optional(),
  colour: z.unknown().optional(),
  count: z.unknown().optional(),
  conversationCount: z.unknown().optional(),
  archived: z.unknown().optional(),
});

export function tagColor(value: unknown): string | null {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

const countOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

/** Tags from whatever the server sent: `[...]` or `{ data: [...] }`; anything unreadable is skipped. */
export function tagsOf(raw: unknown): readonly MobileTag[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown }).data)
      ? (raw as { data: unknown[] }).data
      : [];
  const seen = new Set<string>();
  const out: MobileTag[] = [];
  for (const item of list) {
    const parsed = looseTag.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    out.push({
      id: parsed.data.id,
      name: parsed.data.name,
      color: tagColor(parsed.data.color ?? parsed.data.colour),
      count: countOf(parsed.data.count ?? parsed.data.conversationCount),
      archived: parsed.data.archived === true,
    });
  }
  return out;
}

/** A new tag's name as typed: trimmed, inner spaces collapsed; empty is no name. */
export function typedTagName(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/** The tag in the address (`tagIds`), first one only (the phone filters by one): an id, or null. */
export function tagParam(raw: string | undefined): string | null {
  const id = (raw ?? '').split(',')[0]?.trim() ?? '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

/** Each view's query, narrowed to a tag (Backend: `tagIds` + `tagMode`, ANDed with the view and channel). */
export function withTag(
  queryOf: (view: InboxView, meId: string | null) => Record<string, string> | null,
  tagId: string | null,
): (view: InboxView, meId: string | null) => Record<string, string> | null {
  if (tagId === null) return queryOf;
  return (view, meId) => {
    const query = queryOf(view, meId);
    return query === null ? null : { ...query, tagIds: tagId, tagMode: 'any' };
  };
}

/** The web's name for the same thing. */
export type Tag = MobileTag;

/** `meta.palette` of the tags read: the server's colours, `#rrggbb` only, in its order. */
export function paletteOf(raw: unknown): readonly string[] {
  const meta = raw && typeof raw === 'object' ? (raw as { meta?: unknown }).meta : undefined;
  const list =
    meta && typeof meta === 'object' ? (meta as { palette?: unknown }).palette : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c) => {
    const color = tagColor(c);
    return color ? [color] : [];
  });
}
