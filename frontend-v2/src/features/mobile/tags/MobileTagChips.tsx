import { Link } from '@/i18n/navigation';

import ui from '../mobile-ui.module.css';
import styles from './tags.module.css';
import type { MobileTag } from '@/features/tags/tag';
import { MobileAddTag } from './MobileAddTag';

/**
 * The inbox's tag filter, as WhatsApp Business draws its labels: one sideways row under the view chips, each tag
 * in its colour. One at a time; tapping the tag in force clears it. It narrows the view and channel already in
 * force (they stay in the address). At its end the "+" (2026-12-09): a tag, then the chats, then Save - drawn
 * even before the first tag exists, since it is how one is made. Tags not read (`null`): no row at all.
 */
export function MobileTagChips({
  tags,
  current,
  keep,
  label,
}: {
  /** `null`: not read - no row (a "+" there would promise what cannot be kept). */
  readonly tags: readonly MobileTag[] | null;
  /** The tag id in force, or null. */
  readonly current: string | null;
  /** The view, channel and search in force, carried into the new address. */
  readonly keep: Readonly<Record<string, string>>;
  readonly label: string;
}) {
  // An archived tag is not filtered by (the contract): it leaves the row.
  if (tags === null) return null;
  const live = tags.filter((tag) => !tag.archived);
  return (
    <nav className={ui.chips} aria-label={label} data-testid="mobile-tag-chips">
      {live.map((tag) => {
        const on = tag.id === current;
        const { tagIds: _drop, tagMode: _mode, ...rest } = keep;
        return (
          <Link
            key={tag.id}
            href={{
              pathname: '/m/inbox',
              query: on ? rest : { ...rest, tagIds: tag.id, tagMode: 'any' },
            }}
            className={ui.chip}
            aria-pressed={on}
            replace
            data-testid={`mobile-tag-${tag.id}`}
          >
            <span
              className={styles.dot}
              aria-hidden="true"
              style={tag.color ? ({ '--tag-color': tag.color } as React.CSSProperties) : undefined}
            />
            <bdi>{tag.name}</bdi>
            {tag.count === null ? null : <span className={ui.chipCount}>{tag.count}</span>}
          </Link>
        );
      })}
      <MobileAddTag tags={live} />
    </nav>
  );
}
