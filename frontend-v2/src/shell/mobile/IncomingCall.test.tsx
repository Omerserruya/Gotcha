import { act, fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import calls from '@/i18n/messages/en/calls.json';
import mobile from '@/i18n/messages/en/mobile.json';

import { IncomingCall } from './IncomingCall';

const push = vi.fn();
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({ push }) }));

const mintIncomingToken = vi.fn();
const registerVoiceDevice = vi.fn();
vi.mock('./voice-device-actions', () => ({
  mintIncomingToken: (...a: unknown[]) => mintIncomingToken(...a),
  registerVoiceDevice: (...a: unknown[]) => registerVoiceDevice(...a),
}));

type W = { Capacitor?: unknown };
type Fn = (data: unknown) => void;

const invite = {
  callSid: 'CA1',
  from: '+972500000000',
  params: { conversationId: 'c1', customerName: 'Dana', lineName: 'Store' },
};

function bridge(platform: 'ios' | 'android', methods = ['register']) {
  const handlers = new Map<string, Fn>();
  const voice = {
    addListener: vi.fn((event: string, fn: Fn) => {
      handlers.set(event, fn);
      const listener = { remove: vi.fn() };
      return platform === 'ios' ? listener : Promise.resolve(listener);
    }),
    state: vi.fn(async () => ({ ringing: [] })),
    register: vi.fn(async () => ({ deviceId: 'android:abc' })),
    accept: vi.fn(async () => ({ accepted: true })),
    reject: vi.fn(async () => undefined),
    hangup: vi.fn(async () => undefined),
    setMuted: vi.fn(async () => ({ ok: true })),
    setSpeaker: vi.fn(async () => ({ ok: true })),
    fullScreenAllowed: vi.fn(async () => ({ allowed: true })),
    openFullScreenSettings: vi.fn(async () => undefined),
  };
  (window as unknown as W).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => platform,
    PluginHeaders: [{ name: 'GotchaVoice', methods: methods.map((name) => ({ name })) }],
    Plugins: { GotchaVoice: voice },
  };
  const fire = (event: string, data: unknown) => act(() => handlers.get(event)?.(data));
  return { voice, fire };
}

function view() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ calls, mobile }}>
      <IncomingCall />
    </NextIntlClientProvider>,
  );
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

beforeEach(() => {
  mintIncomingToken.mockResolvedValue({ token: 'tok', incoming: true });
  registerVoiceDevice.mockResolvedValue(true);
  window.localStorage.clear();
});

afterEach(() => {
  delete (window as unknown as W).Capacitor;
  vi.clearAllMocks();
});

describe('IncomingCall', () => {
  it('renders nothing and registers nothing in a browser', async () => {
    const { container } = view();
    await settle();
    expect(container.innerHTML).toBe('');
    expect(mintIncomingToken).not.toHaveBeenCalled();
  });

  it('an app from before the plugin (no GotchaVoice.register header) is left alone', async () => {
    const { voice } = bridge('android', []);
    view();
    await settle();
    expect(voice.addListener).not.toHaveBeenCalled();
    expect(mintIncomingToken).not.toHaveBeenCalled();
  });

  it('registers this phone: a platform token, Twilio, then the platform list', async () => {
    const { voice } = bridge('ios');
    view();
    await settle();
    expect(mintIncomingToken).toHaveBeenCalledWith('ios');
    expect(voice.register).toHaveBeenCalledWith({ accessToken: 'tok' });
    expect(registerVoiceDevice).toHaveBeenCalledWith('ios', 'android:abc');
  });

  it('a line that does not ring phones (incoming: false) registers nothing', async () => {
    mintIncomingToken.mockResolvedValue({ token: 'tok', incoming: false });
    const { voice } = bridge('android');
    view();
    await settle();
    expect(voice.register).not.toHaveBeenCalled();
    expect(registerVoiceDevice).not.toHaveBeenCalled();
  });

  it('rings with the caller and the line; Decline rejects that call', async () => {
    const { voice, fire } = bridge('android');
    view();
    await settle();
    fire('callInvite', invite);
    expect(screen.getByRole('dialog', { name: 'Dana' })).toBeTruthy();
    expect(screen.getByText('To Store')).toBeTruthy();
    fireEvent.click(screen.getByTestId('incoming-call-decline'));
    expect(voice.reject).toHaveBeenCalledWith({ callSid: 'CA1' });
    fire('callRejected', { callSid: 'CA1' });
    expect(screen.queryByTestId('incoming-call')).toBeNull();
  });

  it("Answer: accepted opens the conversation; the call itself is the phone's call screen", async () => {
    const { voice, fire } = bridge('android');
    view();
    await settle();
    fire('callInvite', invite);
    fireEvent.click(screen.getByTestId('incoming-call-answer'));
    await settle();
    expect(voice.accept).toHaveBeenCalledWith({ callSid: 'CA1' });
    fire('callAccepted', invite);
    expect(push).toHaveBeenCalledWith('/m/inbox/c1');
    // ★ 13.12 call screen round: no second bar here - BrowserPhone draws the call.
    expect(screen.queryByTestId('incoming-call')).toBeNull();
    expect(screen.queryByTestId('incoming-call-bar')).toBeNull();
  });

  it("answered by someone else: the ring goes; an answered call's end is the call screen's to say", async () => {
    const { fire } = bridge('android');
    view();
    await settle();
    fire('callInvite', invite);
    fire('callCancelled', { callSid: 'CA1' });
    expect(screen.queryByTestId('incoming-call')).toBeNull();
    fire('callInvite', invite);
    fire('callAccepted', invite);
    fire('callEnded', { callSid: 'CA1', reason: 'answeredElsewhere' });
    expect(screen.queryByTestId('incoming-call-notice')).toBeNull();
  });

  it('a microphone refused at Answer is said here, at the ring', async () => {
    const { voice, fire } = bridge('android');
    voice.accept.mockRejectedValue(Object.assign(new Error('no'), { code: 'microphone' }));
    view();
    await settle();
    fire('callInvite', invite);
    fireEvent.click(screen.getByTestId('incoming-call-answer'));
    await settle();
    expect(screen.getByTestId('incoming-call-notice').textContent).toBe(mobile.call.microphone);
  });

  it('Android 14 without the full-screen grant: asked once, on a phone that rings', async () => {
    const { voice } = bridge('android');
    voice.fullScreenAllowed.mockResolvedValue({ allowed: false });
    view();
    await settle();
    fireEvent.click(screen.getByText(mobile.call.fullScreenAllow));
    expect(voice.openFullScreenSettings).toHaveBeenCalled();
    expect(screen.queryByText(mobile.call.fullScreen)).toBeNull();
    expect(window.localStorage.getItem('gotcha:calls-full-screen-asked')).toBe('1');
  });

  it('a page opened mid-call catches up: no ring over a live call', async () => {
    const { voice } = bridge('ios');
    voice.state.mockResolvedValueOnce({
      ringing: [invite],
      call: { ...invite, state: 'connected', muted: false, connectedAt: Date.now() },
    } as never);
    view();
    await settle();
    expect(screen.queryByTestId('incoming-call')).toBeNull();
  });
});
