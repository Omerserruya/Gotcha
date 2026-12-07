import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★ An employee's tab narrows to the page (smovee walk, 2026-12-07).
 *
 * `.tab` is a flex item in the page's row (PageContainer's flush body). With the default
 * `min-inline-size: auto` it never narrows below its content's widest line, and a long description
 * made every employee tab 564px in a 366px phone page, cut at the start edge. Measured in Chromium
 * at 390 and 360 on all four tabs; jsdom has no layout, so this reads the rule itself.
 */
const css = readFileSync(join(__dirname, 'EmployeeSkills.module.css'), 'utf8');

const rule = (selector: string) => {
  const at = css.indexOf(`  ${selector} {`);
  return at === -1 ? '' : css.slice(at, css.indexOf('\n  }', at));
};

describe('an employee tab is never wider than the page', () => {
  it('.tab may shrink below its content', () => {
    expect(rule('.tab')).toMatch(/^\s*min-inline-size: 0;$/m);
  });
});
