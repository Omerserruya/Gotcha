'use client';

import { Check, Globe } from 'lucide-react';

import type { ChannelHandler } from '@/api/contracts/channels';
import { ChannelPlate } from '@/design-system/brand/channel-plate';

import styles from './TriggerChannelList.module.css';

export interface ChannelAccountRow {
  readonly id: string;
  readonly channel: string;
  readonly name: string;
  /** Who handles the account (Omer, 29.11); absent or `null`: not said. */
  readonly handler?: ChannelHandler | null;
}

/**
 * The trigger's channels as the business's own connected channels (Omer,
 * 29.11): in the trigger's side panel, one under the other - "any channel"
 * first, then a row per connected account with its mark, its own name, its
 * kind under it and a check that fills when chosen. None chosen is "any".
 */
export function TriggerChannelList({
  accounts,
  selected,
  onChange,
  words,
}: {
  readonly accounts: readonly ChannelAccountRow[];
  readonly selected: readonly string[];
  readonly onChange: (ids: readonly string[]) => void;
  readonly words: {
    readonly label: string;
    readonly any: string;
    readonly anyHint: string;
    readonly kind: (channel: string) => string;
    readonly note?: string | null;
  };
}) {
  const none = selected.length === 0;
  const tick = (
    <span className={styles.tick} aria-hidden="true">
      <Check size={13} strokeWidth={3} />
    </span>
  );
  return (
    <div
      className={styles.group}
      role="group"
      aria-label={words.label}
      data-testid="trigger-channels"
    >
      <span className={styles.label}>{words.label}</span>
      <ul className={styles.list} role="list">
        <li>
          <button
            type="button"
            className={styles.row}
            aria-pressed={none}
            onClick={() => onChange([])}
            data-testid="trigger-channel-any"
          >
            <span className={styles.anyMark} aria-hidden="true">
              <Globe size={18} />
            </span>
            <span className={styles.words}>
              <span className={styles.name}>{words.any}</span>
              <span className={styles.kind}>{words.anyHint}</span>
            </span>
            {tick}
          </button>
        </li>
        {accounts.map((a) => {
          const on = selected.includes(a.id);
          return (
            <li key={a.id}>
              <button
                type="button"
                className={styles.row}
                aria-pressed={on}
                onClick={() =>
                  onChange(on ? selected.filter((id) => id !== a.id) : [...selected, a.id])
                }
                data-testid={`trigger-channel-${a.id}`}
              >
                <ChannelPlate channel={a.channel} size="lg" decorative />
                <span className={styles.words}>
                  {/* The line keeps the panel's side; only the name inside is isolated. */}
                  <span className={styles.name}>
                    <bdi dir="auto">{a.name}</bdi>
                  </span>
                  <span className={styles.kind}>{words.kind(a.channel)}</span>
                </span>
                {tick}
              </button>
            </li>
          );
        })}
      </ul>
      {words.note ? <p className={styles.note}>{words.note}</p> : null}
    </div>
  );
}
