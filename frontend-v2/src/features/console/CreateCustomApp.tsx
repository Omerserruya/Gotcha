'use client';

import { useTranslations } from 'next-intl';

import {
  isClientId,
  isClientSecret,
  isShopifyInstallLink,
  myshopifyOf,
} from '@/api/contracts/shopify-private-apps';
import { Button } from '@/design-system/primitives/button/Button';
import { Input } from '@/design-system/primitives/input/Input';

import styles from './Console.module.css';
import { NO_CUSTOM_APP, type CustomAppDraft } from './create-custom-app';

/**
 * The create form's optional private Shopify app (Supervisor 06.12; Backend
 * 06.12): the store's address, the app's client id, its secret and its install
 * link. Collapsed by default. Each field is checked as typed with the route's
 * own rule. The secret is a password field, sent once, never read back.
 */
export function CreateCustomApp({
  draft,
  onChange,
}: {
  readonly draft: CustomAppDraft;
  readonly onChange: (next: CustomAppDraft) => void;
}) {
  const t = useTranslations('console.create.customApp');
  const set = (patch: Partial<CustomAppDraft>) => onChange({ ...draft, ...patch });

  if (!draft.open) {
    return (
      <div className={styles.field}>
        <Button
          size="sm"
          variant="secondary"
          aria-expanded={false}
          onClick={() => set({ open: true })}
          data-testid="create-app-open"
        >
          {t('open')}
        </Button>
      </div>
    );
  }

  const wrong = (value: string, valid: (raw: string) => boolean) =>
    value.trim() !== '' && !valid(value);

  return (
    <fieldset className={styles.field} data-testid="create-app">
      <legend className={styles.fieldLabel}>{t('title')}</legend>
      <span className={styles.quiet}>{t('intro')}</span>
      <div className={styles.fieldRow}>
        <Input
          label={t('shop')}
          hint={t('shopHint')}
          placeholder="your-store.myshopify.com"
          dir="ltr"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={draft.shop}
          error={wrong(draft.shop, (raw) => myshopifyOf(raw) !== null) ? t('shopWrong') : undefined}
          onChange={(event) => set({ shop: event.target.value })}
          data-testid="create-app-shop"
        />
        <Input
          label={t('clientId')}
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          value={draft.clientId}
          error={wrong(draft.clientId, isClientId) ? t('clientIdWrong') : undefined}
          onChange={(event) => set({ clientId: event.target.value })}
          data-testid="create-app-client-id"
        />
        <Input
          label={t('clientSecret')}
          hint={t('clientSecretHint')}
          type="password"
          dir="ltr"
          autoComplete="new-password"
          spellCheck={false}
          value={draft.clientSecret}
          error={
            wrong(draft.clientSecret, isClientSecret)
              ? t('clientSecretWrong')
              : draft.secretCleared && draft.clientSecret === ''
                ? t('clientSecretAgain')
                : undefined
          }
          onChange={(event) => set({ clientSecret: event.target.value, secretCleared: false })}
          data-testid="create-app-client-secret"
        />
        <Input
          label={t('installLink')}
          hint={t('installLinkHint')}
          dir="ltr"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={draft.installLink}
          error={wrong(draft.installLink, isShopifyInstallLink) ? t('installLinkWrong') : undefined}
          onChange={(event) => set({ installLink: event.target.value })}
          data-testid="create-app-install-link"
        />
      </div>
      <span>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChange(NO_CUSTOM_APP)}
          data-testid="create-app-remove"
        >
          {t('remove')}
        </Button>
      </span>
    </fieldset>
  );
}
