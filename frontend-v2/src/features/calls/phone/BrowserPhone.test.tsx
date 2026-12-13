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

function Dial({ to = '+972501234567', name = 'Dana Cohen' }: { to?: string; name?: string | null }) {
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

function renderPhone(messages: unknown = calls, locale = 'en') {
  results = [];
  return render(
    <NextIntlClientProvider locale={locale} messages={{ calls: messages }}>
      <BrowserPhone>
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
