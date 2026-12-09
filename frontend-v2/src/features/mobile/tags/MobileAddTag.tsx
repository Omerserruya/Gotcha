'use client';

import { Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { startTagging } from '@/features/inbox/queue-selection';
import type { MobileTag } from '@/features/tags/tag';

import ui from '../mobile-ui.module.css';
import { MobileTagPick } from './MobileTagPick';

/**
 * The "+" at the end of the phone's tag chips (Omer, 2026-12-09, as on the web and WhatsApp's "add list"): a tag
 * picked or named, then the chats chosen in select mode, then Save on the selection bar. A new name is made only
 * on Save (`MobileSelectBar`), so walking away leaves no tag behind.
 */
export function MobileAddTag({ tags }: { readonly tags: readonly MobileTag[] }) {
  const t = useTranslations('inbox.tags');
  return (
    <MobileTagPick
      tags={tags}
      title={t('addChip')}
      testid="mobile-tag-add-sheet"
      onPick={(tag) => startTagging({ id: tag.id, name: tag.name, color: tag.color })}
      onCreate={(name) => startTagging({ id: null, name, color: null })}
      trigger={
        <button
          type="button"
          className={ui.chip}
          aria-label={t('addChip')}
          title={t('addChip')}
          data-testid="mobile-tag-add"
        >
          <Plus aria-hidden size={16} strokeWidth={2.4} />
        </button>
      }
    />
  );
}
