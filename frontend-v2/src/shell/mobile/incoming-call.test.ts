import { describe, expect, it } from 'vitest';

import { callerOf, elapsed, idle, reduceCall } from './incoming-call';

const invite = {
  callSid: 'CA1',
  from: '+972500000000',
  params: { conversationId: 'c1', customerName: 'Dana', lineName: 'Store' },
};

describe('reduceCall', () => {
  it('rings, then the ring goes when it is cancelled elsewhere', () => {
    const ringing = reduceCall(idle, { type: 'invite', invite });
    expect(ringing.ringing?.callSid).toBe('CA1');
    expect(reduceCall(ringing, { type: 'gone', callSid: 'CA1' }).ringing).toBeNull();
    expect(reduceCall(ringing, { type: 'gone', callSid: 'other' }).ringing?.callSid).toBe('CA1');
  });

  it('answer: connecting, then connected with its start time', () => {
    const accepted = reduceCall(reduceCall(idle, { type: 'invite', invite }), {
      type: 'accepted',
      invite,
    });
    expect(accepted.ringing).toBeNull();
    expect(accepted.live?.state).toBe('connecting');
    const connected = reduceCall(accepted, { type: 'connected', invite, at: 1000 });
    expect(connected.live).toMatchObject({ state: 'connected', connectedAt: 1000 });
  });

  it('a second ring while on a call does not replace the call', () => {
    const live = reduceCall(idle, { type: 'accepted', invite });
    const next = reduceCall(live, { type: 'invite', invite: { ...invite, callSid: 'CA2' } });
    expect(next).toBe(live);
  });

  it('ended says why once, and only for the call it is about', () => {
    const live = reduceCall(idle, { type: 'accepted', invite });
    expect(reduceCall(live, { type: 'ended', ended: { callSid: 'zzz', reason: 'ended' } })).toBe(
      live,
    );
    const ended = reduceCall(live, {
      type: 'ended',
      ended: { callSid: 'CA1', reason: 'answeredElsewhere' },
    });
    expect(ended).toEqual({ ringing: null, live: null, notice: 'answeredElsewhere' });
    expect(reduceCall(ended, { type: 'dismiss' }).notice).toBeNull();
  });

  it('a ring refused for the microphone ends the ring (iOS answers before asking)', () => {
    const ringing = reduceCall(idle, { type: 'invite', invite });
    const ended = reduceCall(ringing, {
      type: 'ended',
      ended: { callSid: 'CA1', reason: 'microphone' },
    });
    expect(ended).toEqual({ ringing: null, live: null, notice: 'microphone' });
  });

  it('sync takes the native side as the truth', () => {
    expect(reduceCall(idle, { type: 'sync', ringing: [invite] }).ringing?.callSid).toBe('CA1');
    const live = { ...invite, state: 'connected' as const, connectedAt: 5 };
    expect(reduceCall(idle, { type: 'sync', ringing: [invite], call: live })).toMatchObject({
      ringing: null,
      live: { callSid: 'CA1' },
    });
  });

  it('mute follows the call', () => {
    const live = reduceCall(idle, { type: 'accepted', invite });
    expect(reduceCall(live, { type: 'muted', muted: true }).live?.muted).toBe(true);
    expect(reduceCall(idle, { type: 'muted', muted: true })).toBe(idle);
  });
});

describe('callerOf', () => {
  it('the name, else the number, else the line', () => {
    expect(callerOf(invite)).toBe('Dana');
    expect(callerOf({ callSid: 'x', from: '+972500000000', params: { customerName: ' ' } })).toBe(
      '+972500000000',
    );
    expect(callerOf({ callSid: 'x', from: 'client:abc' })).toBe('abc');
    expect(callerOf({ callSid: 'x', params: { lineName: 'Store' } })).toBe('Store');
  });
});

describe('elapsed', () => {
  it('m:ss, and h:mm:ss past an hour', () => {
    expect(elapsed(0)).toBe('0:00');
    expect(elapsed(65_000)).toBe('1:05');
    expect(elapsed(3_725_000)).toBe('1:02:05');
    expect(elapsed(-5)).toBe('0:00');
  });
});
