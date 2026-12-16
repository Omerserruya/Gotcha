'use client';

import { useTranslations } from 'next-intl';

import { useRouter } from '@/i18n/navigation';
import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react';

import {
  FACT_TEXT_MAX,
  TITLED_FACT_SOURCES,
  type FactCard,
  type FactCards as FactCardsRead,
  type FactVerdict,
} from '@/api/contracts/onboarding-v2';
import { Loader } from '@/design-system/primitives/loader/Loader';
import { typedDir } from '@/lib/typed-dir';

import { answerFactCard, readFactCards, type FactAnswerResult } from './fact-actions';
import styles from './Onboarding.module.css';

/** While the questions are being prepared: asked again after these waits, then the owner decides. */
export const PREPARING_WAITS_MS = [3000, 6000, 12000, 20000, 30000, 30000, 30000] as const;

type Refusal = Exclude<FactAnswerResult, { ok: true }>['reason'];

/** The first card without an answer; the summary (cards.length) when every card has one. */
export function firstOpen(cards: readonly FactCard[]): number {
  const index = cards.findIndex((card) => card.answer === null);
  return index === -1 ? cards.length : index;
}

/** What a correction starts from: the statement, then each detail on its own line. */
export function draftOf(card: FactCard): string {
  if (card.missing) return '';
  return [card.statement, ...card.details.map((row) => `${row.label}: ${row.value}`)]
    .filter(Boolean)
    .join('\n');
}

/**
 * Step 4's questions (onboarding A, Omer 06.12): up to 8 facts GOTCHA will say to customers, one at a
 * time, each Right, Wrong or Correct it.
 *
 * ★ Each answer is saved when given; a reload starts at the first card without one.
 * ★ The owner may skip any card (Omer's default): a skipped card keeps what was learned, and the go-live
 *   press is under the summary whether or not every card has an answer.
 * ★ A "missing" card (nothing found for a key topic) can only be told, or skipped.
 * ★ In preview nothing is saved: the cards only turn.
 */
export function FactCards({
  initial,
  preview = false,
  after,
}: {
  readonly initial: FactCardsRead;
  readonly preview?: boolean;
  /** The go-live card, under the summary. */
  readonly after?: ReactNode;
}) {
  const t = useTranslations('onboarding.facts');
  const [read, setRead] = useState(initial);
  const [cards, setCards] = useState<readonly FactCard[]>(initial.cards);
  const [at, setAt] = useState(() => firstOpen(initial.cards));
  // A preparing read that has waited through every backoff: the owner decides.
  const [gaveUp, setGaveUp] = useState(false);
  const [carriedOn, setCarriedOn] = useState(false);
  const preparing = read.status === 'preparing' && !carriedOn;
  usePreparing(preparing && !gaveUp, (next) => {
    if (next === 'exhausted') {
      setGaveUp(true);
      return;
    }
    setRead(next);
    if (next.status !== 'preparing') {
      setCards(next.cards);
      setAt(firstOpen(next.cards));
    }
  });

  const header = (
    <>
      <h1 className={styles.title}>{t('title')}</h1>
      <p className={styles.subtitle}>{t('subtitle')}</p>
    </>
  );

  if (preparing) {
    return (
      <div className={styles.review} data-testid="facts-preparing">
        {header}
        {gaveUp ? (
          <>
            <p className={styles.why} role="status" data-testid="facts-preparing-long">
              {t('preparingLong')}
            </p>
            <span className={styles.actions}>
              <button
                type="button"
                className={styles.primary}
                onClick={() => setGaveUp(false)}
                data-testid="facts-check-again"
              >
                {t('checkAgain')}
              </button>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => setCarriedOn(true)}
                data-testid="facts-carry-on"
              >
                {t('carryOn')}
              </button>
            </span>
          </>
        ) : (
          <span className={styles.qWaiting} role="status">
            <Loader size={20} label={t('preparing')} />
            <span className={styles.quiet}>{t('preparing')}</span>
          </span>
        )}
      </div>
    );
  }

  if (cards.length === 0) {
    return (
      <div className={styles.review} data-testid="facts-none">
        {header}
        <p className={styles.quiet}>{t('none')}</p>
        {after}
      </div>
    );
  }

  const card = at < cards.length ? cards[at] : undefined;
  return (
    <div className={styles.review} data-testid="facts">
      {header}
      {card ? (
        <Card
          key={card.id}
          card={card}
          index={at}
          total={cards.length}
          preview={preview}
          onAnswered={(next) => {
            setCards((all) => all.map((each) => (each.id === next.id ? next : each)));
            setAt(at + 1);
          }}
          onSkip={() => setAt(at + 1)}
          onBack={at > 0 ? () => setAt(at - 1) : null}
        />
      ) : (
        <>
          <Summary cards={cards} onBack={() => setAt(cards.length - 1)} />
          {after}
        </>
      )}
    </div>
  );
}

/** Asks again while the questions are prepared, with backoff; one request at a time, stopped on unmount. */
function usePreparing(active: boolean, onRead: (read: FactCardsRead | 'exhausted') => void): void {
  const latest = useRef(onRead);
  useEffect(() => {
    latest.current = onRead;
  });
  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (attempt: number) => {
      const wait = PREPARING_WAITS_MS[attempt];
      if (wait === undefined) {
        latest.current('exhausted');
        return;
      }
      timer = setTimeout(() => {
        void readFactCards()
          .catch(() => null)
          .then((result) => {
            if (!live) return;
            if (result?.ok && result.facts.status !== 'preparing') latest.current(result.facts);
            else ask(attempt + 1);
          });
      }, wait);
    };
    ask(0);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [active]);
}

function Card({
  card,
  index,
  total,
  preview,
  onAnswered,
  onSkip,
  onBack,
}: {
  readonly card: FactCard;
  readonly index: number;
  readonly total: number;
  readonly preview: boolean;
  readonly onAnswered: (card: FactCard) => void;
  readonly onSkip: () => void;
  readonly onBack: (() => void) | null;
}) {
  const t = useTranslations('onboarding.facts');
  // A missing card opens on its text box: telling it is the only answer it takes.
  // "fix" edits the words as read; "wrong" (Omer, 2026-12-07) asks what is right, from an empty box.
  const [fixing, setFixing] = useState<false | 'fix' | 'wrong'>(card.missing ? 'fix' : false);
  const [text, setText] = useState(() =>
    card.answer?.verdict === 'corrected' && card.answer.text ? card.answer.text : draftOf(card),
  );
  const [refused, setRefused] = useState<Refusal | null>(null);
  const [isPending, start] = useTransition();
  const fieldId = `fact-text-${card.id}`;
  /** The owner's correction, when this card has one: it replaces what was read. */
  const corrected =
    card.answer?.verdict === 'corrected' && card.answer.text?.trim() ? card.answer.text : null;

  const answer = (verdict: FactVerdict) =>
    start(async () => {
      setRefused(null);
      if (verdict === 'corrected' && !text.trim()) {
        setRefused('text_required');
        return;
      }
      if (preview) {
        onAnswered({
          ...card,
          answer: { verdict, text: verdict === 'corrected' ? text.trim() : null, at: null },
        });
        return;
      }
      const result = await answerFactCard(card.id, verdict, text).catch((): FactAnswerResult => ({
        ok: false,
        reason: 'failed',
      }));
      if (result.ok) onAnswered(result.answer.card);
      else setRefused(result.reason);
    });

  return (
    <section
      className={styles.qCard}
      aria-labelledby={`fact-head-${card.id}`}
      data-testid={`fact-${card.id}`}
      data-category={card.category}
    >
      <div className={styles.qTop}>
        <span className={styles.quiet} data-testid="fact-progress">
          {t('progress', { n: index + 1, total })}
        </span>
        <span
          className={styles.qBar}
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={total}
          aria-valuenow={index + 1}
          aria-label={t('progress', { n: index + 1, total })}
        >
          <span style={{ inlineSize: `${((index + 1) / total) * 100}%` }} />
        </span>
      </div>

      <h2 className={styles.qCategory} id={`fact-head-${card.id}`}>
        {t(`category.${card.category}`)}
      </h2>

      {card.missing ? (
        <p className={styles.qStatement} data-testid="fact-missing">
          {t(`missing.${card.category}`)}
        </p>
      ) : (
        <>
          {/* The whole line is the store's words: its own direction, whatever the screen's language. */}
          <p className={styles.qStatement} dir="auto" data-testid="fact-statement">
            {corrected ? corrected : card.statement}
          </p>
          {/*
            ★ Corrected, the card is the owner's words alone: the details and the source described
            the old text ("חלון החזרה (ימים) 14" under a new rule, smovee walk 2026-12-07).
          */}
          {card.details.length && !corrected ? (
            <dl className={styles.qDetails} data-testid="fact-details">
              {card.details.map((row) => (
                <div key={row.label}>
                  <dt dir="auto">{row.label}</dt>
                  <dd dir="auto">{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {card.source && !corrected ? (
            <p className={styles.quiet} data-testid="fact-source">
              {t(`source.${card.source.kind}`)}
              {card.source.title && TITLED_FACT_SOURCES.includes(card.source.kind) ? (
                <>
                  {': '}
                  <bdi>{card.source.title}</bdi>
                </>
              ) : null}
            </p>
          ) : null}
        </>
      )}

      {card.answer ? (
        <p className={styles.quiet} data-testid="fact-answered">
          {t(`answered.${card.answer.verdict}`)}
        </p>
      ) : null}

      {fixing ? (
        <form
          className={styles.qFix}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            answer('corrected');
          }}
        >
          <label className={styles.itemTitle} htmlFor={fieldId}>
            {card.missing
              ? t('missingLabel')
              : fixing === 'wrong'
                ? t('wrongLabel')
                : t('fixLabel')}
          </label>
          <textarea
            id={fieldId}
            className={styles.qText}
            rows={4}
            dir={typedDir(text)}
            maxLength={FACT_TEXT_MAX}
            value={text}
            onChange={(event) => setText(event.target.value)}
            data-testid="fact-text"
          />
          <span className={styles.qAnswers}>
            <button
              type="submit"
              className={styles.primary}
              disabled={isPending}
              data-testid="fact-save"
            >
              {isPending ? t('saving') : t('save')}
            </button>
            {fixing === 'wrong' ? (
              <button
                type="button"
                className={styles.secondary}
                disabled={isPending}
                onClick={() => answer('rejected')}
                data-testid="fact-remove"
              >
                {t('justRemove')}
              </button>
            ) : null}
            {card.missing ? null : (
              <button
                type="button"
                className={styles.secondary}
                onClick={() => {
                  setFixing(false);
                  setText(corrected ?? draftOf(card));
                  setRefused(null);
                }}
                data-testid="fact-cancel"
              >
                {t('cancel')}
              </button>
            )}
          </span>
        </form>
      ) : (
        <span className={styles.qAnswers}>
          <button
            type="button"
            className={styles.primary}
            disabled={isPending}
            onClick={() => answer('confirmed')}
            data-testid="fact-yes"
          >
            {t('yes')}
          </button>
          <button
            type="button"
            className={styles.secondary}
            disabled={isPending}
            onClick={() => {
              setRefused(null);
              setText('');
              setFixing('wrong');
            }}
            data-testid="fact-no"
          >
            {t('no')}
          </button>
          <button
            type="button"
            className={styles.secondary}
            disabled={isPending}
            onClick={() => setFixing('fix')}
            data-testid="fact-fix"
          >
            {t('fix')}
          </button>
        </span>
      )}

      {refused ? (
        <p className={styles.problem} role="alert" data-testid="fact-refused">
          {t(`refused.${refused}`)}
        </p>
      ) : null}

      <span className={styles.qMove}>
        {onBack ? (
          <button
            type="button"
            className={styles.qLink}
            onClick={onBack}
            disabled={isPending}
            data-testid="fact-back"
          >
            {t('back')}
          </button>
        ) : (
          <span />
        )}
        <button
          type="button"
          className={styles.qLink}
          onClick={onSkip}
          disabled={isPending}
          data-testid="fact-skip"
        >
          {t('skip')}
        </button>
      </span>
    </section>
  );
}

/** After the last card: what was answered, then the go-live press. */
function Summary({
  cards,
  onBack,
}: {
  readonly cards: readonly FactCard[];
  readonly onBack: () => void;
}) {
  const t = useTranslations('onboarding.facts.summary');
  const count = (verdict: FactVerdict) =>
    cards.filter((card) => card.answer?.verdict === verdict).length;
  const left = cards.filter((card) => card.answer === null).length;
  const rows = [
    ['confirmed', count('confirmed')],
    ['corrected', count('corrected')],
    ['rejected', count('rejected')],
    ['left', left],
  ] as const;
  return (
    <section className={styles.qCard} data-testid="facts-summary">
      <h2 className={styles.qCategory}>{t('title')}</h2>
      <ul className={styles.qSummary}>
        {rows
          .filter(([, n]) => n > 0)
          .map(([key, n]) => (
            <li key={key} data-testid={`facts-summary-${key}`}>
              {t(key, { count: n })}
            </li>
          ))}
      </ul>
      <span className={styles.qMove}>
        <button
          type="button"
          className={styles.qLink}
          onClick={onBack}
          data-testid="facts-summary-back"
        >
          {t('back')}
        </button>
      </span>
    </section>
  );
}

/** The questions could not be read (a real failure, not a server without them): try again, or go live. */
export function FactsUnread({ after }: { readonly after?: ReactNode }) {
  const t = useTranslations('onboarding.facts');
  const router = useRouter();
  return (
    <div className={styles.review} data-testid="facts-unread">
      <h1 className={styles.title}>{t('title')}</h1>
      <p className={styles.why} role="alert">
        {t('unread')}
      </p>
      <span className={styles.actions}>
        <button
          type="button"
          className={styles.secondary}
          onClick={() => router.refresh()}
          data-testid="facts-retry"
        >
          {t('retry')}
        </button>
      </span>
      {after}
    </div>
  );
}
