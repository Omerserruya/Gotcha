import styles from './Tags.module.css';
import { TagChip } from './TagPicker';
import { tagsOf, type Tag } from './tag';

/** A row's tags in use: archived ones stay in the data but the row shows what is live. */
export function liveTagsOf(raw: unknown): readonly Tag[] {
  return tagsOf(raw).filter((tag) => !tag.archived);
}

/**
 * A list row's tags: the first live one in its colour, and how many more (the phone's rule). Synchronous and
 * handed its words, so the list (an async server component, rendered whole in its tests) stays one render.
 */
export function RowTags({
  tags,
  id,
  more,
}: {
  readonly tags: readonly Tag[];
  readonly id: string;
  /** "N more", already said; null when there is one. */
  readonly more: string | null;
}) {
  const [first] = tags;
  if (!first) return null;
  return (
    <>
      <TagChip tag={first} testid={`row-tag-${id}`} />
      {more ? (
        <span className={styles.more} data-testid={`row-tag-more-${id}`}>
          {more}
        </span>
      ) : null}
    </>
  );
}
