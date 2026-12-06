import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * ★★ The rail's compact tier (Omer, 29.11): on a laptop or a 19" screen the
 * whole menu fits without scrolling. Measured in Chromium on a harness of the
 * real AppShell: with Inbox's views open or Home's recent threads, the rail
 * ran 36px over at 1366x768 and 84px over at 1280x720; with this tier it
 * fits both with about 38px to spare, and 1440x900 is unchanged.
 *
 * This guards the rule's shape, not the pixels (jsdom has no layout): the
 * block exists, steps every gap down on the spacing tokens, invents no raw
 * value, and is not a zoom.
 */
const css = readFileSync('src/shell/AppShell.module.css', 'utf8');
const start = css.indexOf('@media (height <= 820px) {');
const block = start === -1 ? '' : css.slice(start, css.indexOf('\n  }\n', start));

const rule = (selector: string) => {
  const at = block.indexOf(`${selector} {`);
  return at === -1 ? '' : block.slice(at, block.indexOf('}', at));
};

describe('★★ the compact rail below 820px of height', () => {
  it('★★ exists, after the base rules it overrides', () => {
    expect(start).toBeGreaterThan(css.indexOf('.subNavLink {'));
    expect(start).toBeGreaterThan(css.indexOf('.railBottom {'));
  });

  it.each([
    ['.rail', 'padding-block: var(--space-10) var(--space-8);'],
    ['.railTop', 'gap: var(--space-12);'],
    ['.railBottom', 'gap: var(--space-8);'],
    ['.railBottom', 'padding-block-start: var(--space-8);'],
    ['.navLink', 'padding-block: var(--space-6);'],
    ['.subNavGroup', 'padding-block-start: var(--space-8);'],
    ['.subNavLink', 'padding-block: var(--space-3);'],
  ])('%s steps down: %s', (selector, declaration) => {
    expect(rule(selector)).toContain(declaration);
  });

  it('★ tokens only, and no zoom or scale (type keeps its size)', () => {
    const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '');
    // The declarations inside the block, not its own media query.
    const body = code(block).slice(code(block).indexOf('{') + 1);
    expect(body).not.toMatch(/:\s*[^;{]*\b\d+px/);
    expect(body).not.toMatch(/font-size/);
    expect(code(css)).not.toMatch(/\bzoom\s*:|transform:\s*scale/);
  });
});
