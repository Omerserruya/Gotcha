'use client';

import { useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';

import type { Template } from '@/api/contracts/templates';
import drawer from '@/design-system/styles/drawer.module.css';
import { Link, useRouter } from '@/i18n/navigation';

import { MetaSaid } from './MetaSaid';
import styles from './Outreach.module.css';
import { removalLineFor } from './removal-line';
import { TEMPLATE_CATEGORIES } from './TemplateForm';
import { updateTemplate, type TemplateWriteResult } from './template-write-actions';

/**
 * I5 (Omer, 01.12): edit a template. Its name, language and number are what
 * Meta knows it by, so they are shown, not offered. The text and the footer
 * change; the category only while it has never been sent for review. A
 * template already at Meta is changed there too, and reviewed again; a
 * refusal leaves ours as it was and shows Meta's own words.
 */
export function TemplateEditForm({ template }: { readonly template: Template }) {
  const t = useTranslations('templates');
  const router = useRouter();
  const draft = template.status === 'DRAFT';
  const [category, setCategory] = useState(template.category);
  const [body, setBody] = useState(template.body);
  const [footer, setFooter] = useState(template.footer ?? '');
  const [said, setSaid] = useState<Exclude<TemplateWriteResult, { ok: true }> | null>(null);
  const [isPending, startTransition] = useTransition();
  const changed =
    body.trim() !== template.body.trim() ||
    footer.trim() !== (template.footer ?? '').trim() ||
    (draft && category !== template.category);
  const ready = body.trim() !== '' && changed;
  const removal = removalLineFor(category, template.language, body);

  function save() {
    setSaid(null);
    startTransition(async () => {
      const result = await updateTemplate(template.id, {
        body,
        footer,
        ...(draft && category !== template.category ? { category } : {}),
      });
      if (result.ok)
        router.push({ pathname: '/outreach/templates', query: { template: template.id } });
      else setSaid(result);
    });
  }

  return (
    <>
      <div className={drawer.drawerBody} data-testid="template-edit-form">
        <dl className={styles.editFixed}>
          <div>
            <dt>{t('create.name')}</dt>
            <dd dir="ltr" data-testid="template-edit-name">
              {template.name}
            </dd>
          </div>
          <div>
            <dt>{t('create.language')}</dt>
            <dd>
              {t.has(`create.lang.${template.language}`)
                ? t(`create.lang.${template.language}` as 'create.lang.he')
                : template.language}
            </dd>
          </div>
        </dl>

        {draft ? (
          <label className={drawer.field}>
            <span className={drawer.fieldLabel}>{t('create.category')}</span>
            <select
              className={drawer.box}
              value={category}
              data-testid="template-edit-category"
              onChange={(e) => setCategory(e.target.value)}
            >
              {TEMPLATE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`create.cat.${c}`)}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <label className={drawer.field}>
          <span className={drawer.fieldLabel}>{t('create.body')}</span>
          <textarea
            className={drawer.box}
            rows={6}
            value={body}
            maxLength={1024}
            dir="auto"
            data-testid="template-edit-body"
            onChange={(e) => setBody(e.target.value)}
          />
          <span className={drawer.hint}>{t('create.bodyHint')}</span>
        </label>

        {removal ? (
          <div className={drawer.field} data-testid="template-edit-removal">
            <span className={drawer.fieldLabel}>{t('create.removalLine.label')}</span>
            <p className={`${drawer.box} ${styles.fixedLine}`} dir="auto">
              {removal}
            </p>
            <span className={drawer.hint}>{t('create.removalLine.why')}</span>
          </div>
        ) : null}

        <label className={drawer.field}>
          <span className={drawer.fieldLabel}>{t('create.footer')}</span>
          <input
            className={drawer.box}
            value={footer}
            maxLength={60}
            dir="auto"
            data-testid="template-edit-footer"
            onChange={(e) => setFooter(e.target.value)}
          />
        </label>
      </div>

      <footer className={drawer.drawerFoot}>
        <button
          type="button"
          className={styles.formSave}
          disabled={!ready || isPending}
          data-testid="template-edit-save"
          onClick={save}
        >
          {isPending ? t('create.saving') : t('edit.save')}
        </button>
        <Link
          href={{ pathname: '/outreach/templates', query: { template: template.id } }}
          className={drawer.drawerCancel}
          scroll={false}
        >
          {t('create.cancel')}
        </Link>
        {said ? (
          said.reason === 'meta' ? (
            <MetaSaid message={said.message} testId="template-edit-problem" />
          ) : (
            <span className={styles.formProblem} role="alert" data-testid="template-edit-problem">
              {t(`edit.error.${said.reason}`)}
            </span>
          )
        ) : (
          <span className={drawer.drawerFootNote}>
            {draft ? t('edit.draftNote') : t('edit.reviewNote')}
          </span>
        )}
      </footer>
    </>
  );
}
