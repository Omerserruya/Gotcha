'use client';

import { Check } from 'lucide-react';

import { ChannelPlate } from '@/design-system/brand/channel-plate';

import styles from './ChannelTypeTiles.module.css';

/**
 * A trigger's channels by kind, as tiles (Omer, 08.12): the channel's own
 * plate and its name, two to a row in the side panel, a check that fills when
 * chosen. Replaced a list of plain checkboxes. Each tile is a checkbox to the
 * keyboard and to a screen reader (Space toggles it; a button already does).
 * None chosen is "any channel", said under the tiles.
 */
export function ChannelTypeTiles({
  channels,
  selected,
  onToggle,
  words,
}: {
  readonly channels: readonly string[];
  readonly selected: readonly string[];
  readonly onToggle: (channel: string, on: boolean) => void;
  readonly words: {
    readonly label: string;
    readonly name: (channel: string) => string;
    readonly any: string;
  };
}) {
  return (
    <div className={styles.group} role="group" aria-label={words.label}>
      <span className={styles.label}>{words.label}</span>
      <div className={styles.tiles}>
        {channels.map((ch) => {
          const on = selected.includes(ch);
          return (
            <button
              key={ch}
              type="button"
              role="checkbox"
              aria-checked={on}
              className={styles.tile}
              onClick={() => onToggle(ch, !on)}
              data-testid={`inspector-channel-${ch}`}
            >
              <span className={styles.top}>
                <ChannelPlate channel={ch} size="lg" decorative />
                <span className={styles.tick} aria-hidden="true">
                  <Check size={11} strokeWidth={3} />
                </span>
              </span>
              <span className={styles.name}>{words.name(ch)}</span>
            </button>
          );
        })}
      </div>
      {selected.length === 0 ? <span className={styles.any}>{words.any}</span> : null}
    </div>
  );
}
