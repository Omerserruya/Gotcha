import { render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { LinkedText } from './LinkedText';

describe('★★ a message’s links open in a new tab, safely (Omer, 29.11)', () => {
  it('★★ target _blank with noopener noreferrer, its own isolate, the readable label', () => {
    render(<LinkedText text="ההזמנה כאן: https://www.teva.example/orders/12?x=1 תודה" />);
    const a = screen.getByTestId('message-link');
    expect(a).toHaveAttribute('href', 'https://www.teva.example/orders/12?x=1');
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    expect(a).toHaveAttribute('dir', 'ltr');
    expect(a).toHaveTextContent('teva.example/orders/12');
    expect(a.parentElement!.tagName).toBe('BDI');
    expect(a.closest('bdi[dir="auto"]')).toHaveTextContent(
      'ההזמנה כאן: teva.example/orders/12 תודה',
    );
  });

  it('★★ nothing that is not http(s) becomes an anchor', () => {
    const { container } = render(
      <LinkedText text="[x](javascript:alert(1)) data:text/html,hi ftp://a.co /he/inbox" />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent('x data:text/html,hi ftp://a.co /he/inbox');
  });

  it('★ no link: exactly UserText, isolated', () => {
    const { container } = render(<LinkedText text="שלום" />);
    expect(container.innerHTML).toBe('<bdi dir="auto">שלום</bdi>');
  });

  it('★ an email in the text stays split at "@" (the edge rewrite guard), beside a link', () => {
    // As the server writes it: no email pattern matches the split text.
    expect(renderToString(<LinkedText text="mail hello@x.co or https://a.co" />)).toContain(
      'hello<!-- -->@<!-- -->x.co',
    );
  });
});
