'use client';

import { Check, EllipsisVertical } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/design-system/primitives/overlay/Menu';

import newMessage from './NewMessage.module.css';
import { setSelecting, useSelecting } from './queue-selection';

/**
 * The queue header's three dots, beside the pen (Omer, 2026-12-09, as WhatsApp's chat list): "בחירת שיחות"
 * turns select mode on, and while it is on the dots are a done check that turns it off. The actions on the
 * picked chats are the selection bar's (`QueueMenu`).
 */
export function QueueMore() {
  const t = useTranslations('inbox.queue.select');
  const selecting = useSelecting();

  if (selecting) {
    return (
      <button
        type="button"
        className={newMessage.trigger}
        data-testid="queue-select-done"
        aria-label={t('done')}
        title={t('done')}
        onClick={() => setSelecting(false)}
      >
        <Check size={16} aria-hidden />
      </button>
    );
  }

  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className={newMessage.trigger}
          data-testid="queue-more"
          aria-label={t('more')}
          title={t('more')}
        >
          <EllipsisVertical size={16} aria-hidden />
        </button>
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem data-testid="queue-select-start" onSelect={() => setSelecting(true)}>
          {t('start')}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
