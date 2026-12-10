import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★★ HEBREW GETS NO SPACED MONO EYEBROW (Supervisor, 10.12).
 *
 * Spaced Hebrew letters read as broken, and the mono face has no Hebrew of
 * its own. The rule lives in the tokens: under `:root:lang(he)` the eyebrow
 * face is the text's own and every eyebrow tracking is zero. This holds every
 * rule to the tokens, so none sets the look past them.
 *
 * ── THE SWEEP'S GRANULARITY, AND ITS BLIND SPOT ──
 * By RULE BLOCK in every `*.css` under src: a block that is uppercase must not
 * name the mono face directly, and no block may set a wide literal tracking
 * (0.04em and up) outside `calc(… * var(--eyebrow-tracking))`. It cannot see
 * a face and a case set in two different rules that meet on one element.
 * Latin wordmarks ("GOTCHA") are spaced in every language and listed below.
 */

const ROOT = join(process.cwd(), 'src');

/** Spaced in every language: Latin wordmarks, not eyebrows. */
const WORDMARKS = new Set([
  'shell/mobile/MobileBar.module.css .brand',
  'features/mobile/home/mobile-home.module.css .wordmark',
  'features/webchat/Webchat.module.css .logo',
  "features/webchat/Webchat.module.css .logo[data-fit='initials']",
]);

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return name.endsWith('.css') ? [path] : [];
  });

export function offenders(): string[] {
  const found: string[] = [];
  for (const file of files(ROOT)) {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const block of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = block[1]!.trim().split('\n').pop()!.trim();
      const body = block[2]!;
      const where = `${file.slice(ROOT.length + 1)} ${selector}`;
      if (
        /text-transform:\s*uppercase/.test(body) &&
        /font-family:\s*var\(--font-mono\)/.test(body)
      ) {
        found.push(`${where}: mono face on an uppercase eyebrow (use var(--font-eyebrow))`);
      }
      const wide = body.match(/letter-spacing:\s*(0\.0[4-9]|0\.[1-9]\d?)em\s*;/);
      if (wide && !WORDMARKS.has(where)) {
        found.push(`${where}: tracking ${wide[1]}em (use calc(… * var(--eyebrow-tracking)))`);
      }
    }
  }
  return found;
}

const tokens = readFileSync(join(ROOT, 'design-system/tokens/tokens.css'), 'utf8');
const hebrew = tokens.match(/:root:lang\(he\)\s*\{([^}]*)\}/)?.[1] ?? '';

describe('★★ Hebrew never gets a spaced mono eyebrow', () => {
  it('in Hebrew the eyebrow face is the text’s own and every eyebrow tracking is zero', () => {
    expect(hebrew).toMatch(/--font-eyebrow:\s*var\(--font-sans\)/);
    expect(hebrew).toMatch(/--eyebrow-tracking:\s*0;/);
    for (const name of ['eyebrow', 'eyebrow-rail', 'eyebrow-wide']) {
      expect(hebrew).toMatch(new RegExp(`--letter-spacing-${name}:\\s*0;`));
    }
  });

  it('English keeps the mono face and the factor 1', () => {
    expect(tokens).toMatch(/--font-eyebrow:\s*var\(--font-mono\);/);
    expect(tokens).toMatch(/--eyebrow-tracking:\s*1;/);
  });

  it('no rule sets the look past the tokens', () => {
    expect(offenders()).toEqual([]);
  });
});
