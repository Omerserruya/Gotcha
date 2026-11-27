import { describe, expect, it } from 'vitest';

import { CATALOG_NAMES, ISSUE_CODES, type AutomationNode } from '@/api/contracts/automations';
import en from '@/i18n/messages/en/automations.json';
import he from '@/i18n/messages/he/automations.json';

import { defaultData, outputsOf, isLabelled } from './graph';
import { NODE_ICON } from './node-icons';

const step = (data: Record<string, unknown> = {}): AutomationNode => ({
  id: 'w',
  type: 'continue_on_whatsapp',
  position: { x: 0, y: 0 },
  data,
});

describe('★★ "המשך בוואטסאפ": a step with its three exits (Backend, 2026-11-27)', () => {
  it('next (continued, one thread), no_number and failed - the last two named on the canvas', () => {
    const outs = outputsOf(step(), { nodes: [step()], edges: [] });
    expect(outs).toEqual(['next', 'no_number', 'failed']);
    expect(outs.filter(isLabelled)).toEqual(['no_number', 'failed']);
  });

  it('starts as the widget’s own hand-off: the visitor’s number', () => {
    expect(defaultData('continue_on_whatsapp', () => 'x')).toEqual({
      mode: 'phone',
      phoneVariable: 'phone',
    });
  });

  it('named, drawn and worded in both languages, its exits too', () => {
    expect(CATALOG_NAMES.continue_on_whatsapp).toBe('Continue on WhatsApp');
    expect(NODE_ICON.continue_on_whatsapp).toBeDefined();
    for (const m of [en, he]) {
      expect((m.nodes as Record<string, unknown>).continue_on_whatsapp).toBeTruthy();
      expect((m.lines as Record<string, unknown>).continue_on_whatsapp).toBeTruthy();
      expect((m.branches as Record<string, unknown>).no_number).toBeTruthy();
      expect((m.branches as Record<string, unknown>).failed).toBeTruthy();
    }
  });
});

it('★ Backend’s refusal after it is worded, in both languages', () => {
  expect(ISSUE_CODES).toContain('template_only_after_whatsapp_continue');
  for (const m of [en, he])
    expect(
      (m.issues as Record<string, unknown>).template_only_after_whatsapp_continue,
    ).toBeTruthy();
});
