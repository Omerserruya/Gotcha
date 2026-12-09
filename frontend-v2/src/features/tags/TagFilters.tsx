import type { ComponentProps } from 'react';

import { Link } from '@/i18n/navigation';

import { AddTagChip } from './AddTagChip';
import styles from './Tags.module.css';
import { TagDot } from './TagPicker';
import type { Tag } from './tag';

type Href = ComponentProps<typeof Link>['href'];

/**
 * The inbox's tag chips (web), under the channel chips: one tag at a time, together with the view, the channel
 * and the rest of the address; the chip in force takes it off. Links, like every filter here, so the filter
 * survives a reload and the back button. Archived tags are never offered (they are not filtered by).
 */
export function TagFilters({
  tags,
  active,
  hrefFor,
  label,
}: {
  readonly tags: readonly Tag[];
  readonly active: string | null;
  /** The address with this tag in force, or none (`null`). */
  readonly hrefFor: (tagId: string | null) => Href;
  readonly label: string;
}) {
  const live = tags.filter((tag) => !tag.archived);
  // With no tags yet the row is only the "+", which is how the first one is made.
  return (
    <nav
      className={styles.filters}
      aria-label={label}
      data-testid="queue-tag-filters"
      data-tour="inbox-tags"
    >
      {live.map((tag) => {
        const on = tag.id === active;
        return (
          <Link
            key={tag.id}
            href={hrefFor(on ? null : tag.id)}
            prefetch={false}
            className={styles.filter}
            aria-current={on ? 'true' : undefined}
            data-testid={`queue-tag-${tag.id}`}
          >
            <TagDot color={tag.color} />
            <bdi>{tag.name}</bdi>
          </Link>
        );
      })}
      <AddTagChip tags={live} />
    </nav>
  );
}
