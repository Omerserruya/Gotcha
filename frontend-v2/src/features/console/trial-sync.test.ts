import { describe, expect, it } from 'vitest';

import {
  chargeDateValid,
  dayAfter,
  daysUntil,
  fromDate,
  fromDays,
  MAX_TRIAL_DAYS,
  trialDaysValid,
  trialFields,
} from './trial-sync';

/** A fixed Jerusalem day: the rule is pure, so no clock is read. */
const today = '2026-12-06';
const start = trialFields(today, 14);

describe('★★ trial days and first charge date stay in step (Omer 06.12)', () => {
  it('starts as 14 days and the day 14 days from today', () => {
    expect(start).toEqual({ days: '14', date: '2026-12-20' });
  });

  describe('days typed set the date to today + days', () => {
    it('30 days', () => {
      expect(fromDays(today, '30', start)).toEqual({ days: '30', date: '2027-01-05' });
    });
    it('0 days is today', () => {
      expect(fromDays(today, '0', start)).toEqual({ days: '0', date: today });
    });
    it('365 days is the last day the route takes', () => {
      expect(fromDays(today, '365', start)).toEqual({ days: '365', date: '2027-12-06' });
    });
    it('366 keeps the date at its last good day', () => {
      expect(fromDays(today, '366', start)).toEqual({ days: '366', date: start.date });
    });
    it('a negative, a fraction or a word keeps the date', () => {
      for (const text of ['-1', '2.5', 'abc']) {
        expect(fromDays(today, text, start)).toEqual({ days: text, date: start.date });
      }
    });
  });

  describe('a date chosen sets the days from today to it', () => {
    it('a day three weeks out is 21 days', () => {
      expect(fromDate(today, '2026-12-27', start)).toEqual({ days: '21', date: '2026-12-27' });
    });
    it('today is 0 days', () => {
      expect(fromDate(today, today, start)).toEqual({ days: '0', date: today });
    });
    it('today + 365 is 365 days', () => {
      expect(fromDate(today, '2027-12-06', start)).toEqual({ days: '365', date: '2027-12-06' });
    });
    it('a day in the past changes neither field', () => {
      expect(fromDate(today, '2026-12-05', start)).toBe(start);
    });
    it('a day past 365 changes neither field', () => {
      expect(fromDate(today, '2027-12-07', start)).toBe(start);
    });
    it('across a month and a year end', () => {
      expect(fromDate('2026-12-25', '2027-01-08', start).days).toBe('14');
    });
  });

  describe('clearing one field clears the other', () => {
    it('days cleared', () => {
      expect(fromDays(today, '', start)).toEqual({ days: '', date: '' });
      expect(fromDays(today, '  ', start)).toEqual({ days: '', date: '' });
    });
    it('date cleared', () => {
      expect(fromDate(today, '', start)).toEqual({ days: '', date: '' });
    });
    it('after clearing, either field fills both again', () => {
      const cleared = fromDate(today, '', start);
      expect(fromDays(today, '7', cleared)).toEqual({ days: '7', date: '2026-12-13' });
      expect(fromDate(today, '2026-12-13', cleared)).toEqual({ days: '7', date: '2026-12-13' });
    });
  });

  it('the ranges are the route’s: 0..365 days, today..today + 365', () => {
    expect(MAX_TRIAL_DAYS).toBe(365);
    expect(trialDaysValid('0')).toBe(true);
    expect(trialDaysValid('365')).toBe(true);
    expect(trialDaysValid('366')).toBe(false);
    expect(trialDaysValid('')).toBe(false);
    expect(chargeDateValid(today, today)).toBe(true);
    expect(chargeDateValid(today, dayAfter(today, 365))).toBe(true);
    expect(chargeDateValid(today, dayAfter(today, 366))).toBe(false);
    expect(chargeDateValid(today, dayAfter(today, -1))).toBe(false);
  });

  it('every day in range goes there and back', () => {
    for (let days = 0; days <= MAX_TRIAL_DAYS; days += 1) {
      expect(daysUntil(today, dayAfter(today, days))).toBe(days);
    }
  });
});
