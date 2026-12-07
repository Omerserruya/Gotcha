import { getTranslations } from 'next-intl/server';

import { currentUserSchema } from '@/api/contracts/identity';
import { serverApi } from '@/api/client/server-api';
import { authEndpoints } from '@/api/endpoints/registry';
import { loadAllTags } from '@/features/tags/load-tags';
import { TagsAdmin } from '@/features/tags/TagsAdmin';
import { pageMetadata } from '@/shell/page-metadata';
import { SettingsSection } from '@/shell/SettingsSection';

/**
 * Settings · tags (Backend feat/tags). Every tag of the workspace, archived ones too, with how many
 * conversations carry it. ★ ADMIN ONLY to change: rename, recolour from the server's palette, archive or
 * restore (PATCH answers 403 to anyone else). Anyone else sees the list and is told who can change it; agents
 * make tags from a conversation, not here.
 */
export default async function Page() {
  const t = await getTranslations('navigation');
  const [read, role] = await Promise.all([
    loadAllTags(),
    serverApi()
      .get({ endpoint: authEndpoints.me(), payload: currentUserSchema })
      .then((me) => me.user.role ?? null)
      .catch(() => null),
  ]);
  return (
    <SettingsSection title={t('settings.tags')} description={t('settingsDescription.tags')}>
      <TagsAdmin read={read} admin={role === 'ADMIN' || role === 'SYSTEM_ADMIN'} />
    </SettingsSection>
  );
}

export const generateMetadata = pageMetadata('settings.tags');
