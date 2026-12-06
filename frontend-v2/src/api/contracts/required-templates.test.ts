import { describe, expect, it } from 'vitest';

import { isEditable, isSubmittable, requiredItemSchema, roleOfItem } from './required-templates';

const item = (over: Record<string, unknown> = {}) =>
  requiredItemSchema.parse({
    role: 'order_code',
    name: 'gotcha_order_code',
    language: 'he',
    category: 'AUTHENTICATION',
    editable: false,
    state: 'missing',
    body: '{{1}} הוא קוד האימות שלך.',
    buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: 'העתקת הקוד' }],
    ...over,
  });

describe('★★ order_code (Backend 11258ef5e): a known role, sent from here, never edited', () => {
  it('known, with its copy-code button’s text', () => {
    expect(roleOfItem(item())).toBe('order_code');
    expect(item().buttons).toEqual(['העתקת הקוד']);
  });

  it.each(['missing', 'draft', 'rejected'])('%s: submittable, not editable', (state) => {
    expect(isSubmittable(item({ state }))).toBe(true);
    expect(isEditable(item({ state }))).toBe(false);
  });

  it.each(['pending', 'approved', 'weird'])('%s: neither', (state) => {
    expect(isSubmittable(item({ state }))).toBe(false);
  });

  it('AUTHENTICATION alone fixes the text, for a server that sends no `editable`', () => {
    const { editable: _gone, ...older } = item();
    const parsed = requiredItemSchema.parse(older);
    expect(parsed.editable).toBe(true);
    expect(isEditable(parsed)).toBe(false);
  });

  it('a UTILITY role without `editable` stays editable (older servers)', () => {
    const reopen = requiredItemSchema.parse({
      role: 'reopen',
      language: 'he',
      category: 'UTILITY',
      state: 'draft',
      body: 'x',
    });
    expect(isEditable(reopen)).toBe(true);
  });

  it('`editable: false` on any role is honoured', () => {
    expect(isEditable(item({ role: 'reopen', category: 'UTILITY', editable: false }))).toBe(false);
  });
});
