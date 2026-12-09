import { describe, expect, it } from 'vitest';

import { healthNoteOf, reachOptionSchema, sendableAs, typedAddress } from './outbound';

describe('typedAddress: what a typed line can be written to', () => {
  it.each([
    ['+972 50-123-4567', 'phone'],
    ['050 1234567', 'phone'],
    ['(03) 555-1234', null],
    ['dana@example.test', 'email'],
    [' Dana@Example.Test ', 'email'],
    ['dana', null],
    ['dana@', null],
    ['123', null],
    // Seven characters, four digits: punctuation does not make a phone.
    ['1-2-3-4', null],
    ['Dana 052', null],
  ])('%s → %s', (line, kind) => {
    expect(typedAddress(line)).toBe(kind);
  });
});

describe('★ a reach option', () => {
  const base = {
    contactId: null,
    channel: 'WHATSAPP',
    address: '972501234567',
    channelAccountId: 'wa1',
    mode: 'template_only',
    refusal: null,
  };
  it('a new address is contactId null, and can take a template', () => {
    const option = reachOptionSchema.parse(base);
    expect(option.contactId).toBeNull();
    expect(sendableAs(option)).toBe('template');
  });
  it('★ an unknown mode sends nothing - never a guess that text may go', () => {
    expect(sendableAs(reachOptionSchema.parse({ ...base, mode: 'later' }))).toBeNull();
  });
  it('a refusal sends nothing, whatever the mode', () => {
    expect(
      sendableAs(reachOptionSchema.parse({ ...base, mode: 'free', refusal: 'OPTED_OUT' })),
    ).toBeNull();
  });
});

describe("★★ a number's health (Backend 71bd424af)", () => {
  const base = {
    contactId: 'c1',
    channel: 'WHATSAPP',
    address: '972501234567',
    channelAccountId: 'wa1',
    mode: 'free',
    refusal: null,
  };
  const h = (over: Record<string, unknown>) => ({
    state: 'available',
    paymentIssue: false,
    noCredit: false,
    metaWarning: false,
    metaBlocked: false,
    codes: [],
    ...over,
  });
  const parse = (over: Record<string, unknown>) => reachOptionSchema.parse({ ...base, ...over });

  it('absent (another channel, an older server): null, and nothing changes', () => {
    const option = parse({});
    expect(option.health).toBeNull();
    expect(sendableAs(option)).toBe('text');
    expect(healthNoteOf(option)).toBeNull();
  });
  it('★ a malformed health is null, never the whole option refused', () => {
    expect(parse({ health: 'bad' }).health).toBeNull();
    expect(parse({ health: h({ state: 'weird' }) }).health?.state).toBe('unknown');
  });
  it('★★ blocked sends nothing, in either mode', () => {
    expect(sendableAs(parse({ health: h({ metaBlocked: true }) }))).toBeNull();
    expect(
      sendableAs(parse({ mode: 'template_only', health: h({ metaBlocked: true }) })),
    ).toBeNull();
    expect(healthNoteOf(parse({ health: h({ metaBlocked: true, noCredit: true }) }))).toBe(
      'blocked',
    );
  });
  it('★★ no credit: no template; a free reply still goes, with the payment warning', () => {
    const template = parse({ mode: 'template_only', health: h({ noCredit: true }) });
    expect(sendableAs(template)).toBeNull();
    expect(healthNoteOf(template)).toBe('noCredit');
    const free = parse({ health: h({ noCredit: true }) });
    expect(sendableAs(free)).toBe('text');
    expect(healthNoteOf(free)).toBe('paymentWarning');
  });
  it('a Meta warning sends, and is said', () => {
    const option = parse({ mode: 'template_only', health: h({ metaWarning: true }) });
    expect(sendableAs(option)).toBe('template');
    expect(healthNoteOf(option)).toBe('metaWarning');
  });
  it('healthy: nothing said', () => {
    expect(healthNoteOf(parse({ health: h({}) }))).toBeNull();
  });
});
