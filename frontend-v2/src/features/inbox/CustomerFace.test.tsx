import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { CustomerFace, safeAvatarUrl } from './CustomerFace';

const META = 'https://scontent.cdninstagram.com/v/t51/123_n.jpg?oe=6750ABCD';

describe('★ the customer’s photo where the initials were (2026-12-06), initials when there is none', () => {
  it('a photo fills the circle, lazily, decorative, no referrer to the third party', () => {
    const { container } = render(
      <span data-testid="disc">
        <CustomerFace url={META} initials="DM" />
      </span>,
    );
    const img = container.querySelector('img')!;
    expect(img).toHaveAttribute('src', META);
    expect(img).toHaveAttribute('alt', '');
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(screen.getByTestId('disc')).not.toHaveTextContent('DM');
  });

  it('an expired Meta link (load error) falls back to the initials', () => {
    const { container } = render(
      <span data-testid="disc">
        <CustomerFace url={META} initials="DM" />
      </span>,
    );
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('disc')).toHaveTextContent('DM');
  });

  it('no photo, or one that is not https or ours, is the initials', () => {
    for (const url of [
      null,
      undefined,
      '',
      '  ',
      'http://x.com/a.jpg',
      'javascript:alert(1)',
      'data:image/png;base64,AA',
    ]) {
      const { container, unmount } = render(<CustomerFace url={url} initials="DM" />);
      expect(container.querySelector('img')).toBeNull();
      expect(container).toHaveTextContent('DM');
      unmount();
    }
    expect(safeAvatarUrl('/api/uploads/a.jpg')).toBe('/api/uploads/a.jpg');
    expect(safeAvatarUrl(META)).toBe(META);
  });

  it('a photo that failed before React was listening (complete, no pixels) is the initials too', () => {
    const complete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
    Object.defineProperty(HTMLImageElement.prototype, 'complete', {
      configurable: true,
      get: () => true,
    });
    try {
      const { container } = render(<CustomerFace url={META} initials="DM" />);
      expect(container.querySelector('img')).toBeNull();
      expect(container).toHaveTextContent('DM');
    } finally {
      if (complete) Object.defineProperty(HTMLImageElement.prototype, 'complete', complete);
    }
  });
});
