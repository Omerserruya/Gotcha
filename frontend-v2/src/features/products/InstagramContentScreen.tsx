import { getTranslations } from 'next-intl/server';

import {
  IG_CONTENT_KINDS,
  type IgContentItem,
  type IgContentKind,
  type IgContentMatch,
} from '@/api/contracts/products';
import { UserText } from '@/design-system/primitives/text/UserText';
import { instagramLink, safeMediaUrl } from '@/features/inbox/media';
import { Link } from '@/i18n/navigation';

import type { IgContentRead } from './load-instagram-content';
import { MatchButtons } from './MatchButtons';
import { imageOf } from './ProductsScreen';
import styles from './Products.module.css';

const PATH = '/studio/products/instagram' as const;

export function igHref(kind: IgContentKind | null, cursor: string | null = null) {
  const query: Record<string, string> = {};
  if (kind) query.kind = kind;
  if (cursor) query.cursor = cursor;
  return { pathname: PATH, query };
}

function isKind(kind: string): kind is IgContentKind {
  return (IG_CONTENT_KINDS as readonly string[]).includes(kind);
}

/**
 * ★★ INSTAGRAM CONTENT AND THE PRODUCTS IN IT (Instagram plan F2.1, 14.12).
 * Only what customers wrote about is here, newest arrival first. Each card
 * is the story, post or reel and the products GOTCHA matched to it; an owner
 * or admin says which are right. Everyone else reads it (the API refuses
 * their decision, so they are not offered one).
 */
export async function InstagramContentScreen({
  read,
  kind,
  cursor,
  canDecide,
}: {
  readonly read: IgContentRead;
  readonly kind: IgContentKind | null;
  readonly cursor: string | null;
  readonly canDecide: boolean;
}) {
  const t = await getTranslations('knowledge.products.instagram');
  return (
    <div className={styles.screen}>
      <nav className={styles.igFilter} aria-label={t('filterLabel')} data-testid="ig-filter">
        {[null, ...IG_CONTENT_KINDS].map((option) => (
          <Link
            key={option ?? 'all'}
            href={igHref(option)}
            className={styles.igFilterItem}
            aria-current={option === kind ? 'page' : undefined}
            data-testid={`ig-filter-${option ?? 'all'}`}
          >
            {t(`filter.${option ?? 'all'}`)}
          </Link>
        ))}
      </nav>
      {!canDecide && read.ok && read.page.items.length > 0 ? (
        <p className={styles.igNote} data-testid="ig-read-only">
          {t('readOnly')}
        </p>
      ) : null}
      {!read.ok ? (
        <p data-testid="ig-unavailable">
          {t(read.reason === 'forbidden' ? 'forbidden' : 'unavailable')}
        </p>
      ) : read.page.items.length === 0 ? (
        <p className={styles.igNote} data-testid="ig-empty">
          {t(kind || cursor ? 'emptyKind' : 'empty')}
        </p>
      ) : (
        <>
          <ul className={styles.igGrid} data-testid="ig-grid">
            {read.page.items.map((item) => (
              <ContentCard key={item.id} item={item} canDecide={canDecide} t={t} />
            ))}
          </ul>
          {cursor || read.page.nextCursor ? (
            <nav className={styles.igPager} aria-label={t('pagerLabel')}>
              {cursor ? (
                <Link href={igHref(kind)} data-testid="ig-first">
                  {t('first')}
                </Link>
              ) : null}
              {read.page.nextCursor ? (
                <Link href={igHref(kind, read.page.nextCursor)} data-testid="ig-more">
                  {t('more')}
                </Link>
              ) : null}
            </nav>
          ) : null}
        </>
      )}
    </div>
  );
}

/** A translator for `knowledge.products.instagram`, handed down: the card and its rows are not async. */
type Words = (key: string) => string;

function ContentCard({
  item,
  canDecide,
  t,
}: {
  readonly item: IgContentItem;
  readonly canDecide: boolean;
  readonly t: Words;
}) {
  const picture = safeMediaUrl(item.thumbnailUrl);
  const link = instagramLink(item.permalink);
  return (
    <li className={styles.igCard} data-testid={`ig-content-${item.id}`}>
      <div className={styles.igMedia}>
        {picture ? (
          <img className={styles.igPicture} src={picture} alt="" loading="lazy" />
        ) : (
          <span className={styles.igNoPicture} data-testid={`ig-no-picture-${item.id}`}>
            {t('noPicture')}
          </span>
        )}
      </div>
      <div className={styles.igAbout}>
        {isKind(item.kind) ? <span className={styles.igKind}>{t(`kind.${item.kind}`)}</span> : null}
        {item.caption ? (
          <p className={styles.igCaption}>
            <UserText>{item.caption}</UserText>
          </p>
        ) : null}
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`ig-open-${item.id}`}
          >
            {t('open')}
          </a>
        ) : null}
      </div>
      {item.matches.length === 0 ? (
        <p className={styles.igNote}>{t('noMatches')}</p>
      ) : (
        <ul className={styles.igMatches} aria-label={t('matchesLabel')}>
          {item.matches.map((match) => (
            <MatchRow
              key={match.productId}
              contentId={item.id}
              match={match}
              canDecide={canDecide}
              t={t}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function MatchRow({
  contentId,
  match,
  canDecide,
  t,
}: {
  readonly contentId: string;
  readonly match: IgContentMatch;
  readonly canDecide: boolean;
  readonly t: Words;
}) {
  const image = imageOf(match.imageUrl);
  const id = `${contentId}-${match.productId}`;
  const confidence =
    match.confidence === 'high' || match.confidence === 'medium' ? match.confidence : null;
  return (
    <li className={styles.igMatch} data-testid={`ig-match-${id}`} data-status={match.status}>
      {image ? <img className={styles.igProductImage} src={image} alt="" loading="lazy" /> : null}
      <span className={styles.igProduct}>
        <span className={styles.igProductName}>
          {match.title ? <UserText>{match.title}</UserText> : t('untitledProduct')}
        </span>
        {confidence ? (
          <span className={styles.igConfidence}>{t(`confidence.${confidence}`)}</span>
        ) : null}
      </span>
      {match.status === 'proposed' ? (
        canDecide ? (
          <MatchButtons contentId={contentId} productId={match.productId} />
        ) : null
      ) : match.status === 'confirmed' || match.status === 'rejected' ? (
        <span className={styles.igDecided} data-testid={`ig-decided-${id}`}>
          {t(`decided.${match.status}`)}
        </span>
      ) : null}
    </li>
  );
}
