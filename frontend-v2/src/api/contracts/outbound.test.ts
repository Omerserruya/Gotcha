import { describe, expect, it } from 'vitest';

import { reachOptionSchema, sendableAs, typedAddress } from './outbound';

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
