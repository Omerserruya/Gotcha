'use client';

import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';

import { Sheet, SheetContent, SheetTrigger } from '@/design-system/primitives/overlay/Dialog';

import ui from '../mobile-ui.module.css';
import inbox from '../inbox/mobile-inbox.module.css';
import styles from './tags.module.css';
import { typedTagName, type MobileTag } from '@/features/tags/tag';

/**
 * One tag, picked or named, from the phone (tags in /m, Omer 2026-12-09): the workspace's live tags, a tap picks
 * one and closes the sheet, and a field names a new one. It writes nothing - the caller decides what a pick
 * does: the "+" chip waits for the chats and Save, the selection bar tags the chosen chats at once.
 */
export function MobileTagPick({
  tags,
  title,
  trigger,
  onPick,
  onCreate,
  testid,
}: {
  readonly tags: readonly MobileTag[];
  readonly title: string;
  /** The button that opens it (a `SheetTrigger` child). */
  readonly trigger: ReactNode;
  readonly onPick: (tag: MobileTag) => void;
  /** A new name: made by the caller, when it chooses to. */
  readonly onCreate: (name: string) => void;
  readonly testid: string;
}) {
  const t = useTranslations('mobile.tags');
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const live = tags.filter((tag) => !tag.archived);
  const name = typedTagName(typed);
  const same = live.find((tag) => tag.name.toLocaleLowerCase() === name.toLocaleLowerCase());

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTyped('');
      }}
    >
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent title={title} data-testid={testid}>
        {live.length === 0 ? <p className={ui.lead}>{t('none')}</p> : null}
        <ul className={inbox.filterList}>
          {live.map((tag) => (
            <li key={tag.id}>
              <button
                type="button"
                className={inbox.filterRow}
                data-testid={`${testid}-${tag.id}`}
                onClick={() => {
                  setOpen(false);
                  onPick(tag);
                }}
              >
                <span
                  className={styles.dot}
                  aria-hidden="true"
                  style={
                    tag.color ? ({ '--tag-color': tag.color } as React.CSSProperties) : undefined
                  }
                />
                <bdi className={inbox.filterName}>{tag.name}</bdi>
              </button>
            </li>
          ))}
        </ul>
        <form
          className={styles.new}
          onSubmit={(event) => {
            event.preventDefault();
            if (name === '') return;
            setOpen(false);
            // A name that is already a tag is that tag, never a second one.
            if (same) onPick(same);
            else onCreate(name);
          }}
        >
          <input
            className={styles.newInput}
            value={typed}
            maxLength={40}
            placeholder={t('newPlaceholder')}
            aria-label={t('newPlaceholder')}
            data-testid={`${testid}-new`}
            onChange={(event) => setTyped(event.target.value)}
          />
          <button
            type="submit"
            className={ui.primary}
            disabled={name === ''}
            data-testid={`${testid}-create`}
          >
            {t('create')}
          </button>
        </form>
      </SheetContent>
    </Sheet>
  );
}
