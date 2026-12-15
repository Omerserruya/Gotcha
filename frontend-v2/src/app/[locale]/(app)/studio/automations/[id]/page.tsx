import { getTranslations } from 'next-intl/server';

import { Builder } from '@/features/automations/Builder';
import styles from '@/features/automations/Builder.module.css';
import { JUDGE_ROLE_GATE } from '@/features/automations/judge-gate';
import { loadBuilder, loadCatalog } from '@/features/automations/load-automations';
import { passesRoleGate } from '@/permissions/backend-role';
import { loadPermissions } from '@/shell/load-permissions';
import { PageContainer } from '@/shell/PageContainer';
import { pageMetadata } from '@/shell/page-metadata';

/** 09d - Studio · Automations · Builder (design 6). */
export default async function Page({
  params,
}: {
  readonly params: Promise<{ readonly id: string }>;
}) {
  const t = await getTranslations('automations');
  const { id } = await params;
  const [read, catalog, { roleKey }] = await Promise.all([
    loadBuilder(id),
    loadCatalog({ automationId: id }),
    loadPermissions(),
  ]);

  return (
    <PageContainer layout="screen" flush>
      {read.automation ? (
        <Builder
          automation={read.automation}
          catalog={catalog}
          stats={read.stats}
          // A role we cannot name is offered the buttons; the route's 403 is then said.
          canJudge={passesRoleGate(JUDGE_ROLE_GATE, roleKey) !== false}
          webhook={read.webhook}
          choices={{
            employees: read.employees,
            teams: read.teams,
            members: read.members,
            activeMembers: read.activeMembers,
            activeTeams: read.activeTeams,
            skills: read.skills,
            templates: read.templates,
            numbers: read.numbers,
            accounts: read.accounts,
            hours: read.hours,
          }}
        />
      ) : (
        <p className={styles.unread} role="status" data-testid="builder-unread">
          {read.forbidden
            ? t('forbidden.title')
            : read.missing
              ? t('builder.notFound')
              : t('builder.unread')}
        </p>
      )}
    </PageContainer>
  );
}

export const generateMetadata = pageMetadata('studio.automations');
