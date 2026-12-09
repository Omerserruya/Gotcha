import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QueueScroll } from './QueueScroll';

/**
 * ★★ The queue keeps its place when a row moves (rig 09.12). jsdom has no layout, so each row is given one:
 * 80px tall, in DOM order, under the scroller's own `scrollTop` - enough to see what the keeper corrects.
 */
const H = 80;
let restore: () => void = () => {};

beforeEach(() => {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const scroller = this.closest('[data-testid="queue-scroll"]') as HTMLElement | null;
    if (this.matches('[data-testid="queue-scroll"]')) return { top: 0, bottom: 400 } as DOMRect;
    if (scroller && this.matches('[data-conversation-id]')) {
      const rows = [...scroller.querySelectorAll('[data-conversation-id]')];
      const top = rows.indexOf(this) * H - scroller.scrollTop;
      return { top, bottom: top + H } as DOMRect;
    }
    return original.call(this);
  };
  restore = () => {
    Element.prototype.getBoundingClientRect = original;
  };
});
afterEach(() => restore());

const List = ({ ids }: { ids: readonly string[] }) => (
  <QueueScroll className="s">
    <ol>
      {ids.map((id) => (
        <li key={id} data-conversation-id={id}>
          {id}
        </li>
      ))}
    </ol>
  </QueueScroll>
);
const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i + 1}`);
const scroller = () => document.querySelector('[data-testid="queue-scroll"]') as HTMLElement;
const firstVisible = () => {
  const s = scroller();
  return [...s.querySelectorAll<HTMLElement>('[data-conversation-id]')].find(
    (r) => r.getBoundingClientRect().bottom > 0,
  )!.dataset.conversationId;
};
const scrollTo = (top: number) =>
  act(() => {
    const s = scroller();
    Object.defineProperty(s, 'clientHeight', { configurable: true, value: 400 });
    s.scrollTop = top;
    s.dispatchEvent(new Event('scroll'));
  });
const settle = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

describe('★★ a row moving to the top of a scrolled queue', () => {
  it('the rows in view stay where they were', async () => {
    const all = ids(40);
    const view = render(<List ids={all} />);
    scrollTo(800); // c11 first in view
    expect(firstVisible()).toBe('c11');
    // c30 has a new message: to the top.
    view.rerender(<List ids={['c30', ...all.filter((id) => id !== 'c30')]} />);
    await settle();
    expect(firstVisible()).toBe('c11');
    expect(scroller().scrollTop).toBe(880);
  });

  it('when the row that moves is the one at the top of the view, the next ones decide', async () => {
    const all = ids(40);
    const view = render(<List ids={all} />);
    scrollTo(800); // c11, c12, c13 in view
    view.rerender(<List ids={['c11', ...all.filter((id) => id !== 'c11')]} />);
    await settle();
    // c12 and c13 agree: they stay put (c10 slides into c11's place above them); c11 went to the top.
    expect(scroller().scrollTop).toBe(800);
    const c12 = scroller().querySelector('[data-conversation-id="c12"]')!;
    expect(c12.getBoundingClientRect().top).toBe(H);
  });

  it('at the very top: nothing held, a new row shows at the top', async () => {
    const all = ids(40);
    const view = render(<List ids={all} />);
    scrollTo(0);
    view.rerender(<List ids={['c99', ...all]} />);
    await settle();
    expect(scroller().scrollTop).toBe(0);
    expect(firstVisible()).toBe('c99');
  });

  it('nothing moved: no correction', async () => {
    const all = ids(40);
    const view = render(<List ids={all} />);
    scrollTo(800);
    const set = vi.spyOn(scroller(), 'scrollTop', 'set');
    view.rerender(<List ids={[...all]} />);
    await settle();
    expect(set).not.toHaveBeenCalled();
  });
});
