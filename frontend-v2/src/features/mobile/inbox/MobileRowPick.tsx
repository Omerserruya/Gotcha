'use client';

import { Check } from 'lucide-react';
import type { MouseEvent, ReactNode } from 'react';

import { toggleSelected, useSelecting, useSelection } from '@/features/inbox/queue-selection';

import styles from './mobile-inbox.module.css';

/**
 * A phone row in select mode (Omer, 2026-12-09): a tap picks it and opens nothing, and a round box at its start
 * says so, as the web's rows do. Out of select mode it is the row exactly as it was.
 */
export function MobileRowPick({
  id,
  label,
  children,
}: {
  readonly id: string;
  /** The person's name, for the box's own name. */
  readonly label: string;
  readonly children: ReactNode;
}) {
  const selecting = useSelecting();
  const picked = useSelection().includes(id);
  if (!selecting) return <>{children}</>;
  const pick = (event: MouseEvent) => {
    // The row's link stays in the tree (its look, its name); in select mode it does not navigate.
    event.preventDefault();
    event.stopPropagation();
    toggleSelected(id);
  };
  return (
    <div
      className={styles.pickRow}
      data-picked={picked ? '' : undefined}
      onClickCapture={pick}
      data-testid={`mobile-pick-${id}`}
    >
      <span
        role="checkbox"
        aria-checked={picked}
        aria-label={label}
        tabIndex={0}
        className={styles.pickBox}
        onKeyDown={(event) => {
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault();
            toggleSelected(id);
          }
        }}
      >
        {picked ? <Check aria-hidden size={14} strokeWidth={3} /> : null}
      </span>
      <div className={styles.pickBody}>{children}</div>
    </div>
  );
}
