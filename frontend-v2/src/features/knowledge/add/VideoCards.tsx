'use client';

import { Film } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useState, useTransition } from 'react';

import { knowledgeEndpoints } from '@/api/endpoints/registry';
import { Input } from '@/design-system/primitives/input/Input';
import { appPath } from '@/lib/base-path';
import { typedDir } from '@/lib/typed-dir';

import styles from './AddKnowledge.module.css';
import {
  removeVideoCard,
  saveVideoCard,
  searchVideoProducts,
  type VideoCard,
  type VideoCardSave,
  type VideoProduct,
} from './sources';

/** The channels a card names when they get a link instead of the video, in this order. */
const CHANNELS = ['whatsapp', 'instagram', 'messenger'] as const;

/** "1:24": a video's length, never hours (a product video is minutes). */
export function durationText(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** "12 MB", whole megabytes (one decimal under 10). */
export function sizeText(bytes: number | null, locale: string): string | null {
  if (bytes === null || bytes < 0) return null;
  const mb = bytes / (1024 * 1024);
  const value = new Intl.NumberFormat(locale, { maximumFractionDigits: mb < 10 ? 1 : 0 }).format(
    mb,
  );
  return `${value} MB`;
}

/**
 * Video v2 (Omer 06.12, ai 6ab4785d4): every video in the folder as a card the business fills - what it shows, when
 * to send it, an optional link, and a product it confirms. GOTCHA sends a video only while its card is `ready`.
 *
 * ★ A suggested product is a question ("Is this X?"); only a person's yes puts it on the card, and only Save sends it.
 * ★ Too large (over Backend's limit) and missing (left the folder) are said, never edited: neither can be sent.
 *   A missing card can be removed (its entry, never a Drive file); it cannot be saved.
 * ★ A channel that gets a link instead of the video is named on the card, so nobody expects the video there.
 */
export function VideoCards({
  intId,
  cards: initial,
}: {
  readonly intId: string;
  readonly cards: readonly VideoCard[];
}) {
  const t = useTranslations('knowledge.addSheet.sources.videos');
  // Cards saved here, over the folder's read; a new read (refresh, another folder) starts clean.
  const [saved, setSaved] = useState<{
    readonly of: readonly VideoCard[];
    readonly cards: Readonly<Record<string, VideoCard>>;
  }>({ of: initial, cards: {} });
  if (saved.of !== initial) setSaved({ of: initial, cards: {} });
  const [removed, setRemoved] = useState<readonly string[]>([]);
  const cards = initial
    .filter((card) => !removed.includes(card.fileId))
    .map((card) => saved.cards[card.fileId] ?? card);
  const [open, setOpen] = useState<string | null>(null);

  const ready = cards.filter((card) => card.status === 'ready').length;
  const inFolder = cards.filter((card) => card.status !== 'missing').length;

  return (
    <>
      <p className={styles.sourceMeta} data-testid="video-cards-count">
        {t('cards.count', { ready, total: inFolder })}
      </p>
      <ul className={styles.videoCards} data-testid="video-cards">
        {cards.map((card) => (
          <Card
            key={card.fileId}
            intId={intId}
            card={card}
            isOpen={open === card.fileId}
            onToggle={() => setOpen((now) => (now === card.fileId ? null : card.fileId))}
            onRemoved={() => setRemoved((all) => [...all, card.fileId])}
            onSaved={(next) => {
              setSaved((now) => ({ ...now, cards: { ...now.cards, [next.fileId]: next } }));
              setOpen(null);
            }}
          />
        ))}
      </ul>
    </>
  );
}

function Card({
  intId,
  card,
  isOpen,
  onToggle,
  onSaved,
  onRemoved,
}: {
  readonly intId: string;
  readonly card: VideoCard;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onSaved: (card: VideoCard) => void;
  readonly onRemoved: () => void;
}) {
  const t = useTranslations('knowledge.addSheet.sources.videos.cards');
  const locale = useLocale();
  const [thumbFailed, setThumbFailed] = useState(false);
  const editable = card.status === 'ready' || card.status === 'needs_description';
  const meta = [durationText(card.durationMs), sizeText(card.size, locale)].filter(Boolean);
  const asLink = card.channels
    ? CHANNELS.filter((channel) => card.channels?.[channel] === 'link')
    : [];
  const thumb =
    card.hasThumbnail && !thumbFailed
      ? appPath(`/api/bff${knowledgeEndpoints.driveVideoThumbnail(intId, card.fileId).path}`)
      : null;

  return (
    <li
      className={styles.videoCard}
      data-status={card.status}
      data-testid={`video-card-${card.fileId}`}
    >
      <div className={styles.videoLine}>
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element -- bytes through the BFF, not a static asset
          <img
            className={styles.videoThumb}
            src={thumb}
            alt=""
            loading="lazy"
            onError={() => setThumbFailed(true)}
            data-testid={`video-thumb-${card.fileId}`}
          />
        ) : (
          <span className={styles.videoThumb} aria-hidden="true">
            <Film size={18} />
          </span>
        )}
        <span className={styles.videoText}>
          <bdi className={styles.videoName}>{card.name || t('unnamed')}</bdi>
          {meta.length ? (
            <span className={styles.sourceMeta} dir="ltr">
              {meta.join(' · ')}
            </span>
          ) : null}
          <span
            className={styles.videoStatus}
            data-status={card.status}
            data-testid={`video-status-${card.fileId}`}
          >
            {t(`status.${card.status}`)}
          </span>
        </span>
        {editable ? (
          <button
            type="button"
            className={styles.sourceBtn}
            aria-expanded={isOpen}
            onClick={onToggle}
            data-testid={`video-edit-${card.fileId}`}
          >
            {isOpen ? t('close') : card.status === 'ready' ? t('edit') : t('fill')}
          </button>
        ) : card.status === 'missing' ? (
          <RemoveMissing intId={intId} fileId={card.fileId} onRemoved={onRemoved} />
        ) : null}
      </div>

      {!isOpen && card.status === 'ready' ? (
        <p className={styles.sourceMeta} data-testid={`video-summary-${card.fileId}`}>
          {card.description ? (
            <bdi>{card.description}</bdi>
          ) : card.product ? (
            <>
              {t('forProduct')} <bdi>{card.product.title ?? card.product.productId}</bdi>
            </>
          ) : null}
        </p>
      ) : null}

      {editable && asLink.length ? (
        <p className={styles.sourceMeta} data-testid={`video-as-link-${card.fileId}`}>
          {t('asLink', { channels: asLink.map((channel) => t(`channel.${channel}`)).join(', ') })}
        </p>
      ) : null}

      {isOpen && editable ? <CardForm intId={intId} card={card} onSaved={onSaved} /> : null}
    </li>
  );
}

function CardForm({
  intId,
  card,
  onSaved,
}: {
  readonly intId: string;
  readonly card: VideoCard;
  readonly onSaved: (card: VideoCard) => void;
}) {
  const t = useTranslations('knowledge.addSheet.sources.videos.cards');
  const [description, setDescription] = useState(card.description);
  const [whenToSend, setWhenToSend] = useState(card.whenToSend);
  const [link, setLink] = useState(card.link ?? '');
  const [product, setProduct] = useState<VideoProduct | null>(
    card.product ? { productId: card.product.productId, title: card.product.title ?? '' } : null,
  );
  // Suggestions a person said no to, on this card, until it is saved.
  const [declined, setDeclined] = useState<readonly string[]>([]);
  const [refused, setRefused] = useState<Exclude<VideoCardSave, { ok: true }>['reason'] | null>(
    null,
  );
  const [isPending, start] = useTransition();
  const suggestions = product
    ? []
    : card.suggestedProducts.filter((each) => !declined.includes(each.productId)).slice(0, 3);
  const descriptionId = `video-description-${card.fileId}`;

  const save = () =>
    start(async () => {
      setRefused(null);
      const result = await saveVideoCard(intId, card.fileId, {
        description: description.trim(),
        whenToSend: whenToSend.trim(),
        link: link.trim() || null,
        productRef: product?.productId ?? null,
      }).catch((): VideoCardSave => ({ ok: false, reason: 'failed' }));
      if (result.ok) onSaved(result.card);
      else setRefused(result.reason);
    });

  return (
    <form
      className={styles.videoForm}
      // The server checks the link and its refusal is said in our words; the browser's own bubble would not be.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      data-testid={`video-form-${card.fileId}`}
    >
      <label className={styles.videoLabel} htmlFor={descriptionId}>
        {t('description')}
      </label>
      <textarea
        id={descriptionId}
        className={styles.input}
        rows={3}
        dir={typedDir(description)}
        maxLength={500}
        placeholder={t('descriptionHint')}
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        data-testid={`video-description-${card.fileId}`}
      />
      <Input
        label={t('whenToSend')}
        placeholder={t('whenToSendHint')}
        dir={typedDir(whenToSend)}
        maxLength={300}
        value={whenToSend}
        onChange={(event) => setWhenToSend(event.target.value)}
        data-testid={`video-when-${card.fileId}`}
      />
      <Input
        label={t('link')}
        hint={t('linkHint')}
        dir="ltr"
        type="url"
        inputMode="url"
        maxLength={500}
        value={link}
        onChange={(event) => setLink(event.target.value)}
        data-testid={`video-link-${card.fileId}`}
      />

      <span className={styles.videoLabel}>{t('product')}</span>
      {product ? (
        <span className={styles.videoProduct} data-testid={`video-product-${card.fileId}`}>
          <bdi>{product.title || product.productId}</bdi>
          <button
            type="button"
            className={styles.sourceBtn}
            onClick={() => setProduct(null)}
            data-testid={`video-product-remove-${card.fileId}`}
          >
            {t('productRemove')}
          </button>
        </span>
      ) : (
        <>
          {suggestions.map((suggestion) => (
            <span
              key={suggestion.productId}
              className={styles.videoProduct}
              data-testid={`video-suggestion-${card.fileId}-${suggestion.productId}`}
            >
              <span>
                {t('isThis')} <bdi>{suggestion.title}</bdi>?
              </span>
              <button
                type="button"
                className={styles.sourceBtn}
                onClick={() => setProduct(suggestion)}
                data-testid={`video-suggestion-yes-${suggestion.productId}`}
              >
                {t('yes')}
              </button>
              <button
                type="button"
                className={styles.sourceBtn}
                onClick={() => setDeclined((all) => [...all, suggestion.productId])}
                data-testid={`video-suggestion-no-${suggestion.productId}`}
              >
                {t('no')}
              </button>
            </span>
          ))}
          <ProductSearch intId={intId} fileId={card.fileId} onPick={setProduct} />
        </>
      )}

      {refused ? (
        <p className={styles.problem} role="alert" data-testid={`video-refused-${card.fileId}`}>
          {t(`refused.${refused}`)}
        </p>
      ) : null}
      <span className={styles.sourceActions}>
        <button
          type="submit"
          className={styles.sourceBtnPrimary}
          disabled={isPending}
          data-testid={`video-save-${card.fileId}`}
        >
          {isPending ? t('saving') : t('save')}
        </button>
      </span>
    </form>
  );
}

/** The store's products by title, asked from the second character, the last answer only. */
function ProductSearch({
  intId,
  fileId,
  onPick,
}: {
  readonly intId: string;
  readonly fileId: string;
  readonly onPick: (product: VideoProduct) => void;
}) {
  const t = useTranslations('knowledge.addSheet.sources.videos.cards');
  const [q, setQ] = useState('');
  // The last answer, with the words it answers: shown only while they are still the words in the field.
  const [answer, setAnswer] = useState<{
    readonly q: string;
    readonly rows: readonly VideoProduct[] | null;
  } | null>(null);
  const words = q.trim();
  const found: readonly VideoProduct[] | null | 'idle' = answer?.q === words ? answer.rows : 'idle';

  useEffect(() => {
    if (words.length < 2) return;
    let live = true;
    const timer = setTimeout(() => {
      void searchVideoProducts(intId, words).then((rows) => {
        if (live) setAnswer({ q: words, rows });
      });
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [intId, words]);

  return (
    <>
      <Input
        label={t('productSearch')}
        labelHidden
        placeholder={t('productSearch')}
        dir={typedDir(q)}
        value={q}
        onChange={(event) => setQ(event.target.value)}
        data-testid={`video-product-search-${fileId}`}
      />
      {found === null ? (
        <p className={styles.problem} data-testid={`video-products-unread-${fileId}`}>
          {t('productsUnread')}
        </p>
      ) : found !== 'idle' && found.length === 0 ? (
        <p className={styles.sourceMeta} data-testid={`video-products-none-${fileId}`}>
          {t('productsNone')}
        </p>
      ) : found !== 'idle' ? (
        <ul className={styles.sourceList} data-testid={`video-products-${fileId}`}>
          {found.map((each) => (
            <li key={each.productId}>
              <button
                type="button"
                className={styles.videoPick}
                onClick={() => onPick(each)}
                data-testid={`video-product-pick-${each.productId}`}
              >
                <bdi>{each.title}</bdi>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

/** A card whose file left the folder: removed with its entry (never a Drive file); a failure is said. */
function RemoveMissing({
  intId,
  fileId,
  onRemoved,
}: {
  readonly intId: string;
  readonly fileId: string;
  readonly onRemoved: () => void;
}) {
  const t = useTranslations('knowledge.addSheet.sources.videos.cards');
  const [failed, setFailed] = useState(false);
  const [isPending, start] = useTransition();
  return (
    <span className={styles.videoRemove}>
      <button
        type="button"
        className={styles.sourceBtn}
        disabled={isPending}
        onClick={() =>
          start(async () => {
            setFailed(false);
            const ok = await removeVideoCard(intId, fileId).catch(() => false);
            if (ok) onRemoved();
            else setFailed(true);
          })
        }
        data-testid={`video-remove-${fileId}`}
      >
        {t('remove')}
      </button>
      {failed ? (
        <span className={styles.problem} role="alert" data-testid={`video-remove-failed-${fileId}`}>
          {t('removeFailed')}
        </span>
      ) : null}
    </span>
  );
}
