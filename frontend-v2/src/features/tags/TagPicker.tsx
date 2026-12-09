'use client';

import { Check, Plus, Tag as TagIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/design-system/primitives/overlay/Popover';

import styles from './Tags.module.css';
import { typedTagName, type Tag } from './tag';

/** A tag's colour dot: the server's colour, or the neutral one. */
export function TagDot({ color }: { readonly color: string | null }) {
  return (
    <span
      className={styles.dot}
      aria-hidden="true"
      style={color ? ({ '--tag-color': color } as React.CSSProperties) : undefined}
    />
  );
}

/** One tag as a chip: its dot and its name, greyed when archived. */
export function TagChip({ tag, testid }: { readonly tag: Tag; readonly testid?: string }) {
  return (
    <span
      className={styles.chip}
      data-archived={tag.archived ? '' : undefined}
      data-testid={testid}
    >
      <TagDot color={tag.color} />
      <bdi>{tag.name}</bdi>
    </span>
  );
}

/**
 * The web's tag picker, in a popover: the workspace's tags with a tick on the ones applied, and a field to make
 * a new one (an agent may, per Omer's model). The phone's sheet, as a popover; the data is the caller's.
 *
 * `applied` null is the select mode's picker: no ticks, a pick puts that tag on every chosen conversation.
 * An archived tag shows only where it is still on, greyed, and can be taken off but not put on.
 */
export function TagPicker({
  tags,
  applied,
  onPick,
  onCreate,
  problem,
  busy,
  trigger,
  title,
  testid,
  tone = 'light',
  look = 'button',
  label,
}: {
  readonly tags: readonly Tag[];
  readonly applied: ReadonlySet<string> | null;
  readonly onPick: (tag: Tag, on: boolean) => void;
  readonly onCreate: (name: string) => void;
  readonly problem?: string | null;
  readonly busy?: boolean;
  /** The button's content. */
  readonly trigger: ReactNode;
  readonly title: string;
  readonly testid: string;
  /** `dark` on the copilot wall. */
  readonly tone?: 'light' | 'dark';
  /**
   * `button` the tag icon and `trigger`; `icon` the tag icon alone (the selection bar); `add` a "+" chip at
   * the end of the tag filters (Omer, 2026-12-09, as WhatsApp's add list). The last two are named by `label`.
   */
  readonly look?: 'button' | 'icon' | 'add';
  readonly label?: string;
}) {
  const t = useTranslations('inbox.tags');
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const name = typedTagName(typed);
  const exists = tags.some((tag) => tag.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  const shown = tags.filter((tag) => !tag.archived || (applied?.has(tag.id) ?? false));

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setTyped('');
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={
            look === 'icon'
              ? styles.iconTrigger
              : look === 'add'
                ? styles.addChip
                : tone === 'dark'
                  ? styles.triggerDark
                  : styles.trigger
          }
          aria-label={look === 'button' ? undefined : label}
          title={look === 'button' ? undefined : label}
          disabled={look === 'icon' ? busy : undefined}
          data-testid={`${testid}-open`}
        >
          {look === 'add' ? (
            <Plus aria-hidden size={14} />
          ) : (
            <TagIcon aria-hidden size={look === 'icon' ? 16 : 14} />
          )}
          {look === 'button' ? trigger : null}
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label={title}>
        <div className={styles.picker} data-testid={`${testid}-picker`}>
          <p className={styles.pickerTitle}>{title}</p>
          {shown.length === 0 ? <p className={styles.note}>{t('none')}</p> : null}
          <ul className={styles.list}>
            {shown.map((tag) => {
              const on = applied?.has(tag.id) ?? false;
              return (
                <li key={tag.id}>
                  <button
                    type="button"
                    role={applied ? 'checkbox' : undefined}
                    aria-checked={applied ? on : undefined}
                    className={styles.row}
                    disabled={busy || (tag.archived && !on)}
                    data-archived={tag.archived ? '' : undefined}
                    data-testid={`${testid}-row-${tag.id}`}
                    onClick={() => {
                      onPick(tag, !on);
                      // The select mode's pick is the whole act: done.
                      if (!applied) setOpen(false);
                    }}
                  >
                    <TagDot color={tag.color} />
                    <bdi className={styles.rowName}>{tag.name}</bdi>
                    {applied ? (
                      <span className={styles.box} aria-hidden="true">
                        {on ? <Check size={13} strokeWidth={3} /> : null}
                      </span>
                    ) : null}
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
              if (!applied) setOpen(false);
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
              className={styles.create}
              disabled={name === '' || exists || busy}
              data-testid={`${testid}-create`}
            >
              {t('create')}
            </button>
          </form>
          {problem ? (
            <p className={styles.problem} role="alert" data-testid={`${testid}-problem`}>
              {problem}
            </p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
