'use client';

import { useTranslations } from 'next-intl';

import { startTagging } from '@/features/inbox/queue-selection';

import { TagPicker } from './TagPicker';
import type { Tag } from './tag';

/**
 * The "+" at the end of the tag filters (Omer, 2026-12-09, as WhatsApp's "add list"): a tag picked or named,
 * then the chats chosen in the list's select mode, then Save on the selection bar. A new name is created only
 * on Save (`QueueMenu`), so walking away leaves no tag behind.
 */
export function AddTagChip({ tags }: { readonly tags: readonly Tag[] }) {
  const t = useTranslations('inbox.tags');
  return (
    <TagPicker
      tags={tags.filter((tag) => !tag.archived)}
      applied={null}
      onPick={(tag) => startTagging({ id: tag.id, name: tag.name, color: tag.color })}
      onCreate={(name) => startTagging({ id: null, name, color: null })}
      trigger={null}
      look="add"
      label={t('addChip')}
      title={t('addChip')}
      testid="queue-tag-add"
    />
  );
}
