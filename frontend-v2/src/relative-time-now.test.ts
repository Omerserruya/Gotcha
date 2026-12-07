import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * ★ EVERY `relativeTime` IS GIVEN ITS `now` (smovee walk, 2026-12-07).
 *
 * The request config sets no global `now`, so `format.relativeTime(date)` with one argument logs
 * next-intl's ENVIRONMENT_FALLBACK on every render (the employee page did, twice) and reads the
 * clock separately on the server and in the browser. Pass `useNow()` or a server `now`.
 *
 * Blind spot, named: it reads calls written `relativeTime(` in src, not a formatter passed around
 * under another name.
 */
const SRC = join(process.cwd(), 'src');

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [path] : [];
  });

/** Each call's argument count at its top level, with where it is. */
export function relativeTimeCalls(
  source: string,
): { readonly at: number; readonly args: number }[] {
  const calls: { at: number; args: number }[] = [];
  for (const m of source.matchAll(/\brelativeTime\(/g)) {
    let depth = 1;
    let args = 1;
    let empty = true;
    for (let i = m.index + m[0].length; i < source.length && depth > 0; i++) {
      const c = source[i]!;
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) depth--;
      else if (c === ',' && depth === 1) args++;
      if (depth > 0 && !/\s/.test(c)) empty = false;
    }
    calls.push({ at: m.index, args: empty ? 0 : args });
  }
  return calls;
}

describe('every relativeTime call is given now', () => {
  it('counts arguments at the top level only', () => {
    expect(relativeTimeCalls('format.relativeTime(new Date(a, b))')).toEqual([{ at: 7, args: 1 }]);
    expect(relativeTimeCalls('format.relativeTime(new Date(a), now)')[0]?.args).toBe(2);
    expect(
      relativeTimeCalls('f.relativeTime(\n  d,\n  x < y ? d : now,\n)')[0]?.args,
    ).toBeGreaterThanOrEqual(2);
  });

  it('no call in src goes without it', () => {
    const lonely = files(SRC).flatMap((path) =>
      relativeTimeCalls(readFileSync(path, 'utf8'))
        .filter((call) => call.args < 2)
        .map(() => relative(SRC, path)),
    );
    expect(lonely).toEqual([]);
  });
});
