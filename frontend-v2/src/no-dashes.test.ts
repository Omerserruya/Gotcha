import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * No em dash and no en dash anywhere in v2's source (Omer, 2026-10-06: "a
 * clear sign of AI"). Copy, titles, placeholders, the empty-value marker and
 * comments all use a plain hyphen: "-" in a range and as the empty cell.
 *
 * ★ Omer 07.12: no dash between phrases either, " - " included. Held for the
 *   Hebrew onboarding and channels catalogues below (swept that day); the
 *   rest of the copy still has " - " and is not yet held.
 *
 * ★ Built from code points, so this file is not itself a hit. Model text
 *   arriving at runtime is `plainDashes`'s, not this guard's.
 * ⚠ Its blind spot: a string assembled at runtime from code points, as
 *   `plain-dashes.ts` does on purpose to find them.
 */
const FORBIDDEN = [String.fromCharCode(0x2014), String.fromCharCode(0x2013)];
const EXTENSIONS = /\.(ts|tsx|json|css|md|mjs)$/;

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path);
    return EXTENSIONS.test(entry.name) ? [path] : [];
  });

describe('★★ no em or en dash in src', () => {
  it('every file under src: ts, tsx, json, css, md', () => {
    const offenders: string[] = [];
    for (const file of filesUnder('src')) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (FORBIDDEN.some((ch) => line.includes(ch))) offenders.push(`${file}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('★★ no dash between phrases in the Hebrew onboarding and channels copy (Omer 07.12)', () => {
  const values = (node: unknown, at = ''): [string, string][] =>
    typeof node === 'string'
      ? [[at, node]]
      : node && typeof node === 'object'
        ? Object.entries(node).flatMap(([k, v]) => values(v, at ? `${at}.${k}` : k))
        : [];

  it.each(['onboarding', 'channels'])('he/%s.json: no " - "', (name) => {
    const catalogue: unknown = JSON.parse(
      readFileSync(join('src/i18n/messages/he', `${name}.json`), 'utf8'),
    );
    const offenders = values(catalogue)
      .filter(([, text]) => text.includes(' - ') || FORBIDDEN.some((ch) => text.includes(ch)))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });
});
