import { getTranslations } from 'next-intl/server';

import { ACTIVITY_LABELS, type ActivityLabel } from '@/api/contracts/ai-activity';

/**
 * A tool in the reader's words, as the inbox panel says it: the server's
 * `labelKey` (Backend's one shared map - on the timeline, the audit log and
 * approvals). With no key (an older service, a row that is not a tool),
 * "working", or a key this screen has no words for: the generic "A step".
 *
 * ★★ NEVER THE TOOL'S OWN NAME (dev walk 2, 14.12). It was made legible -
 * "List product variations" - and it was English on a Hebrew page, every
 * time a tool fell outside Backend's rules. The rule's gap is Backend's to
 * close (ai-activity-labels.ts); the screen says the generic word meanwhile.
 */
export async function toolWords(): Promise<(tool: string, labelKey: string | null) => string> {
  const steps = await getTranslations('inbox.wall.activity');
  return (_tool, labelKey) =>
    labelKey && labelKey !== 'working' && (ACTIVITY_LABELS as readonly string[]).includes(labelKey)
      ? steps(`label.${labelKey as ActivityLabel}`)
      : steps('label.working');
}
