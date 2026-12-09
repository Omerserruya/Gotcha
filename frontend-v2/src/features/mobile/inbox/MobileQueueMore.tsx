'use client';

import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { MenuItem } from '@/design-system/primitives/overlay/Menu';
import { setSelecting, useSelecting } from '@/features/inbox/queue-selection';

import styles from './mobile-inbox.module.css';

/**
 * Select mode from the phone bar (Omer, 2026-12-09, as WhatsApp's chat list): "בחירת שיחות" is the first item of
 * the bar's one set of dots (the account menu - two ⋮ side by side read as the same thing twice, rig 390 09.12),
 * and while selecting the bar shows a done check that ends it. What can be done to the chosen chats is the
 * selection bar's (`MobileSelectBar`).
 */
export function MobileSelectStart() {
  const t = useTranslations('inbox.queue.select');
  return (
    <MenuItem data-testid="mobile-select-start" onSelect={() => setSelecting(true)}>
      {t('start')}
    </MenuItem>
  );
}

/** The done check, only while selecting. */
export function MobileSelectDone() {
  const t = useTranslations('inbox.queue.select');
  const selecting = useSelecting();
  if (!selecting) return null;
  return (
    <button
      type="button"
      className={styles.barIcon}
      data-testid="mobile-select-done"
      aria-label={t('done')}
      title={t('done')}
      onClick={() => setSelecting(false)}
    >
      <Check aria-hidden size={22} strokeWidth={2} />
    </button>
  );
}
