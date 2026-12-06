import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TriggerChannelList } from './TriggerChannelList';

const words = {
  label: 'ערוצים',
  any: 'כל ערוץ',
  anyHint: 'גם ערוץ שיחובר בהמשך',
  kind: (c: string) => ({ WHATSAPP: 'וואטסאפ', SHOPIFY_LIVE_CHAT: 'צ׳אט Shopify' })[c] ?? c,
};
const accounts = [
  { id: 'w1', channel: 'WHATSAPP', name: 'קו המכירות' },
  { id: 's1', channel: 'SHOPIFY_LIVE_CHAT', name: 'teva-shop' },
];

describe('★★ the trigger’s channel list (Omer, 29.11)', () => {
  it('★★ a chip’s own name is isolated (bdi dir=auto), so Hebrew and Latin each keep their order', () => {
    render(
      <TriggerChannelList accounts={accounts} selected={[]} onChange={vi.fn()} words={words} />,
    );
    for (const id of ['w1', 's1']) {
      const name = screen.getByTestId(`trigger-channel-${id}`).querySelector('bdi')!;
      expect(name).toHaveAttribute('dir', 'auto');
      // Inside a line that keeps the panel's direction, so a Latin name sits on the same side.
      expect(name.parentElement!.tagName).toBe('SPAN');
      expect(name.parentElement).not.toHaveAttribute('dir');
    }
    expect(screen.getByTestId('trigger-channel-w1')).toHaveTextContent('קו המכירותוואטסאפ');
    // No override anywhere: the browser's bidi algorithm orders the letters.
    expect(document.body.innerHTML).not.toMatch(/bidi-override|dir="ltr"/);
  });

  it('★★ none chosen: "any channel" is pressed; a chip toggles; "any" clears', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <TriggerChannelList accounts={accounts} selected={[]} onChange={onChange} words={words} />,
    );
    expect(screen.getByTestId('trigger-channel-any')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('trigger-channel-w1'));
    expect(onChange).toHaveBeenLastCalledWith(['w1']);
    rerender(
      <TriggerChannelList
        accounts={accounts}
        selected={['w1']}
        onChange={onChange}
        words={words}
      />,
    );
    expect(screen.getByTestId('trigger-channel-any')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('trigger-channel-w1')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('trigger-channel-w1'));
    expect(onChange).toHaveBeenLastCalledWith([]);
    fireEvent.click(screen.getByTestId('trigger-channel-any'));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });
});
