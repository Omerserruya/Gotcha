import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { webchatSettingsSchema, type WebchatConfig } from '@/api/contracts/webchat';
import { bodyOfWidget, type HandoffNumber } from '@/api/contracts/website-widget';
import channelsMessages from '@/i18n/messages/en/channels.json';
import heChannelsMessages from '@/i18n/messages/he/channels.json';

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({ useRouter: () => router }));
/* ★ Nothing here may reach Meta: every template action is a mock. */
const templates = vi.hoisted(() => ({
  loadRequiredTemplates: vi.fn(),
  saveRequiredTemplate: vi.fn(),
  syncRequiredTemplates: vi.fn(),
}));
vi.mock('@/features/channels/required-templates-actions', () => templates);

import {
  MAX_TEMPLATE_BODY,
  META_BILLING_URL,
  PENDING_REREAD_MS,
  WhatsappContinuation,
} from './WhatsappContinuation';

/** A stage B body's WhatsApp block (the stage A body has none). */
const whatsappOf = (ux: object) => ('whatsapp' in ux ? ux.whatsapp : undefined);

type Whatsapp = WebchatConfig['ux']['whatsapp'];
type Handoff = NonNullable<HandoffNumber['phoneHandoff']>;

const base: Whatsapp = {
  enabled: true,
  channelAccountId: 'wa1',
  phone: null,
  phoneHandoff: false,
  mode: null,
  nudgeAfterTurns: null,
};

const number = (
  handoff: Partial<Handoff> | null,
  over: Partial<HandoffNumber> = {},
): HandoffNumber => ({
  channelId: 'wa1',
  name: 'Aviv',
  phone: '+972541234567',
  available: true,
  ...(handoff === null
    ? {}
    : {
        phoneHandoff: {
          template: 'missing',
          templateReason: null,
          paymentBlocked: false,
          ready: false,
          ...handoff,
        },
      }),
  ...over,
});

const ITEM = {
  role: 'website_handoff',
  name: 'website_chat_handoff',
  language: 'he',
  category: 'UTILITY',
  state: 'missing',
  templateId: null,
  reason: null,
  body: 'שלום {{1}}, ממשיכים כאן את השיחה מהאתר.',
  buttons: ['להמשך השיחה'],
};
const listed = (items: unknown[] = [ITEM]) => ({
  ok: true,
  data: {
    channelAccountId: 'wa1',
    connectionStatus: 'CONNECTED',
    canSubmit: true,
    languages: ['he'],
    defaultLanguage: 'he',
    items,
  },
});

const changes: Partial<Whatsapp>[] = [];
function Harness({ initial, numbers }: { initial: Whatsapp; numbers: HandoffNumber[] }) {
  const [whatsapp, setWhatsapp] = useState(initial);
  return (
    <WhatsappContinuation
      whatsapp={whatsapp}
      numbers={numbers}
      onChange={(patch) => {
        changes.push(patch);
        setWhatsapp((w) => ({ ...w, ...patch }));
      }}
    />
  );
}

function show(
  whatsapp: Partial<Whatsapp> = {},
  numbers: HandoffNumber[] = [number({})],
  locale: 'en' | 'he' = 'en',
) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ channels: locale === 'he' ? heChannelsMessages : channelsMessages }}
    >
      <Harness initial={{ ...base, ...whatsapp }} numbers={numbers} />
    </NextIntlClientProvider>,
  );
}

const en = channelsMessages.webchat.continuation;
const he = heChannelsMessages.webchat.continuation;
const flush = () => act(async () => {});

beforeEach(() => {
  changes.length = 0;
  router.refresh.mockReset();
  templates.loadRequiredTemplates.mockReset();
  templates.saveRequiredTemplate.mockReset();
  templates.syncRequiredTemplates.mockReset();
  templates.syncRequiredTemplates.mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('★★ how the customer continues: the owner chooses', () => {
  it("★★ three choices in Omer's words, the button chosen when nothing was", () => {
    show({}, [number({})], 'he');
    expect(screen.getByText(he.mode.label)).toBeTruthy();
    expect(screen.getByTestId('webchat-cont-mode-button').textContent).toBe(
      he.mode.button.name + he.mode.button.hint,
    );
    expect(screen.getByTestId('webchat-cont-mode-phone').textContent).toBe(
      'תיבה להשארת מספר' +
        'העסק שולח ללקוח הודעה מהמספר שלו. צריך תבנית מאושרת ואמצעי תשלום ב‑Meta.',
    );
    expect(screen.getByTestId('webchat-cont-mode-both').textContent).toBe(
      'שניהם' + 'הלקוח בוחר אם להשאיר מספר או לפתוח את וואטסאפ.',
    );
    expect(screen.getByTestId('webchat-cont-mode-button').getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('★ never chosen, but the old switch was on: the box is what is chosen', () => {
    show({ phoneHandoff: true });
    expect(screen.getByTestId('webchat-cont-mode-phone').getAttribute('aria-checked')).toBe('true');
  });

  it('★★ a press writes the mode, and only the mode', () => {
    show();
    fireEvent.click(screen.getByTestId('webchat-cont-mode-both'));
    expect(changes).toEqual([{ mode: 'both' }]);
    expect(screen.getByTestId('webchat-cont-mode-both').getAttribute('aria-checked')).toBe('true');
  });

  it('★★ the box can be chosen before Meta approved it - choosing it is what lists the template', () => {
    show({}, [number({ template: 'missing' })]);
    const phone = screen.getByTestId('webchat-cont-mode-phone') as HTMLButtonElement;
    expect(phone.disabled).toBe(false);
    fireEvent.click(phone);
    expect(changes).toEqual([{ mode: 'phone' }]);
  });

  it('★★ a number that is not connected: the box and both are disabled, with the reason', () => {
    show({}, [number({}, { available: false, reason: 'not_connected' })]);
    for (const m of ['phone', 'both']) {
      expect((screen.getByTestId(`webchat-cont-mode-${m}`) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect(screen.getByTestId(`webchat-cont-why-${m}`).textContent).toBe(en.why.connect);
    }
    expect((screen.getByTestId('webchat-cont-mode-button') as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('⚠ a typed number, or a service before W2: no choice at all - the button is all there is', () => {
    show({}, [number(null)]);
    expect(screen.queryByTestId('webchat-cont-mode-phone')).toBeNull();
    show({ channelAccountId: null, phone: '+972541234567' }, []);
    expect(screen.queryAllByTestId('webchat-cont-mode-phone')).toHaveLength(0);
    // The nudge is the widget's own: there either way.
    expect(screen.getAllByTestId('webchat-cont-nudge')).toHaveLength(2);
  });
});

describe('★★ the template, in plain words, for the box or both', () => {
  it('★ the button: no template block', () => {
    show({ mode: 'button' });
    expect(screen.queryByTestId('webchat-cont-template')).toBeNull();
  });

  it.each([
    ['missing', en.template.missing, en.template.create, false],
    ['draft', en.template.draft, en.template.continue, true],
    ['rejected', en.template.rejectedNoReason, en.template.fix, true],
  ] as const)('★★ %s: said, and the way forward', (template, words, action, until) => {
    show({ mode: 'phone' }, [number({ template })]);
    expect(screen.getByTestId('webchat-cont-status').textContent).toBe(words);
    expect(screen.getByTestId('webchat-cont-open').textContent).toBe(action);
    expect(screen.queryByTestId('webchat-cont-until') !== null).toBe(until);
  });

  it("★★ rejected with Meta's reason: the reason in the sentence", () => {
    show({ mode: 'both' }, [number({ template: 'rejected', templateReason: 'INVALID_FORMAT' })]);
    expect(screen.getByTestId('webchat-cont-status').textContent).toBe(
      'Meta rejected the template: INVALID_FORMAT. You can fix it and send it again.',
    );
  });

  it('★★ waiting: said, "until then" the button, and Check now', () => {
    show({ mode: 'phone' }, [number({ template: 'pending' })]);
    expect(screen.getByTestId('webchat-cont-status').textContent).toBe(en.template.pending);
    expect(screen.getByTestId('webchat-cont-until').textContent).toBe(en.untilThen);
    expect(screen.getByTestId('webchat-cont-check').textContent).toBe(en.template.checkNow);
    expect(screen.queryByTestId('webchat-cont-open')).toBeNull();
  });

  it('★ approved: said, nothing to press', () => {
    show({ mode: 'phone' }, [number({ template: 'approved', ready: true })]);
    expect(screen.getByTestId('webchat-cont-status').textContent).toBe(en.template.approved);
    expect(screen.queryByTestId('webchat-cont-open')).toBeNull();
    expect(screen.queryByTestId('webchat-cont-check')).toBeNull();
    expect(screen.queryByTestId('webchat-cont-until')).toBeNull();
  });

  it("★★ payment blocked at Meta: said, with the way to Meta's billing in a new tab", () => {
    show({ mode: 'phone' }, [number({ template: 'approved', paymentBlocked: true })]);
    expect(screen.getByTestId('webchat-cont-payment').textContent).toContain(en.payment.text);
    const link = screen.getByTestId('webchat-cont-payment-link') as HTMLAnchorElement;
    expect(link.textContent).toBe(en.payment.link);
    expect(link.getAttribute('href')).toBe(META_BILLING_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('★ in Hebrew: the waiting line as Omer approved it', () => {
    show({ mode: 'phone' }, [number({ template: 'pending' })], 'he');
    expect(screen.getByTestId('webchat-cont-status').textContent).toBe(
      'התבנית נשלחה ומחכה לאישור Meta. זה לוקח בדרך כלל עד יום, והמצב כאן יתעדכן לבד.',
    );
  });
});

describe("★★ writing it and sending it to Meta - only from the owner's press", () => {
  const openEditor = async () => {
    fireEvent.click(screen.getByTestId('webchat-cont-open'));
    await flush();
  };

  it("★★ the editor opens on the server's own text and button, editable", async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    show({ mode: 'phone' });
    await openEditor();
    expect(templates.loadRequiredTemplates).toHaveBeenCalledWith('wa1');
    expect((screen.getByTestId('webchat-cont-body') as HTMLTextAreaElement).value).toBe(ITEM.body);
    expect((screen.getByTestId('webchat-cont-button') as HTMLInputElement).value).toBe(
      'להמשך השיחה',
    );
    expect(templates.saveRequiredTemplate).not.toHaveBeenCalled();
  });

  it('★★ "Send to Meta": the edited text, submit true, then read again - the state turns waiting there', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    templates.saveRequiredTemplate.mockResolvedValue({ ok: true, submitted: true });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.change(screen.getByTestId('webchat-cont-body'), {
      target: { value: '  שלום, ממשיכים כאן.  ' },
    });
    fireEvent.change(screen.getByTestId('webchat-cont-button'), { target: { value: 'להמשך' } });
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(templates.saveRequiredTemplate).toHaveBeenCalledWith({
      channelAccountId: 'wa1',
      role: 'website_handoff',
      language: 'he',
      body: 'שלום, ממשיכים כאן.',
      button: 'להמשך',
      submit: true,
    });
    expect(router.refresh).toHaveBeenCalled();
    expect(screen.queryByTestId('webchat-cont-editor')).toBeNull();
  });

  it('★★ a press right after the choice: the template is listed once the save lands, so it asks again', async () => {
    vi.useFakeTimers();
    templates.loadRequiredTemplates.mockResolvedValueOnce(listed([])).mockResolvedValue(listed());
    show({ mode: 'phone' });
    fireEvent.click(screen.getByTestId('webchat-cont-open'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(templates.loadRequiredTemplates).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('webchat-cont-editor')).toBeTruthy();
  });

  it('⚠ never listed: said, never an empty editor', async () => {
    vi.useFakeTimers();
    templates.loadRequiredTemplates.mockResolvedValue(listed([]));
    show({ mode: 'phone' });
    fireEvent.click(screen.getByTestId('webchat-cont-open'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.queryByTestId('webchat-cont-editor')).toBeNull();
    expect(screen.getByTestId('webchat-cont-problem').textContent).toBe(en.error.failed);
  });

  it.each([[''], ['   '], ['x'.repeat(MAX_TEMPLATE_BODY + 1)]])(
    '⚠ an empty or too long text is said with the limit, and never sent',
    async (body) => {
      templates.loadRequiredTemplates.mockResolvedValue(listed());
      show({ mode: 'phone' });
      await openEditor();
      fireEvent.change(screen.getByTestId('webchat-cont-body'), { target: { value: body } });
      fireEvent.click(screen.getByTestId('webchat-cont-submit'));
      await flush();
      expect(templates.saveRequiredTemplate).not.toHaveBeenCalled();
      expect(screen.getByTestId('webchat-cont-problem').textContent).toBe(
        `The text must be up to ${MAX_TEMPLATE_BODY} characters, and not empty.`,
      );
    },
  );

  it('★ exactly the limit is sent', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    templates.saveRequiredTemplate.mockResolvedValue({ ok: true, submitted: true });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.change(screen.getByTestId('webchat-cont-body'), {
      target: { value: 'x'.repeat(MAX_TEMPLATE_BODY) },
    });
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(templates.saveRequiredTemplate).toHaveBeenCalledTimes(1);
  });

  it("★★ Meta refused it: Meta's reason, read from the row, in the sentence", async () => {
    templates.loadRequiredTemplates
      .mockResolvedValueOnce(listed())
      .mockResolvedValue(listed([{ ...ITEM, state: 'rejected', reason: 'TAG_CONTENT_MISMATCH' }]));
    templates.saveRequiredTemplate.mockResolvedValue({ ok: true, submitted: false });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(templates.loadRequiredTemplates).toHaveBeenLastCalledWith('wa1', 'he');
    expect(screen.getByTestId('webchat-cont-problem').textContent).toBe(
      "Meta didn't accept the template: TAG_CONTENT_MISMATCH".replace("'", '’'),
    );
    expect(router.refresh).toHaveBeenCalled();
  });

  it('★ not connected: saved as a draft, said; the editor closes', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    templates.saveRequiredTemplate.mockResolvedValue({ ok: false, reason: 'not_connected' });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(screen.queryByTestId('webchat-cont-editor')).toBeNull();
    expect(screen.getByTestId('webchat-cont-problem').textContent).toBe(en.error.notConnected);
  });

  it('★ already sent (another tab): no error - read again, the state says it', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    templates.saveRequiredTemplate.mockResolvedValue({ ok: false, reason: 'already_submitted' });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(screen.queryByTestId('webchat-cont-problem')).toBeNull();
    expect(router.refresh).toHaveBeenCalled();
  });

  it('★ any other failure: "try again", the editor stays with the text', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    templates.saveRequiredTemplate.mockResolvedValue({ ok: false, reason: 'failed' });
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.click(screen.getByTestId('webchat-cont-submit'));
    await flush();
    expect(screen.getByTestId('webchat-cont-problem').textContent).toBe(en.error.failed);
    expect(screen.getByTestId('webchat-cont-editor')).toBeTruthy();
  });

  it('★ Cancel closes the editor, nothing sent', async () => {
    templates.loadRequiredTemplates.mockResolvedValue(listed());
    show({ mode: 'phone' });
    await openEditor();
    fireEvent.click(screen.getByTestId('webchat-cont-cancel'));
    expect(screen.queryByTestId('webchat-cont-editor')).toBeNull();
    expect(templates.saveRequiredTemplate).not.toHaveBeenCalled();
  });
});

describe('★★ while Meta reviews it, the state refreshes by itself', () => {
  it('★★ every 30s, while the tab is in front', async () => {
    vi.useFakeTimers();
    show({ mode: 'phone' }, [number({ template: 'pending' })]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_REREAD_MS);
    });
    expect(router.refresh).toHaveBeenCalledTimes(1);
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_REREAD_MS);
    });
    expect(router.refresh).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
  });

  it('★ not waiting: never', async () => {
    vi.useFakeTimers();
    show({ mode: 'phone' }, [number({ template: 'approved', ready: true })]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_REREAD_MS * 3);
    });
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it('★★ Check now: reads the statuses from Meta, then the widget again', async () => {
    show({ mode: 'phone' }, [number({ template: 'pending' })]);
    fireEvent.click(screen.getByTestId('webchat-cont-check'));
    await flush();
    expect(templates.syncRequiredTemplates).toHaveBeenCalledWith('wa1');
    expect(router.refresh).toHaveBeenCalled();
    expect(templates.saveRequiredTemplate).not.toHaveBeenCalled();
  });
});

describe('★★ the nudge: after how many messages the AI offers WhatsApp', () => {
  it("★★ off unless chosen, 1 to 20, in Omer's words", () => {
    show({}, [number({})], 'he');
    const select = screen.getByTestId('webchat-cont-nudge-select') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      'לא להציע',
      ...Array.from({ length: 20 }, (_, i) => String(i + 1)),
    ]);
    expect(screen.getByTestId('webchat-cont-nudge').textContent).toBe(
      'להציע להמשיך בוואטסאפ אחרי' + select.textContent,
    );
  });

  it('★★ a count writes it; off writes null', () => {
    show({ nudgeAfterTurns: 3 });
    const select = screen.getByTestId('webchat-cont-nudge-select') as HTMLSelectElement;
    expect(select.value).toBe('3');
    expect(screen.getByTestId('webchat-cont-nudge').textContent).toContain(en.nudge.after);
    fireEvent.change(select, { target: { value: '20' } });
    fireEvent.change(select, { target: { value: '' } });
    expect(changes).toEqual([{ nudgeAfterTurns: 20 }, { nudgeAfterTurns: null }]);
  });
});

describe('★★ what is read and what is sent (Backend ecf1d715d, 381551a32)', () => {
  const parse = (whatsapp: unknown) =>
    webchatSettingsSchema.parse({
      data: {
        displayName: '',
        appearance: {
          primaryColor: '#000000',
          logoUrl: null,
          language: 'auto',
          showPoweredBy: true,
        },
        ux: {
          welcome: { assistantName: 'A', suggestedQuestions: [] },
          launcher: { position: 'right' },
          hero: { mediaType: 'none', mediaUrl: null },
          proactive: { enabled: false, trigger: 'time_on_page', delaySeconds: 5, message: '' },
          whatsapp,
        },
      },
    }).data;

  it('★ read: absent is null; an unknown mode or a count out of range is null, never a guess', () => {
    expect(parse({ enabled: true, channelAccountId: 'wa1' }).ux.whatsapp).toMatchObject({
      mode: null,
      nudgeAfterTurns: null,
    });
    expect(
      parse({ enabled: true, channelAccountId: 'wa1', mode: 'sms', nudgeAfterTurns: 21 }).ux
        .whatsapp,
    ).toMatchObject({
      mode: null,
      nudgeAfterTurns: null,
    });
    expect(
      parse({ enabled: true, channelAccountId: 'wa1', mode: 'both', nudgeAfterTurns: 20 }).ux
        .whatsapp,
    ).toMatchObject({
      mode: 'both',
      nudgeAfterTurns: 20,
    });
  });

  it('★★ sent: a chosen mode alone (it sets phoneHandoff on the server); never chosen, phoneHandoff as read', () => {
    const settings = (whatsapp: Partial<Whatsapp>) => {
      const c = parse({ ...base, ...whatsapp });
      const { displayName: _d, ...rest } = c;
      return whatsappOf(bodyOfWidget(rest, { stageB: true }).ux);
    };
    expect(settings({ mode: 'phone', phoneHandoff: false, nudgeAfterTurns: 4 })).toEqual({
      enabled: true,
      channelAccountId: 'wa1',
      phone: null,
      mode: 'phone',
      nudgeAfterTurns: 4,
    });
    expect(settings({ mode: null, phoneHandoff: true })).toEqual({
      enabled: true,
      channelAccountId: 'wa1',
      phone: null,
      phoneHandoff: true,
      nudgeAfterTurns: null,
    });
  });
});
