import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import calls from '@/i18n/messages/en/calls.json';
import he from '@/i18n/messages/he/calls.json';

/**
 * The browser phone at its edges. The Twilio SDK, the token action and the
 * microphone are all stand-ins: nothing here mints a token or dials.
 */
type Handler = (...args: unknown[]) => void;

class FakeCall {
  handlers = new Map<string, Handler[]>();
  muted = false;
  disconnect = vi.fn(() => this.emit('disconnect'));
  sendDigits = vi.fn();
  mute = vi.fn((on: boolean) => {
    this.muted = on;
  });
  isMuted = () => this.muted;
  on(event: string, fn: Handler) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
    return this;
  }
  emit(event: string) {
    for (const fn of this.handlers.get(event) ?? []) fn();
  }
}

const sdk = vi.hoisted(() => ({
  devices: [] as {
    token: string;
    connect: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }[],
  calls: [] as FakeCall[],
}));

vi.mock('@twilio/voice-sdk', () => {
  class Device {
    token: string;
    audio = { setAudioConstraints: vi.fn(async () => undefined) };
    connect = vi.fn(async () => {
      const call = new FakeCall();
      sdk.calls.push(call);
      return call;
    });
    destroy = vi.fn();
    on = vi.fn();
    constructor(token: string) {
      this.token = token;
      sdk.devices.push(this);
    }
  }
  return { Device, Call: { Codec: { Opus: 'opus', PCMU: 'pcmu' } } };
});

const phoneToken = vi.hoisted(() => vi.fn());
vi.mock('./phone-actions', () => ({ phoneToken }));
const refresh = vi.hoisted(() => vi.fn());
const pathname = vi.hoisted(() => ({ current: '/inbox' }));
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ refresh }),
  usePathname: () => pathname.current,
}));
vi.mock('@/tenant/tenant-context', () => ({ useTenant: () => ({ tenantId: 't-1' }) }));

import { BrowserPhone, ENDED_LINGER_MS, useBrowserPhone, type PlaceResult } from './BrowserPhone';
import type { NativePhone } from './native-phone';

const getUserMedia = vi.fn();
const stop = vi.fn();

beforeEach(() => {
  sdk.devices.length = 0;
  sdk.calls.length = 0;
  phoneToken.mockReset();
  refresh.mockReset();
  pathname.current = '/inbox';
  stop.mockReset();
  getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop }] });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

let results: PlaceResult[] = [];

function Dial({
  to = '+972501234567',
  name = 'Dana Cohen',
}: {
  to?: string;
  name?: string | null;
}) {
  const phone = useBrowserPhone();
  return (
    <button
      type="button"
      data-testid="dial"
      onClick={async () => {
        results.push(await phone!.place(to, { name }));
      }}
    >
      dial
    </button>
  );
}

function renderPhone(
  messages: unknown = calls,
  locale = 'en',
  opts: { native?: NativePhone | null; layout?: 'mobile' | 'desktop' } = {},
) {
  results = [];
  return render(
    <NextIntlClientProvider locale={locale} messages={{ calls: messages }}>
      <BrowserPhone native={opts.native ?? null} layout={opts.layout ?? 'desktop'}>
        <Dial />
      </BrowserPhone>
    </NextIntlClientProvider>,
  );
}

describe('★★ the browser phone (Omer, 13.12)', () => {
  it('nothing is asked, minted or dialled until a press', () => {
    renderPhone();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(phoneToken).not.toHaveBeenCalled();
    expect(sdk.devices).toHaveLength(0);
    expect(screen.queryByTestId('phone-bar')).toBeNull();
  });

  it('★★ microphone, then token, then one Device dials the line with a fresh conversation', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    // The probe stream is released: Twilio opens its own.
    expect(stop).toHaveBeenCalled();
    expect(phoneToken).toHaveBeenCalledTimes(1);
    expect(getUserMedia.mock.invocationCallOrder[0]!).toBeLessThan(
      phoneToken.mock.invocationCallOrder[0]!,
    );
    expect(sdk.devices).toHaveLength(1);
    expect(sdk.devices[0]!.token).toBe('tok-1');
    const params = sdk.devices[0]!.connect.mock.calls[0]![0].params as Record<string, string>;
    expect(params).toMatchObject({ To: '+972501234567', tenantId: 't-1', agentId: 'u1' });
    expect(params.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(results).toEqual([{ ok: true }]);
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connecting…');
    expect(screen.getByTestId('phone-bar')).toHaveTextContent('Dana Cohen');
    expect(screen.getByTestId('phone-bar')).toHaveTextContent('+972501234567');
  });

  it('★ ringing, answered, muted, hung up: the bar follows the call, and the Device goes with it', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    const call = sdk.calls[0]!;

    act(() => call.emit('ringing'));
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Ringing…');
    // Mute waits for someone on the other end.
    expect(screen.getByTestId('phone-mute')).toBeDisabled();

    act(() => call.emit('accept'));
    expect(screen.getByTestId('phone-status')).toHaveTextContent(/^Connected · 0:0\d$/);

    await userEvent.click(screen.getByTestId('phone-mute'));
    expect(call.mute).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId('phone-mute')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('phone-mute')).toHaveTextContent('Unmute');
    await userEvent.click(screen.getByTestId('phone-mute'));
    expect(call.mute).toHaveBeenLastCalledWith(false);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    await userEvent.click(screen.getByTestId('phone-hangup'));
    expect(call.disconnect).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Call ended');
    expect(sdk.devices[0]!.destroy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('phone-hangup')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(ENDED_LINGER_MS + 10);
    });
    expect(screen.queryByTestId('phone-bar')).toBeNull();
  });

  it('★ a refused microphone mints nothing and says so', async () => {
    getUserMedia.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    expect(phoneToken).not.toHaveBeenCalled();
    expect(sdk.devices).toHaveLength(0);
    expect(results).toEqual([{ ok: false, reason: 'microphone' }]);
    expect(screen.getByTestId('phone-bar')).toHaveAttribute('data-phase', 'failed');
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Calling needs your microphone.');
  });

  it('a line without the browser phone set up makes no Device, and names it', async () => {
    phoneToken.mockResolvedValue({ ok: false, reason: 'twilio_not_configured' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    expect(sdk.devices).toHaveLength(0);
    expect(results).toEqual([{ ok: false, reason: 'twilio_not_configured' }]);
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Check the Twilio setup');
  });

  it('★ one call at a time: a second press while one is live dials nothing', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    await userEvent.click(screen.getByTestId('dial'));
    expect(results).toEqual([{ ok: true }, { ok: false, reason: 'busy' }]);
    expect(phoneToken).toHaveBeenCalledTimes(1);
    expect(sdk.devices).toHaveLength(1);
  });

  it('★ every call has its own conversation id: the session row keeps it unique', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('disconnect'));
    await userEvent.click(screen.getByTestId('dial'));
    const first = sdk.devices[0]!.connect.mock.calls[0]![0].params.conversationId;
    const second = sdk.devices[1]!.connect.mock.calls[0]![0].params.conversationId;
    expect(first).not.toBe(second);
    // Each call had its own Device, and the first is gone.
    expect(sdk.devices[0]!.destroy).toHaveBeenCalled();
  });

  it('on the calls screen the live call is re-read when it rings and when it ends', async () => {
    pathname.current = '/outreach/calls';
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    expect(refresh).not.toHaveBeenCalled();
    act(() => sdk.calls[0]!.emit('ringing'));
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => sdk.calls[0]!.emit('disconnect'));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('elsewhere a call re-reads nothing', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('ringing'));
    act(() => sdk.calls[0]!.emit('accept'));
    act(() => sdk.calls[0]!.emit('disconnect'));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a call that errors after connecting is a failed call', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('error'));
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Call failed');
    expect(sdk.devices[0]!.destroy).toHaveBeenCalled();
  });

  it('in Hebrew the bar speaks Hebrew', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone(he, 'he');
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('accept'));
    expect(screen.getByTestId('phone-status')).toHaveTextContent('מחובר');
    expect(screen.getByTestId('phone-hangup')).toHaveTextContent('ניתוק');
    expect(screen.getByTestId('phone-mute')).toHaveTextContent('השתקה');
  });
});

type Fn = (data: unknown) => void;

/** The app's GotchaVoice, as MobilePhone hands it over. */
function nativeApp(over: Partial<NativePhone> = {}) {
  const handlers = new Map<string, Fn>();
  const voice = {
    state: vi.fn(async () => ({})),
    call: vi.fn(async (_options: unknown) => ({ placed: true })),
    hangup: vi.fn(async () => undefined),
    setMuted: vi.fn(async () => ({ ok: true })),
    setSpeaker: vi.fn(async () => ({ ok: true })),
    sendDigits: vi.fn(async (_options: { digits: string }) => ({ ok: true })),
    addListener: vi.fn((event: string, fn: Fn) => {
      handlers.set(event, fn);
      return Promise.resolve({ remove: vi.fn() });
    }),
  };
  const native = {
    platform: 'android',
    voice,
    canDial: true,
    canDigits: true,
    ...over,
  } as unknown as NativePhone;
  const fire = (event: string, data: unknown = {}) => act(() => handlers.get(event)?.(data));
  return { native, voice, fire };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

describe('★★ the call screen round (13.12): the app dials natively, one call screen', () => {
  it("★★ the app dials through CallKit / Telecom: its own token, the browser's params, no WebRTC", async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'app-tok', identity: 'mobile_u1' });
    const { native, voice, fire } = nativeApp();
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));

    expect(phoneToken).toHaveBeenCalledWith('android');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(sdk.devices).toHaveLength(0);
    const sent = voice.call.mock.calls[0]![0] as unknown as {
      accessToken: string;
      to: string;
      params: Record<string, string>;
      name: string;
    };
    expect(sent).toMatchObject({ accessToken: 'app-tok', to: '+972501234567', name: 'Dana Cohen' });
    expect(sent.params).toMatchObject({ tenantId: 't-1', agentId: 'u1' });
    expect(sent.params.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(results).toEqual([{ ok: true }]);

    // The full call screen, from the press.
    expect(screen.getByTestId('phone-screen')).toHaveTextContent('Dana Cohen');
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connecting…');
    fire('callRinging');
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Ringing…');
    fire('callConnected', { direction: 'outgoing', to: '+972501234567', connectedAt: Date.now() });
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connected');

    await userEvent.click(screen.getByTestId('phone-speaker'));
    expect(voice.setSpeaker).toHaveBeenCalledWith({ on: true });
    expect(screen.getByTestId('phone-speaker')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByTestId('phone-mute'));
    expect(voice.setMuted).toHaveBeenCalledWith({ muted: true });

    await userEvent.click(screen.getByTestId('phone-keypad-toggle'));
    await userEvent.click(screen.getByTestId('phone-key-1'));
    await userEvent.click(screen.getByTestId('phone-key-hash'));
    expect(voice.sendDigits.mock.calls.map((c) => c[0].digits)).toEqual(['1', '#']);
    expect(screen.getByTestId('phone-digits')).toHaveTextContent('1#');

    await userEvent.click(screen.getByTestId('phone-hangup'));
    expect(voice.hangup).toHaveBeenCalled();
    fire('callEnded', { reason: 'ended', duration: 65_000 });
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Call ended · 1:05');
  });

  it("★ any refusal but the microphone falls back to the page's own phone: no dead end", async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    const { native, voice } = nativeApp();
    voice.call.mockRejectedValue(
      Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' }),
    );
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));
    expect(voice.call).toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalled();
    expect(sdk.devices).toHaveLength(1);
    expect(results).toEqual([{ ok: true }]);
  });

  it("★ a microphone refused in the app says where to allow it: the phone's settings", async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'app-tok', identity: 'mobile_u1' });
    const { native, voice } = nativeApp();
    voice.call.mockRejectedValue(Object.assign(new Error('no'), { code: 'microphone' }));
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));
    expect(sdk.devices).toHaveLength(0);
    expect(screen.getByTestId('phone-status')).toHaveTextContent(calls.phone.error.microphone_app);
  });

  it('an app build that cannot dial natively uses WebRTC, and its microphone line still says settings', async () => {
    const { native } = nativeApp({ canDial: false });
    getUserMedia.mockRejectedValue(new Error('denied'));
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));
    expect(getUserMedia).toHaveBeenCalled();
    expect(screen.getByTestId('phone-status')).toHaveTextContent(calls.phone.error.microphone_app);
  });

  it('the native side says busy: nothing else is dialled', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'app-tok', identity: 'mobile_u1' });
    const { native, voice } = nativeApp();
    voice.call.mockResolvedValue({ placed: false });
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));
    expect(results).toEqual([{ ok: false, reason: 'busy' }]);
    expect(sdk.devices).toHaveLength(0);
  });

  it('★ a ring answered (in the app or on the lock screen) opens the same call screen; it minimizes to the bar and back', async () => {
    const { native, fire } = nativeApp();
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    fire('callAccepted', {
      callSid: 'CA1',
      from: '+972500000000',
      params: { customerName: 'Noa', lineName: 'Store' },
    });
    const callScreen = screen.getByTestId('phone-screen');
    expect(callScreen).toHaveTextContent(calls.phone.incoming);
    expect(callScreen).toHaveTextContent('Noa');
    expect(callScreen).toHaveTextContent('+972500000000');
    expect(callScreen).toHaveTextContent('Store');
    await userEvent.click(screen.getByTestId('phone-minimize'));
    expect(screen.queryByTestId('phone-screen')).toBeNull();
    expect(screen.getByTestId('phone-bar')).toHaveTextContent('Noa');
    await userEvent.click(screen.getByTestId('phone-expand'));
    expect(screen.getByTestId('phone-screen')).toBeTruthy();
    fire('callEnded', { callSid: 'CA1', reason: 'answeredElsewhere' });
    expect(screen.getByTestId('phone-status')).toHaveTextContent(calls.phone.answeredElsewhere);
  });

  it('a page opened mid-call catches up from the native state', async () => {
    const { native, voice } = nativeApp();
    voice.state.mockResolvedValue({
      call: {
        direction: 'outgoing',
        to: '+972501234567',
        name: 'Dana',
        state: 'connected',
        connectedAt: Date.now(),
      },
    } as never);
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await settle();
    expect(screen.getByTestId('phone-bar')).toHaveTextContent('Dana');
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connected');
  });

  it("★ the website's keypad: tones through the same call, echoed", async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone();
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('accept'));
    expect(screen.queryByTestId('phone-speaker')).toBeNull();
    await userEvent.click(screen.getByTestId('phone-keypad-toggle'));
    await userEvent.click(screen.getByTestId('phone-key-5'));
    await userEvent.click(screen.getByTestId('phone-key-star'));
    expect(sdk.calls[0]!.sendDigits.mock.calls).toEqual([['5'], ['*']]);
    expect(screen.getByTestId('phone-digits')).toHaveTextContent('5*');
  });

  it('a browser on /m gets the full screen with no speaker', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    renderPhone(calls, 'en', { layout: 'mobile' });
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('accept'));
    expect(screen.getByTestId('phone-screen')).toBeTruthy();
    expect(screen.queryByTestId('phone-speaker')).toBeNull();
    expect(screen.getByTestId('phone-keypad-toggle')).toBeTruthy();
  });

  it('★ a ring answered over a live WebRTC call hangs the web call up: nothing is left live without control', async () => {
    phoneToken.mockResolvedValue({ ok: true, token: 'tok-1', identity: 'agent_u1' });
    const { native, fire } = nativeApp({ canDial: false });
    renderPhone(calls, 'en', { native, layout: 'mobile' });
    await settle();
    await userEvent.click(screen.getByTestId('dial'));
    act(() => sdk.calls[0]!.emit('accept'));
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connected');

    fire('callAccepted', {
      callSid: 'CA9',
      from: '+972500000000',
      params: { customerName: 'Noa' },
    });
    expect(sdk.calls[0]!.disconnect).toHaveBeenCalled();
    expect(sdk.devices[0]!.destroy).toHaveBeenCalled();
    // The web call's own disconnect did not end the native call's screen.
    expect(screen.getByTestId('phone-screen')).toHaveTextContent('Noa');
    expect(screen.getByTestId('phone-status')).toHaveTextContent('Connecting…');
  });
});
