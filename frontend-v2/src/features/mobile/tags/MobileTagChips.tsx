import { Link } from '@/i18n/navigation';

import ui from '../mobile-ui.module.css';
import styles from './tags.module.css';
import type { MobileTag } from './tag';

/**
 * The inbox's tag filter, as WhatsApp Business draws its labels: one sideways row under the view chips, each tag
 * in its colour. One at a time; tapping the tag in force clears it. It narrows the view and channel already in
 * force (they stay in the address). No tags - the API not there yet, or none made - no row at all.
 */
export function MobileTagChips({
  tags,
  current,
  keep,
  label,
}: {
  readonly tags: readonly MobileTag[];
  /** The tag id in force, or null. */
  readonly current: string | null;
  /** The view, channel and search in force, carried into the new address. */
  readonly keep: Readonly<Record<string, string>>;
  readonly label: string;
}) {
  if (tags.length === 0) return null;
  return (
    <nav className={ui.chips} aria-label={label} data-testid="mobile-tag-chips">
      {tags.map((tag) => {
        const on = tag.id === current;
        const { tag: _drop, ...rest } = keep;
        return (
          <Link
            key={tag.id}
            href={{ pathname: '/m/inbox', query: on ? rest : { ...rest, tag: tag.id } }}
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
    </nav>
  );
}
