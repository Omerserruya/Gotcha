import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { templateSchema, type Template } from '@/api/contracts/templates';
import en from '@/i18n/messages/en/templates.json';
import he from '@/i18n/messages/he/templates.json';

/**
 * I5/I6 (Omer, 01.12): edit and delete a template, as an admin uses them.
 * ⚠ The actions are mocked: nothing is edited or deleted, at Meta or here.
 */
const actions = vi.hoisted(() => ({ updateTemplate: vi.fn(), deleteTemplate: vi.fn() }));
vi.mock('./template-write-actions', () => actions);
const push = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ push }),
}));

import { DeleteTemplate } from './DeleteTemplate';
import { TemplateEditForm } from './TemplateEditForm';

const META_WORDS = 'Content in this template is not allowed (#192)';

const template = (over: Record<string, unknown> = {}): Template =>
  templateSchema.parse({
    id: 't1',
    name: 'order_ready_he',
    language: 'he',
    channel: 'WHATSAPP',
    category: 'UTILITY',
    body: 'שלום {{1}}, ההזמנה מוכנה.',
    footer: 'GOTCHA',
    status: 'APPROVED',
    ...over,
  });

const wrap = (ui: ReactNode, locale: 'en' | 'he' = 'en') =>
  render(
    <NextIntlClientProvider locale={locale} messages={{ templates: locale === 'he' ? he : en }}>
      {ui}
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  actions.updateTemplate.mockReset().mockResolvedValue({ ok: true });
  actions.deleteTemplate.mockReset().mockResolvedValue({ ok: true });
  push.mockReset();
});

describe('★★ I5: edit', () => {
  it('★★ the name and language are shown, not offered; the text and footer are', () => {
    wrap(<TemplateEditForm template={template()} />);
    expect(screen.getByTestId('template-edit-name')).toHaveTextContent('order_ready_he');
    expect(screen.queryByTestId('template-name')).toBeNull();
    expect(screen.getByTestId('template-edit-body')).toHaveValue('שלום {{1}}, ההזמנה מוכנה.');
    expect(screen.getByTestId('template-edit-footer')).toHaveValue('GOTCHA');
  });

  it('★★ approved: no category (Meta keeps it), and it says WhatsApp reviews it again', () => {
    wrap(<TemplateEditForm template={template()} />);
    expect(screen.queryByTestId('template-edit-category')).toBeNull();
    expect(screen.getByText(en.edit.reviewNote)).toBeInTheDocument();
  });

  it('★ unchanged: Save waits for a change', () => {
    wrap(<TemplateEditForm template={template()} />);
    expect(screen.getByTestId('template-edit-save')).toBeDisabled();
  });

  it('★★ saved: the text and footer go, then the template is shown', async () => {
    wrap(<TemplateEditForm template={template()} />);
    fireEvent.change(screen.getByTestId('template-edit-body'), {
      target: { value: 'שלום {{1}}, ההזמנה מחכה לכם.' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-edit-save'));
    });
    expect(actions.updateTemplate).toHaveBeenCalledWith('t1', {
      body: 'שלום {{1}}, ההזמנה מחכה לכם.',
      footer: 'GOTCHA',
    });
    expect(push).toHaveBeenCalledWith({
      pathname: '/outreach/templates',
      query: { template: 't1' },
    });
  });

  it('★ a draft: the category can change, and is sent only when it did', async () => {
    wrap(<TemplateEditForm template={template({ status: 'DRAFT' })} />);
    fireEvent.change(screen.getByTestId('template-edit-category'), {
      target: { value: 'MARKETING' },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-edit-save'));
    });
    expect(actions.updateTemplate).toHaveBeenCalledWith('t1', {
      body: 'שלום {{1}}, ההזמנה מוכנה.',
      footer: 'GOTCHA',
      category: 'MARKETING',
    });
  });

  it('★★ Meta refuses: Meta’s words as they came, the edit kept, no navigation', async () => {
    actions.updateTemplate.mockResolvedValue({ ok: false, reason: 'meta', message: META_WORDS });
    wrap(<TemplateEditForm template={template()} />);
    fireEvent.change(screen.getByTestId('template-edit-footer'), { target: { value: 'G' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-edit-save'));
    });
    const said = screen.getByTestId('template-edit-problem');
    expect(said).toHaveTextContent(`${en.metaSaid} ${META_WORDS}`);
    expect(said.querySelector('bdi')).toHaveTextContent(META_WORDS);
    expect(screen.getByTestId('template-edit-footer')).toHaveValue('G');
    expect(push).not.toHaveBeenCalled();
  });

  it('★ our own failure: our own sentence', async () => {
    actions.updateTemplate.mockResolvedValue({ ok: false, reason: 'forbidden' });
    wrap(<TemplateEditForm template={template()} />, 'he');
    fireEvent.change(screen.getByTestId('template-edit-footer'), { target: { value: 'G' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-edit-save'));
    });
    expect(screen.getByTestId('template-edit-problem')).toHaveTextContent(he.edit.error.forbidden);
  });
});

describe('★★ I6: delete', () => {
  it('★★ asked first: nothing is deleted on the first press', () => {
    wrap(<DeleteTemplate id="t1" atMeta />);
    fireEvent.click(screen.getByTestId('template-delete'));
    expect(actions.deleteTemplate).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toHaveTextContent(en.remove.askAtMeta);
  });

  it('★ a draft is asked as a draft', () => {
    wrap(<DeleteTemplate id="t1" atMeta={false} />, 'he');
    fireEvent.click(screen.getByTestId('template-delete'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(he.remove.askDraft);
  });

  it('★ Keep: back to the button, nothing deleted', () => {
    wrap(<DeleteTemplate id="t1" atMeta />);
    fireEvent.click(screen.getByTestId('template-delete'));
    fireEvent.click(screen.getByTestId('template-delete-keep'));
    expect(screen.getByTestId('template-delete')).toBeInTheDocument();
    expect(actions.deleteTemplate).not.toHaveBeenCalled();
  });

  it('★★ confirmed: deleted, then the list', async () => {
    wrap(<DeleteTemplate id="t1" atMeta />);
    fireEvent.click(screen.getByTestId('template-delete'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-delete-yes'));
    });
    expect(actions.deleteTemplate).toHaveBeenCalledWith('t1');
    expect(push).toHaveBeenCalledWith('/outreach/templates');
  });

  it('★★ Meta refuses: ours stays, Meta’s words are said', async () => {
    actions.deleteTemplate.mockResolvedValue({ ok: false, reason: 'meta', message: META_WORDS });
    wrap(<DeleteTemplate id="t1" atMeta />);
    fireEvent.click(screen.getByTestId('template-delete'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('template-delete-yes'));
    });
    expect(screen.getByTestId('template-delete-problem')).toHaveTextContent(META_WORDS);
    expect(push).not.toHaveBeenCalled();
  });
});
