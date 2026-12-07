import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★ Go-live's confetti respects prefers-reduced-motion (Omer 07.12).
 *
 * jsdom applies no media queries, so this reads the rules themselves: the
 * pieces are not drawn by default, and they are drawn and animated only inside
 * `prefers-reduced-motion: no-preference`. Outside that block nothing animates.
 */
const css = readFileSync(join(__dirname, 'Onboarding.module.css'), 'utf8');

const MEDIA = '@media (prefers-reduced-motion: no-preference) {';
const motionBlocks = (): string[] => {
  const blocks: string[] = [];
  for (let at = css.indexOf(MEDIA); at !== -1; at = css.indexOf(MEDIA, at + 1)) {
    let depth = 0;
    for (let i = at + MEDIA.length - 1; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      if (css[i] === '}') depth -= 1;
      if (depth === 0) {
        blocks.push(css.slice(at, i + 1));
        break;
      }
    }
  }
  return blocks;
};
const outside = () => motionBlocks().reduce((rest, block) => rest.replace(block, ''), css);

describe('go-live confetti and reduced motion', () => {
  it('the pieces are hidden unless motion is welcome', () => {
    const base = outside().match(/\n {2}\.confetti \{[^}]*\}/);
    expect(base?.[0]).toMatch(/display: none;/);
  });

  it('the fall runs only inside prefers-reduced-motion: no-preference', () => {
    expect(motionBlocks().some((b) => /animation: confetti-fall/.test(b))).toBe(true);
    expect(outside()).not.toMatch(/animation: confetti-fall/);
  });
});
