'use client';

import { SquarePen } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { NewMessageSheet } from '@/features/inbox/NewMessage';
import { useSelecting } from '@/features/inbox/queue-selection';

import styles from './mobile-inbox.module.css';

/**
 * New message on the phone (night item 1a, Omer 2026-12-09: "check that it simply appears
 * everywhere"): the website's sheet - find a customer or type a number or address, then pick
 * which number, page or mailbox it goes from - and a send opens the conversation in /m.
 *
 * ⚠⚠ SEND IS A REAL MESSAGE TO A REAL PERSON. Only a press sends; tests mock the actions.
 */
export function MobileNewMessage() {
  const t = useTranslations('inbox.newMessage');
  const selecting = useSelecting();
  const [open, setOpen] = useState(false);
  // While choosing chats the bar is the selection's: its done check, nothing else.
  if (selecting) return null;
  return (
    <>
      <button
        type="button"
        className={styles.barIcon}
        data-testid="mobile-new-message"
        aria-label={t('open')}
        title={t('open')}
        onClick={() => setOpen(true)}
      >
        <SquarePen aria-hidden size={21} strokeWidth={2} />
      </button>
      {open ? <NewMessageSheet onClose={() => setOpen(false)} openPhone /> : null}
    </>
  );
}
