import { getFormatter, getTranslations } from 'next-intl/server';

import { humaniseCode } from '@/api/contracts/capabilities';
import {
  aloneRate,
  EMPLOYEE_TONES,
  handoverRules,
  responsibilityOf,
  roleKeyOf,
  type Employee,
  type ToolLevel,
} from '@/api/contracts/employees';
import { isConnected, type Integration } from '@/api/contracts/integrations';
import { UserText } from '@/design-system/primitives/text/UserText';
import { Link } from '@/i18n/navigation';

import { DeleteEmployee } from './DeleteEmployee';
import { automationsLink, WhoAnswers, type ReachItem } from './WhoAnswers';
import styles from './EmployeeDetail.module.css';
import { PauseEmployee } from './PauseEmployee';
import type { ToolLevelRow } from './page/EmployeeToolLevels';
import { SupportRefused } from '@/features/support/SupportRefused';

/** How many permission rows the card shows, as 02's does. */
const MAY_DO_ROWS = 6;

/** The card's stance colours, by level. */
const STANCE_OF: Readonly<Record<ToolLevel, string>> = {
  execute: 'on_its_own',
  ask: 'ask_first',
  never: 'never',
};

/**
 * Screen 07's detail - the selected employee, measured.
 *
 * The name (30/600) over what it is responsible for, Pause/Edit on the
 * right; a strip of four; then three columns of cards.
 *
 * ── LIVE ──
 *   the line under the name   `identity.responsibility`, else `goal`
 *   Answers on                where it is decided (the playbook, automations)
 *   How it answers            `tone` and `languages`
 *   What it may do            the tenant's capabilities - 10's own line says
 *                             they apply to every AI employee, and the card
 *                             says so: there are no per-employee overrides
 *   What it knows             its knowledge sources, readable or switched off
 *   Connected tools           the business's connected systems
 *   When it hands over        its handover rules that are on
 *
 * ── DRAWN, IN THEIR SHAPE ("-" or a sentence), AND WHY ──
 *   Handled TODAY             the count has no clock: the strip says "in all"
 *   Passed to a human         no handover cause is recorded
 *   Customer rating           nothing rates a conversation
 *   A reply from today        no reply is picked out per employee
 *   What it handles           nothing groups its conversations by topic
 *   Worth changing            nothing proposes a change
 */
export async function EmployeeDetail({
  employee,
  levels,
  integrations,
  reach = null,
}: {
  readonly employee: Employee;
  /** Where it answers, by the playbook; `null` when unread. */
  readonly reach?: readonly ReachItem[] | null;
  /** E5: this employee's level per action, named; `null` when the read failed. */
  readonly levels: readonly ToolLevelRow[] | null;
  /** `null`: the systems read failed. */
  readonly integrations: readonly Integration[] | null;
}) {
  const t = await getTranslations('employees');
  const format = await getFormatter();

  const roleKey = roleKeyOf(employee);
  const responsibility = responsibilityOf(employee);
  const rate = aloneRate(employee);
  const tone = employee.tone.trim();
  const rules = handoverRules(employee);
  // Only what it can use: an integration's action NOT given to it (Backend
  // 9339ca26) never reaches it, whatever its level says.
  const mayDo = (levels ?? []).filter((row) => row.granted !== false).slice(0, MAY_DO_ROWS);
  const connected = (integrations ?? []).filter(isConnected);

  return (
    <>
      <header className={styles.head}>
        <div className={styles.heading}>
          <h2 className={styles.name}>{employee.name}</h2>
          <p className={styles.line} data-testid="detail-line">
            {responsibility ? (
              <UserText>{responsibility}</UserText>
            ) : roleKey ? (
              t(`role.${roleKey}` as 'role.sales')
            ) : (
              <span className={styles.unset}>{t('role.unset')}</span>
            )}
          </p>
        </div>
        <div className={styles.actions}>
          <PauseEmployee
            id={employee.id}
            name={employee.name}
            openConversations={employee.openConversations}
            paused={employee.status === 'PAUSED'}
          />
          {/*
            Pause, Edit, Delete - nothing else (Omer, 2026-10-14, E1). Skills
            live inside Edit: the employee's page, its Skills tab.
          */}
          <Link
            href={`/studio/employees/${employee.id}`}
            className={styles.button}
            data-testid="edit"
          >
            {t('detail.edit')}
          </Link>
          <SupportRefused kind="delete">
            <DeleteEmployee employee={employee} />
          </SupportRefused>
        </div>
      </header>

      <dl className={styles.strip} data-testid="detail-strip" data-tour="employee-who">
        <div className={styles.cell}>
          {/* 02 says "today"; the count has no clock, so it says "in all". */}
          <dt>{t('detail.strip.handled')}</dt>
          <dd>{format.number(employee.handledConversations)}</dd>
        </div>
        <div className={styles.cell}>
          <dt>{t('detail.strip.alone')}</dt>
          <dd>{rate === null ? '-' : format.number(rate, { style: 'percent' })}</dd>
        </div>
        <div className={styles.cell}>
          <dt>{t('detail.strip.passed')}</dt>
          <dd>-</dd>
        </div>
        <div className={styles.cell}>
          <dt>{t('detail.strip.rating')}</dt>
          <dd>-</dd>
        </div>
      </dl>

      <div className={styles.grid}>
        <div className={styles.column}>
          <section className={styles.card} data-testid="card-answers-on">
            <h3 className={styles.cardHead}>{t('detail.answersOn.title')}</h3>
            <WhoAnswers
              className={styles.none}
              text={t.rich('whoAnswers', { automations: automationsLink })}
              reach={reach}
              where={t.rich('reach.where', { automations: automationsLink })}
              nowhere={t.rich('reach.nowhere', { automations: automationsLink })}
            />
          </section>

          <section className={styles.card} data-testid="card-how">
            <h3 className={styles.cardHead}>{t('detail.how.title')}</h3>
            <div className={styles.chips}>
              {tone ? (
                <span className={styles.chip}>
                  {(EMPLOYEE_TONES as readonly string[]).includes(tone)
                    ? t(`detail.tone.${tone}` as 'detail.tone.friendly')
                    : humaniseCode(tone)}
                </span>
              ) : null}
            </div>
            <div className={styles.sample}>
              <p className={styles.sampleEyebrow}>{t('detail.how.sample')}</p>
              <p className={styles.none}>{t('detail.how.sampleNone')}</p>
            </div>
          </section>
        </div>

        <div className={styles.column}>
          {/*
            No "What it handles" (Omer, 2026-10-13, E4): nothing groups an
            employee's conversations by topic, so the card only ever said so,
            and its purpose was unclear.
          */}
          <section className={styles.card} data-testid="card-may-do" data-tour="employee-may-do">
            <h3 className={styles.cardHead}>{t('detail.mayDo.title')}</h3>
            {levels === null ? (
              <p className={styles.none}>{t('detail.mayDo.unavailable')}</p>
            ) : mayDo.length === 0 ? (
              <p className={styles.none}>{t('detail.mayDo.none')}</p>
            ) : (
              <ul className={styles.rows}>
                {/*
                  E5 (dev, 2026-10-13: "Close conversation", "Create task" in
                  English on a Hebrew page): THIS employee's level per action,
                  each named as its profile names it (tool-label.ts).
                */}
                {mayDo.map((row) => (
                  <li
                    key={row.toolName}
                    className={styles.rowSplit}
                    data-testid={`may-${row.toolName}`}
                  >
                    <span className={styles.rowLabel}>
                      <bdi dir="auto">{row.label}</bdi>
                    </span>
                    <span className={styles.stance} data-stance={STANCE_OF[row.employeeLevel]}>
                      {t(`page.levels.level.${row.employeeLevel}`)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className={styles.cardFoot}>{t('detail.mayDo.everyone')}</p>
          </section>

          <section className={styles.card} data-testid="card-knows" data-tour="employee-knows">
            <h3 className={styles.cardHead}>{t('detail.knows.title')}</h3>
            {employee.knowledgeSources.length === 0 ? (
              <p className={styles.none}>{t('knowledge.none')}</p>
            ) : (
              <ul className={styles.rows}>
                {employee.knowledgeSources.map((source) => (
                  <li key={source.id} className={styles.rowSplit}>
                    <span className={styles.rowLabelQuiet}>
                      {source.name || humaniseCode(source.id)}
                    </span>
                    <span className={styles.knows} data-state={source.isActive ? 'on' : 'off'}>
                      {source.isActive ? t('detail.knows.on') : t('detail.knows.off')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className={styles.column}>
          <section className={styles.card} data-testid="card-tools">
            <h3 className={styles.cardHead}>
              {t('detail.tools.title')}
              <span className={styles.cardMeta}>{t('detail.tools.meta')}</span>
            </h3>
            {integrations === null ? (
              <p className={styles.none}>{t('detail.tools.unavailable')}</p>
            ) : connected.length === 0 ? (
              <p className={styles.none}>{t('detail.tools.none')}</p>
            ) : (
              <ul className={styles.rows}>
                {connected.map((integration) => (
                  <li key={integration.id} className={styles.rowText}>
                    {integration.name}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section
            className={styles.card}
            data-testid="card-handover"
            data-tour="employee-handover"
          >
            <h3 className={styles.cardHead}>{t('detail.handover.title')}</h3>
            {rules.length > 0 ? (
              <ul className={styles.rows}>
                {rules.map((rule) => (
                  <li key={rule} className={styles.rowQuiet}>
                    <UserText>{rule}</UserText>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.none}>{t('detail.handover.none')}</p>
            )}
          </section>

          <section className={styles.worth} data-testid="card-worth">
            <h3 className={styles.worthHead}>{t('detail.worth.title')}</h3>
            <p className={styles.worthBody}>{t('detail.worth.none')}</p>
          </section>
        </div>
      </div>
    </>
  );
}
