import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★★ ONE LOADER (Omer, 29.11): every waiting area draws the GOTCHA loader
 * (design-system/primitives/loader), never a generic rotating spinner.
 *
 * Granularity: by text, every .css under src, for a rotation keyframe
 * (`rotate(360deg)` or `rotate(1turn)`), which is what a spinner is. A spinner
 * drawn another way (an SVG's own animateTransform, a GIF) would not be seen.
 *
 * ALLOWED, each with its reason:
 *   features/channels/Channels.module.css - a refresh icon turning inside its
 *   own button: a button keeps its own words and marks (the loader's rule),
 *   pending Omer's word on buttons.
 */
const ROOT = join(process.cwd(), 'src');
const ALLOWED = new Set(['features/channels/Channels.module.css']);
const SPIN = /rotate\(\s*(?:360deg|1turn)\s*\)/;

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return path.endsWith('.css') ? [path] : [];
  });
}

describe('★★ no generic spinner', () => {
  it('no stylesheet turns a mark round, outside the allowed list', () => {
    const offenders = cssFiles(ROOT)
      .map((path) => relative(ROOT, path))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => SPIN.test(readFileSync(join(ROOT, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the allowed list is still needed (nothing stale in it)', () => {
    for (const rel of ALLOWED) {
      expect(SPIN.test(readFileSync(join(ROOT, rel), 'utf8'))).toBe(true);
    }
  });
});
