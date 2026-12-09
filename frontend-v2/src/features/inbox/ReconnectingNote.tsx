'use client';

import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

import type { ConnectionState } from '@/realtime/transport';

import styles from './ReconnectingNote.module.css';

/** A blip shorter than this is not news: the note waits it out. */
export const RECONNECTING_NOTE_MS = 2000;

/**
 * "Reconnecting…" while the inbox's live connection is down (prod, 08.12):
 * the inbox looked live and was deaf. Only while reconnecting after having
 * been connected (not the first connect, not a stopped support session), and
 * only after a moment, so a blip draws nothing. Fixed in a corner, so it sits
 * over the desktop's panels and the phone's list alike without moving them.
 */
export function ReconnectingNote({ state }: { readonly state: ConnectionState }) {
  const t = useTranslations('inbox.live');
  const [shown, setShown] = useState(false);
  const reconnecting = state === 'reconnecting';

  useEffect(() => {
    if (!reconnecting) return;
    const timer = window.setTimeout(() => setShown(true), RECONNECTING_NOTE_MS);
    return () => {
      window.clearTimeout(timer);
      setShown(false);
    };
  }, [reconnecting]);

  /*
   * ★★ STOPPED (prod, 09.12): the tickets were refused even after the page renewed the session, and
   *   nothing more will be tried. Said at once, with the one thing that helps: a full reload, which
   *   renews the session or goes to sign in.
   */
  if (state === 'stopped') {
    return (
      <p className={styles.note} role="status" data-testid="inbox-live-stopped">
        {t('stopped')}{' '}
        <button type="button" className={styles.reload} onClick={() => window.location.reload()}>
          {t('reload')}
        </button>
      </p>
    );
  }
  if (!reconnecting || !shown) return null;
  return (
    <p className={styles.note} role="status" data-testid="inbox-reconnecting">
      {t('reconnecting')}
    </p>
  );
}
