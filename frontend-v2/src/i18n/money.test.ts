import { describe, expect, it } from 'vitest';

import { moneyText } from './money';

const bare = (text: string) => text.replace(/[⁦⁩]/g, '');

describe('★★ moneyText: one shape for every amount', () => {
  it('★ no .00 on a whole amount; two decimals otherwise', () => {
    expect(bare(moneyText(1990, 'ILS', 'he'))).toBe('₪1,990');
    expect(bare(moneyText(1592.5, 'ILS', 'he'))).toBe('₪1,592.50');
    expect(bare(moneyText(1592.4, 'ILS', 'en'))).toBe('₪1,592.40');
  });

  it('★★ the sign is before the number in both languages, isolated left to right', () => {
    for (const locale of ['he', 'en']) {
      const text = moneyText(1990, 'ILS', locale);
      expect(text.startsWith('⁦')).toBe(true);
      expect(text.endsWith('⁩')).toBe(true);
      expect(bare(text).indexOf('₪')).toBe(0);
    }
    expect(bare(moneyText(1499, 'USD', 'he'))).toBe('$1,499');
  });
});
