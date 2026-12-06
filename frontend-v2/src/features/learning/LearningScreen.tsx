import { getFormatter, getTranslations } from 'next-intl/server';

import type { LearningDay, LearningDayEntry } from '@/api/contracts/learning';
import { Link } from '@/i18n/navigation';

import styles from './Learning.module.css';
import { LearningSwitch, UndoLearned } from './LearningControls';

/** `YYYY-MM-DD` as a date, the day itself (never shifted by a zone). */
const atNoon = (date: string) => new Date(`${date}T12:00:00Z`);

/**
 * ★★ Daily learning (Omer, 29.11; Backend's 2b): what GOTCHA learned each night
 * from the team's replies, a day at a time, with an undo for one item or the
 * whole day. Conflicts are shown for a person to look at: nothing in the
 * knowledge base was changed for them.
 *
 * Every read says when it failed: an unread day never reads as "nothing was
 * learned", and an unread setting never reads as "off".
 */
export async function LearningScreen({
  enabled,
  days,
  day,
  dayFailed,
  selected,
}: {
  readonly enabled: boolean | null;
  readonly days: readonly LearningDayEntry[] | null;
  readonly day: LearningDay | null;
  readonly dayFailed: boolean;
  readonly selected: string | null;
}) {
  const t = await getTranslations('knowledge.learning');
  const format = await getFormatter();
  const dateOf = (date: string) =>
    format.dateTime(atNoon(date), { dateStyle: 'medium', timeZone: 'UTC' });
  const current = day?.date ?? selected;

  return (
    <div className={styles.screen} data-testid="learning-screen">
      {enabled === null ? (
        <p className={styles.problem} role="alert" data-testid="learning-settings-failed">
          {t('settingsFailed')}
        </p>
      ) : (
        <LearningSwitch enabled={enabled} />
      )}
      {enabled === false ? (
        <p className={styles.quiet} data-testid="learning-off">
          {t('off')}
        </p>
      ) : null}

      <div className={styles.columns}>
        <nav className={styles.days} aria-label={t('days.title')} data-testid="learning-days">
          <h2 className={styles.sectionTitle}>{t('days.title')}</h2>
          {days === null ? (
            <p className={styles.problem} role="alert">
              {t('days.failed')}
            </p>
          ) : days.length === 0 ? (
            <p className={styles.quiet} data-testid="learning-no-days">
              {t('days.none')}
            </p>
          ) : (
            <ul className={styles.dayList}>
              {days.map((entry) => (
                <li key={entry.date}>
                  <Link
                    href={{ pathname: '/studio/learning', query: { date: entry.date } }}
                    className={styles.dayLink}
                    aria-current={entry.date === current ? 'page' : undefined}
                    data-testid={`learning-day-${entry.date}`}
                  >
                    <span>{dateOf(entry.date)}</span>
                    <span className={styles.quiet}>
                      {t('days.items', { count: entry.items })}
                      {entry.conflicts > 0
                        ? ` · ${t('days.conflicts', { count: entry.conflicts })}`
                        : ''}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </nav>

        <section
          className={styles.day}
          aria-labelledby="learning-day-title"
          data-testid="learning-day"
        >
          {current ? (
            <h2 className={styles.sectionTitle} id="learning-day-title">
              {dateOf(current)}
            </h2>
          ) : null}
          {dayFailed ? (
            <p className={styles.problem} role="alert" data-testid="learning-day-failed">
              {t('dayFailed')}
            </p>
          ) : day ? (
            <DayBody day={day} t={t} />
          ) : null}
        </section>
      </div>
    </div>
  );
}

/** The day's own parts, in the screen's words (one translator: a sync part of an async screen). */
function DayBody({
  day,
  t,
}: {
  readonly day: LearningDay;
  readonly t: Awaited<ReturnType<typeof getTranslations<'knowledge.learning'>>>;
}) {
  const done = day.runs.filter((r) => r.status === 'done');
  return (
    <>
      {day.runs.map((run) => (
        <p
          key={run.runId}
          className={run.status === 'failed' ? styles.problem : styles.quiet}
          data-testid={`learning-run-${run.runId}`}
          data-status={run.status}
        >
          {run.status === 'running'
            ? t('run.running')
            : run.status === 'failed'
              ? t('run.failed')
              : run.conversations !== null
                ? t('run.done', { count: run.conversations })
                : t('run.doneNoCount')}
        </p>
      ))}

      {day.items.length === 0 && day.conflicts.length === 0 ? (
        <p className={styles.quiet} data-testid="learning-day-empty">
          {t('empty')}
        </p>
      ) : null}

      {day.items.length > 0 ? (
        <ul className={styles.items} data-testid="learning-items">
          {day.items.map((item) => (
            <li
              key={item.id}
              className={styles.item}
              data-kind={item.kind}
              data-testid={`learning-item-${item.id}`}
            >
              <div className={styles.itemHead}>
                <span className={styles.tag}>{t(`kind.${item.kind}`)}</span>
                <bdi dir="auto" className={styles.itemTitle}>
                  {item.title}
                </bdi>
                <UndoLearned target={{ item: item.id }} />
              </div>
              {item.question ? (
                <p className={styles.quiet}>
                  {t('item.question')} <bdi dir="auto">{item.question}</bdi>
                </p>
              ) : null}
              <p className={styles.itemText} dir="auto">
                {item.text}
              </p>
              {item.employeeName ? (
                <p className={styles.quiet}>
                  {t('item.employee')} <bdi dir="auto">{item.employeeName}</bdi>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {/* A whole run, taken back: only one that finished and learned something. */}
      {done.map((run) => {
        const count = day.items.filter((i) => i.runId === run.runId).length;
        return count > 0 ? (
          <UndoLearned key={run.runId} target={{ run: run.runId }} count={count} />
        ) : null;
      })}

      {day.conflicts.length > 0 ? (
        <section className={styles.conflicts} data-testid="learning-conflicts">
          <h3 className={styles.sectionTitle}>{t('conflicts.title')}</h3>
          <p className={styles.quiet}>{t('conflicts.lead')}</p>
          <ul className={styles.items}>
            {day.conflicts.map((conflict, i) => (
              <li key={i} className={styles.item} data-testid={`learning-conflict-${i}`}>
                <bdi dir="auto" className={styles.itemTitle}>
                  {conflict.question}
                </bdi>
                <p className={styles.itemText}>
                  <span className={styles.quiet}>{t('conflicts.new')} </span>
                  <bdi dir="auto">{conflict.newAnswer}</bdi>
                </p>
                {conflict.existingTitle ? (
                  <p className={styles.quiet}>
                    {t('conflicts.existing')} <bdi dir="auto">{conflict.existingTitle}</bdi>{' '}
                    <Link href="/studio/knowledge" className={styles.link}>
                      {t('conflicts.open')}
                    </Link>
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {day.skipped.duplicates > 0 ? (
        <p className={styles.quiet} data-testid="learning-skipped">
          {t('skipped', { count: day.skipped.duplicates })}
        </p>
      ) : null}
    </>
  );
}
