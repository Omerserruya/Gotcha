import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★ HEBREW ADDRESSES THE OWNER IN THE PLURAL ("שלכם", "נסו שוב"), NEVER THE SINGULAR.
 *
 * 198 strings said "שלך", "אין לך הרשאה", "נסה שוב", "אתה" (04.12). This
 * walks every Hebrew catalogue for the forms that can only be second-person
 * singular. Verbs like "תבחר" or "תוכל" are not checked: they are also the
 * feminine third person ("GOTCHA תוכל"), so a sweep for them needs a reader.
 * Text written TO A CUSTOMER (an automation's starter words) is left alone.
 */
const DIR = join(process.cwd(), 'src/i18n/messages/he');
const L = '[א-ת]';
const SINGULAR = new RegExp(
  `(?<!${L})(?:שלך|אותך|אליך|אצלך|ממך|בשבילך|לאישורך|אישורך|עצמך|בעצמך|לעצמך|אתה|[שו]?(?:אין|יש) לך|נסה שוב)(?!${L})`,
  'g',
);
/** Keys whose words go to a customer, not the owner. */
const TO_A_CUSTOMER = /^automations\.json:templateWords\./;

type Entry = readonly [string, string];
function strings(node: unknown, path: string): Entry[] {
  if (typeof node === 'string') return [[path, node]];
  if (node && typeof node === 'object') {
    return Object.entries(node).flatMap(([k, v]) =>
      strings(v, path.endsWith(':') ? path + k : `${path}.${k}`),
    );
  }
  return [];
}

describe('★ plural address, in every Hebrew catalogue', () => {
  const files = readdirSync(DIR).filter((name) => name.endsWith('.json'));

  it('there are catalogues to read', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('the rule catches the singular it was written for, and passes the plural', () => {
    for (const old of [
      'אין לך הרשאה',
      'הלקוחות שלך',
      'נסה שוב.',
      'ממתין לאישורך',
      'ואין לך במלאי',
      'אתה יוצא',
    ]) {
      expect(old.match(SINGULAR)).not.toBeNull();
    }
    for (const fine of [
      'אין לכם הרשאה',
      'הלקוחות שלכם',
      'נסו שוב.',
      'ממתין לאישורכם',
      'איך',
      'בערך',
      'מלך',
    ]) {
      expect(fine.match(SINGULAR)).toBeNull();
    }
  });

  it.each(files)('%s', (name) => {
    const found = strings(JSON.parse(readFileSync(join(DIR, name), 'utf8')), `${name}:`)
      .filter(([key]) => !TO_A_CUSTOMER.test(key))
      .filter(([, text]) => new RegExp(SINGULAR.source).test(text))
      .map(([key, text]) => `${key}: ${text}`);
    expect(found).toEqual([]);
  });
});
