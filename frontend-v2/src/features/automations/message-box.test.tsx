import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MESSAGE_BOX_LINES, MessageBox } from './MessageBox';

/**
 * ★ Omer, 15.12: the editor's message box starts at 4 lines, grows with the
 * text to about 12, then scrolls inside. jsdom lays nothing out, so the
 * text's height (scrollHeight) is given, and the line is 18px with no frame;
 * the real sizes are measured in Chromium by the rig.
 */
const LINE = 18;
/** The box's own line and frame, as it reads them (jsdom applies part of the stylesheet). */
const sizes = (el: HTMLTextAreaElement) => {
  const css = getComputedStyle(el);
  const px = (v: string) => parseFloat(v) || 0;
  const line = px(css.lineHeight) || 18;
  const borders = px(css.borderTopWidth) + px(css.borderBottomWidth);
  return { line, borders, frame: px(css.paddingTop) + px(css.paddingBottom) + borders };
};
const lines = (el: HTMLTextAreaElement, n: number) => {
  const { line, frame } = sizes(el);
  return `${n * line + frame}px`;
};
const textHeight = (px: number) =>
  vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockReturnValue(px);

afterEach(() => vi.restoreAllMocks());

const box = (value: string, minLines?: number) => {
  render(
    <MessageBox
      value={value}
      onChange={() => {}}
      data-testid="box"
      {...(minLines ? { minLines } : {})}
    />,
  );
  return screen.getByTestId('box') as HTMLTextAreaElement;
};

describe('★ MessageBox', () => {
  it('★ a short text: four lines, nothing to scroll', () => {
    textHeight(LINE);
    const el = box('Hi');
    expect(el.style.height).toBe(lines(el, MESSAGE_BOX_LINES.min));
    expect(el.style.overflowY).toBe('hidden');
  });

  it('★ a longer text: as tall as the text (its height, with the border)', () => {
    textHeight(7 * LINE);
    const el = box('1\n2\n3\n4\n5\n6\n7');
    expect(el.style.height).toBe(`${7 * LINE + sizes(el).borders}px`);
  });

  it('★ past about twelve lines: twelve, and it scrolls inside', () => {
    textHeight(30 * LINE);
    const el = box('long');
    expect(el.style.height).toBe(lines(el, MESSAGE_BOX_LINES.max));
    expect(el.style.overflowY).toBe('auto');
  });

  it('★ it follows the text as it changes', () => {
    const spy = textHeight(LINE);
    const { rerender } = render(<MessageBox value="a" onChange={() => {}} data-testid="b" />);
    const el = screen.getByTestId('b') as HTMLTextAreaElement;
    expect(el.style.height).toBe(lines(el, MESSAGE_BOX_LINES.min));
    spy.mockReturnValue(9 * LINE);
    rerender(<MessageBox value={'a\n'.repeat(9)} onChange={() => {}} data-testid="b" />);
    expect(el.style.height).toBe(`${9 * LINE + sizes(el).borders}px`);
  });

  it('★ a one-line field may start at two lines, never fewer', () => {
    textHeight(LINE);
    const two = box('x', 2);
    expect(two.style.height).toBe(lines(two, 2));
    cleanup();
    const one = box('y', 1);
    expect(one.getAttribute('rows')).toBe('2');
    expect(one.style.height).toBe(lines(one, 2));
  });

  it('★ the editor has no other textarea: every message box is this one', async () => {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(process.cwd(), 'src/features/automations') + '/';
    const raw = readdirSync(dir)
      .filter((f) => f.endsWith('.tsx') && !f.includes('.test.') && f !== 'MessageBox.tsx')
      .filter((f) => readFileSync(dir + f, 'utf8').includes('<textarea'));
    expect(raw).toEqual([]);
  });
});
