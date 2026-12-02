import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import he from '@/i18n/messages/he/inbox.json';
import { InboxVideo } from './InboxVideo';

describe('★ a video the inbox can no longer read says so (2026-12-02, product videos evicted from the cache)', () => {
  it('plays with its controls, and on a load error says it is gone instead of a dead player', () => {
    render(<InboxVideo src="/api/media/s/m1?exp=1&sig=x" id="m1" gone={he.stream.videoGone} />);
    const video = screen.getByTestId('video-m1');
    expect(video.tagName).toBe('VIDEO');
    expect(video).toHaveAttribute('controls');
    fireEvent.error(video);
    expect(screen.queryByTestId('video-m1')).toBeNull();
    expect(screen.getByTestId('video-gone-m1')).toHaveTextContent('הסרטון כבר לא זמין');
  });
});
