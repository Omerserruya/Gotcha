import { useLocale, useTranslations } from 'next-intl';

import { SEARCH_MAX, type Product, type ProductIndex } from '@/api/contracts/products';
import { moneyText } from '@/i18n/money';
import { Link } from '@/i18n/navigation';

import type { ProductsRead } from './load-products';
import { SearchField } from './SearchField';
import { ProductsSync } from './ProductsSync';
import styles from './Products.module.css';

/** The store's own name; a slug we do not know is shown as it is. */
const STORE_NAMES: Readonly<Record<string, string>> = {
  shopify: 'Shopify',
  woocommerce: 'WooCommerce',
};
const storeName = (slug: string) => STORE_NAMES[slug] ?? slug;

/** A query string for this screen: the search kept, the page given. */
const href = (q: string, cursor: string | null) => {
  const query: Record<string, string> = {};
  if (q) query.q = q;
  if (cursor) query.cursor = cursor;
  return { pathname: '/studio/products' as const, query };
};

/**
 * Studio · Products (Omer 07.12): the copy of the store's products GOTCHA
 * keeps, as Backend reads it (2779a61dd). How many, when it was last
 * updated, a search by name, the list (name, price and stock from the copy,
 * no image: the copy has none), and "Update now".
 *
 * ★ The employee answers from this copy, and the copy follows the store as
 *   soon as something changes there (Omer 07.12): the screen says so.
 * ★ A failed read is said, never "no products"; no store connected is its
 *   own state, with the way to connect one.
 */
export function ProductsScreen({
  read,
  q,
  cursor,
  updated,
}: {
  readonly read: ProductsRead;
  /** The search as asked (trimmed); `''` none. */
  readonly q: string;
  /** The page asked for; `null` the first. */
  readonly cursor: string | null;
  /** When the copy was last updated, written on the server; `null` never. */
  readonly updated: string | null;
}) {
  const t = useTranslations('knowledge.products');

  if (!read.ok) {
    return (
      <p className={styles.problem} role="alert" data-testid="products-unread">
        {t(`unread.${read.reason}`)}
      </p>
    );
  }
  const { index } = read;

  if (index.store === null) {
    return (
      <div className={styles.empty} data-testid="products-no-store">
        <p className={styles.emptyText}>{t('empty.noStore')}</p>
        <Link
          href="/studio/capabilities"
          className={styles.secondary}
          data-testid="products-connect"
        >
          {t('empty.connect')}
        </Link>
      </div>
    );
  }

  return (
    <div className={styles.screen} data-testid="products">
      <Summary index={index} store={storeName(index.store.slug)} q={q} updated={updated} />
      <p className={styles.note} data-testid="products-live-note">
        {t('liveNote')}
      </p>
      <Search q={q} />
      {q ? (
        <p className={styles.results} role="status" data-testid="products-results">
          {t.rich('search.results', {
            count: index.total,
            term: () => <bdi dir="auto">{q}</bdi>,
          })}
        </p>
      ) : null}
      {index.items.length > 0 ? (
        <List items={index.items} />
      ) : q ? null : (
        <p className={styles.emptyText} data-testid="products-none">
          {t('empty.none')}
        </p>
      )}
      {index.nextCursor || cursor ? (
        <nav className={styles.pager} aria-label={t('pager.label')}>
          {cursor ? (
            <Link href={href(q, null)} className={styles.link} data-testid="products-first">
              {t('pager.first')}
            </Link>
          ) : null}
          {index.nextCursor ? (
            <Link
              href={href(q, index.nextCursor)}
              className={styles.secondary}
              data-testid="products-next"
            >
              {t('pager.next')}
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}

/** How many, from which store, when it was last updated, and the way to update it. */
function Summary({
  index,
  store,
  q,
  updated,
}: {
  readonly index: ProductIndex;
  readonly store: string;
  readonly q: string;
  readonly updated: string | null;
}) {
  const t = useTranslations('knowledge.products');
  return (
    <section className={styles.summary} aria-label={t('summaryLabel')}>
      <div className={styles.summaryText}>
        {/* While searching, `total` counts the matches: the copy's size is said only unsearched. */}
        <p className={styles.count} data-testid="products-count">
          {q ? t('storeOnly', { store }) : t('count', { count: index.total, store })}
        </p>
        <p className={styles.quiet} data-testid="products-updated">
          {updated ? t('updated', { when: updated }) : t('neverUpdated')}
        </p>
      </div>
      <ProductsSync
        state={index.sync.state}
        settledAt={index.sync.finishedAt ?? index.lastSyncedAt}
      />
    </section>
  );
}

/** By name: a plain GET form, so it works before the page's script and keeps the URL shareable. */
function Search({ q }: { readonly q: string }) {
  const t = useTranslations('knowledge.products.search');
  return (
    <form role="search" className={styles.search} data-testid="products-search">
      <label className={styles.srOnly} htmlFor="products-q">
        {t('label')}
      </label>
      {/* Keyed by the search: a new URL (Clear) starts the field from it. */}
      <SearchField key={q} q={q} max={SEARCH_MAX} placeholder={t('placeholder')} />
      <button type="submit" className={styles.secondary} data-testid="products-search-go">
        {t('submit')}
      </button>
      {q ? (
        <Link href={href('', null)} className={styles.link} data-testid="products-search-clear">
          {t('clear')}
        </Link>
      ) : null}
    </form>
  );
}

function List({ items }: { readonly items: readonly Product[] }) {
  const t = useTranslations('knowledge.products');
  return (
    <ul className={styles.list} aria-label={t('listLabel')} data-testid="products-list">
      {items.map((item) => (
        <li key={item.id} className={styles.row} data-testid={`product-${item.id}`}>
          <span className={styles.name}>
            <bdi dir="auto" className={styles.title}>
              {item.title || t('untitled')}
            </bdi>
            {item.categories.length ? (
              <span className={styles.categories}>
                <bdi dir="auto">{item.categories.join(' · ')}</bdi>
              </span>
            ) : null}
          </span>
          <Price item={item} />
          <Stock inStock={item.inStock} />
        </li>
      ))}
    </ul>
  );
}

/** The copy's price; with its currency's symbol only when the copy names one. */
function Price({ item }: { readonly item: Product }) {
  const t = useTranslations('knowledge.products');
  const locale = useLocale();
  if (item.price === null || item.price.trim() === '') {
    return (
      <span className={styles.priceNone} data-testid="product-price">
        {t('noPrice')}
      </span>
    );
  }
  const amount = Number(item.price);
  const text =
    item.currency && Number.isFinite(amount)
      ? moneyText(amount, item.currency, locale)
      : item.price;
  return (
    <span className={styles.price} data-testid="product-price">
      <bdi dir="ltr">{text}</bdi>
    </span>
  );
}

/** In stock, out, or unknown: never said to be in stock when the copy does not know. */
function Stock({ inStock }: { readonly inStock: boolean | null }) {
  const t = useTranslations('knowledge.products.stock');
  const state = inStock === null ? 'unknown' : inStock ? 'in' : 'out';
  return (
    <span className={styles.stock} data-state={state} data-testid="product-stock">
      {t(state)}
    </span>
  );
}
