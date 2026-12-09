'use client';

import { Check, EllipsisVertical } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';
import { setSelecting, useSelecting } from '@/features/inbox/queue-selection';

import styles from './mobile-inbox.module.css';

/**
 * The phone inbox bar's three dots (Omer, 2026-12-09, as the web's `QueueMore` and WhatsApp's chat list):
 * "בחירת שיחות" turns select mode on; while it is on, the dots are a done check that turns it off. What can be
 * done to the chosen chats is the selection bar's (`MobileSelectBar`).
 */
export function MobileQueueMore() {
  const t = useTranslations('inbox.queue.select');
  const selecting = useSelecting();

  if (selecting) {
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
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className={styles.barIcon}
          data-testid="mobile-queue-more"
          aria-label={t('more')}
          title={t('more')}
        >
          <EllipsisVertical aria-hidden size={22} strokeWidth={2} />
        </button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem data-testid="mobile-select-start" onSelect={() => setSelecting(true)}>
          {t('start')}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
