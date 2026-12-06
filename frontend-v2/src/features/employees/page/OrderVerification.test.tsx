import type { ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { employeeSchema } from '@/api/contracts/employees';
import employees from '@/i18n/messages/en/employees.json';
import heEmployees from '@/i18n/messages/he/employees.json';
import templates from '@/i18n/messages/en/templates.json';
import heTemplates from '@/i18n/messages/he/templates.json';

/* ★ Nothing here reaches a server: both actions are spies. A submit is a real Meta write. */
const actions = vi.hoisted(() => ({
  saveRequiredTemplate: vi.fn(),
  loadRequiredTemplates: vi.fn(),
}));
vi.mock('@/features/channels/required-templates-actions', () => actions);
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: unknown; children?: ReactNode }) => (
    <a href={typeof href === 'string' ? href : JSON.stringify(href)} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => router,
}));

import { OrderVerification } from './OrderVerification';

/** The agent GET's `orderVerificationAvailable` (Backend 929aa4ce3), through the contract. */
const available = (whatsapp: Record<string, unknown> | null) =>
  employeeSchema.parse({
    id: 'a',
    name: 'Maya',
    orderVerification: { enabled: true },
    orderVerificationAvailable: { whatsapp, email: true },
  }).orderVerificationAvailable;
const number = (template: string, over: Record<string, unknown> = {}) => ({
  channelAccountId: 'wa1',
  template,
  templateReason: null,
  ready: template === 'approved',
  ...over,
});

const onChange = vi.fn();
const show = (
  props: { enabled?: boolean; available?: ReturnType<typeof available> } = {},
  locale: 'en' | 'he' = 'en',
) =>
  render(
    <NextIntlClientProvider
      locale={locale}
      messages={
        locale === 'en'
          ? { employees, templates }
          : { employees: heEmployees, templates: heTemplates }
      }
    >
      <OrderVerification
        enabled={props.enabled ?? true}
        available={props.available === undefined ? available(number('missing')) : props.available}
        onChange={onChange}
      />
    </NextIntlClientProvider>,
  );

beforeEach(() => {
  onChange.mockReset();
  router.refresh.mockReset();
  actions.saveRequiredTemplate.mockReset();
  actions.loadRequiredTemplates.mockReset();
  actions.loadRequiredTemplates.mockResolvedValue({
    ok: true,
    data: {
      channelAccountId: 'wa1',
      connectionStatus: 'CONNECTED',
      canSubmit: true,
      languages: ['he'],
      defaultLanguage: 'he',
      items: [{ role: 'order_code', language: 'he' }],
    },
  });
  actions.saveRequiredTemplate.mockResolvedValue({ ok: true, submitted: true });
});

describe('★★ the switch', () => {
  it('says what it does either way, and a press asks the draft to change', async () => {
    show({ enabled: false });
    expect(screen.getByTestId('profile-order-verify-says')).toHaveTextContent(
      'Doesn’t share order details on these channels',
    );
    expect(screen.getByRole('switch', { name: 'Order verification' })).not.toBeChecked();
    await userEvent.click(screen.getByTestId('profile-order-verify-says'));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('off: nothing about how the code goes out', () => {
    show({ enabled: false });
    expect(screen.queryByTestId('profile-order-verify-how')).toBeNull();
  });

  it('on, but the service said nothing of what carries it: the switch alone, nothing guessed', () => {
    show({ available: null });
    expect(screen.getByTestId('profile-order-verify')).toBeChecked();
    expect(screen.queryByTestId('profile-order-verify-how')).toBeNull();
  });
});

describe('★★ how the code goes out, per template state', () => {
  it.each([
    ['missing', 'needs Meta’s approval', true, 'Send to Meta for approval'],
    ['draft', 'needs Meta’s approval', true, 'Send to Meta for approval'],
    ['SOMETHING_NEW', 'needs Meta’s approval', true, 'Send to Meta for approval'],
    ['pending', 'waiting for Meta’s approval', true, null],
    ['rejected', 'Meta rejected the template', true, 'Send to Meta again'],
    ['approved', 'the template is approved', false, null],
  ])(
    '%s: its line; email until approved; the fix in place',
    (template, line, emailUntil, button) => {
      show({ available: available(number(template)) });
      expect(screen.getByTestId('profile-order-verify-whatsapp')).toHaveTextContent(line);
      expect(screen.queryByTestId('profile-order-verify-email-until') !== null).toBe(emailUntil);
      const submit = screen.queryByTestId('profile-order-verify-submit');
      if (button) expect(submit).toHaveTextContent(button);
      else expect(submit).toBeNull();
      expect(screen.getByTestId('profile-order-verify-neither')).toBeInTheDocument();
    },
  );

  it('rejected: Meta’s reason in words, never the raw code', () => {
    show({ available: available(number('rejected', { templateReason: 'INCORRECT_CATEGORY' })) });
    expect(screen.getByTestId('profile-order-verify-reason')).toHaveTextContent(
      'Meta’s reason: The category doesn’t match the template’s content.',
    );
    expect(screen.getByTestId('profile-order-verify-reason')).not.toHaveTextContent(
      'INCORRECT_CATEGORY',
    );
  });

  it('rejected, Hebrew, a code no list knows: kept as written, isolated left to right', () => {
    show({ available: available(number('rejected', { templateReason: 'NEW_META_CODE' })) }, 'he');
    const raw = screen.getByTestId('profile-order-verify-reason').querySelector('bdi');
    expect(raw).toHaveAttribute('dir', 'ltr');
    expect(raw).toHaveTextContent('NEW_META_CODE');
  });

  it('no WhatsApp number: email only, and the way to connect one', () => {
    show({ available: available(null) });
    expect(screen.getByTestId('profile-order-verify-no-whatsapp')).toHaveTextContent(
      'codes go by email only',
    );
    expect(screen.getByRole('link', { name: 'Connect a number' })).toHaveAttribute(
      'href',
      '/settings/channels',
    );
    expect(screen.queryByTestId('profile-order-verify-submit')).toBeNull();
  });

  it('Hebrew: the lines are the Hebrew catalogue’s', () => {
    show({ available: available(number('pending')) }, 'he');
    expect(screen.getByTestId('profile-order-verify-whatsapp')).toHaveTextContent(
      'התבנית ממתינה לאישור של Meta',
    );
  });
});

describe('★★ the send to Meta: only from the confirm, with nothing to write', () => {
  it('the button only asks; Cancel sends nothing', async () => {
    show();
    await userEvent.click(screen.getByTestId('profile-order-verify-submit'));
    expect(screen.getByTestId('profile-order-verify-confirm')).toHaveTextContent(
      'can’t be taken back',
    );
    await userEvent.click(screen.getByTestId('profile-order-verify-confirm-no'));
    expect(actions.loadRequiredTemplates).not.toHaveBeenCalled();
    expect(actions.saveRequiredTemplate).not.toHaveBeenCalled();
  });

  it('★ confirmed: order_code on the number, in the language the route lists it, no body, then a re-read', async () => {
    show();
    await userEvent.click(screen.getByTestId('profile-order-verify-submit'));
    await userEvent.click(screen.getByTestId('profile-order-verify-confirm-yes'));
    await waitFor(() => expect(actions.saveRequiredTemplate).toHaveBeenCalledTimes(1));
    expect(actions.loadRequiredTemplates).toHaveBeenCalledWith('wa1');
    expect(actions.saveRequiredTemplate.mock.calls[0]![0]).toStrictEqual({
      channelAccountId: 'wa1',
      role: 'order_code',
      language: 'he',
      submit: true,
    });
    expect(await screen.findByRole('status')).toHaveTextContent('Sent to Meta for review.');
    expect(router.refresh).toHaveBeenCalled();
  });

  it.each([
    ['refused', 'Meta didn’t accept the template'],
    ['not_connected', 'The number isn’t connected yet'],
    ['forbidden', 'Only an Owner can send templates to Meta.'],
    ['failed', 'It wasn’t sent.'],
    ['bad_body', 'It wasn’t sent.'],
  ])('%s: said in words, as an alert', async (reason, words) => {
    actions.saveRequiredTemplate.mockResolvedValue({ ok: false, reason });
    show({ available: available(number('rejected')) });
    await userEvent.click(screen.getByTestId('profile-order-verify-submit'));
    await userEvent.click(screen.getByTestId('profile-order-verify-confirm-yes'));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });

  it('refused: the number’s templates are one link away', async () => {
    actions.saveRequiredTemplate.mockResolvedValue({ ok: false, reason: 'refused' });
    show();
    await userEvent.click(screen.getByTestId('profile-order-verify-submit'));
    await userEvent.click(screen.getByTestId('profile-order-verify-confirm-yes'));
    const link = await screen.findByRole('link', { name: 'the number’s templates' });
    expect(link.getAttribute('href')).toContain('"tab":"templates"');
  });

  it('the list could not be read: nothing is sent', async () => {
    actions.loadRequiredTemplates.mockResolvedValue({ ok: false, reason: 'forbidden' });
    show();
    await userEvent.click(screen.getByTestId('profile-order-verify-submit'));
    await userEvent.click(screen.getByTestId('profile-order-verify-confirm-yes'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Only an Owner');
    expect(actions.saveRequiredTemplate).not.toHaveBeenCalled();
  });
});
