'use client';

import { Check, Tag as TagIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Sheet, SheetContent, SheetTrigger } from '@/design-system/primitives/overlay/Dialog';

import ui from '../mobile-ui.module.css';
import inbox from '../inbox/mobile-inbox.module.css';
import styles from './tags.module.css';
import { typedTagName, type MobileTag } from '@/features/tags/tag';

/**
 * A conversation's tags, from the phone: every tag of the workspace with a tick on the ones this chat carries,
 * and a field to make a new one (an agent may, per Omer's model). A tick is applied at once, as WhatsApp
 * Business does - the parent writes it and says when it failed. ★ THE DATA IS THE PARENT'S: this sheet calls
 * nothing, so it is wired to Backend's contract in one place when it lands.
 */
export function MobileTagSheet({
  tags,
  applied,
  onToggle,
  onCreate,
  problem,
  busy,
}: {
  readonly tags: readonly MobileTag[];
  /** Ids of the tags this conversation carries. */
  readonly applied: ReadonlySet<string>;
  readonly onToggle: (tag: MobileTag, on: boolean) => void;
  /** Makes a tag of this name and applies it. */
  readonly onCreate: (name: string) => void;
  /** Said under the list when the last write failed. */
  readonly problem?: string | null;
  readonly busy?: boolean;
}) {
  const t = useTranslations('mobile.tags');
  const [typed, setTyped] = useState('');
  const name = typedTagName(typed);
  const exists = tags.some((tag) => tag.name.toLocaleLowerCase() === name.toLocaleLowerCase());

  return (
    <Sheet onOpenChange={(open) => (open ? setTyped('') : undefined)}>
      <SheetTrigger asChild>
        <button type="button" className={ui.secondary} data-testid="mobile-tags-open">
          <TagIcon aria-hidden size={16} />
          {t('open')}
        </button>
      </SheetTrigger>
      <SheetContent title={t('title')}>
        {tags.length === 0 ? <p className={ui.lead}>{t('none')}</p> : null}
        <ul className={inbox.filterList}>
          {/* An archived tag shows only where it is still on, greyed, and can be taken off but not put on. */}
          {tags
            .filter((tag) => !tag.archived || applied.has(tag.id))
            .map((tag) => {
              const on = applied.has(tag.id);
              return (
                <li key={tag.id}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    className={
                      tag.archived ? `${inbox.filterRow} ${styles.archived}` : inbox.filterRow
                    }
                    disabled={busy || (tag.archived && !on)}
                    data-archived={tag.archived ? '' : undefined}
                    data-testid={`mobile-tags-row-${tag.id}`}
                    onClick={() => onToggle(tag, !on)}
                  >
                    <span
                      className={styles.dot}
                      aria-hidden="true"
                      style={
                        tag.color
                          ? ({ '--tag-color': tag.color } as React.CSSProperties)
                          : undefined
                      }
                    />
                    <bdi className={inbox.filterName}>{tag.name}</bdi>
                    <span className={inbox.filterBox} aria-hidden="true">
                      {on ? <Check size={15} strokeWidth={3} /> : null}
                    </span>
                  </button>
                </li>
              );
            })}
        </ul>
        <form
          className={styles.new}
          onSubmit={(event) => {
            event.preventDefault();
            if (name === '' || exists || busy) return;
            onCreate(name);
            setTyped('');
          }}
        >
          <input
            className={styles.newInput}
            value={typed}
            maxLength={40}
            placeholder={t('newPlaceholder')}
            aria-label={t('newPlaceholder')}
            data-testid="mobile-tags-new"
            onChange={(event) => setTyped(event.target.value)}
          />
          <button
            type="submit"
            className={ui.primary}
            disabled={name === '' || exists || busy}
            data-testid="mobile-tags-create"
          >
            {t('create')}
          </button>
        </form>
        {problem ? (
          <p className={styles.problem} role="alert" data-testid="mobile-tags-problem">
            {problem}
          </p>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
