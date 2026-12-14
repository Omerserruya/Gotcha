import { render, screen } from '@testing-library/react';
import { createFormatter, createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { messageSchema, type InboxMessage } from '@/api/contracts/inbox';
import messages from '@/i18n/messages/en/inbox.json';
import heMessages from '@/i18n/messages/he/inbox.json';

import { MessageStream } from './MessageStream';
import { instagramLink, isIgShareFiller } from './media';

const intl = vi.hoisted(() => ({ locale: 'en' as 'en' | 'he' }));

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: 'inbox') =>
    createTranslator({
      locale: intl.locale,
      messages: { inbox: intl.locale === 'he' ? heMessages : messages },
      namespace,
    }),
  getFormatter: async () => createFormatter({ locale: intl.locale, timeZone: 'Asia/Jerusalem' }),
}));

const STORY = '/api/uploads/ig/story-1.jpg';

const message = (over: Record<string, unknown> = {}): InboxMessage =>
  messageSchema.parse({
    id: 'm1',
    direction: 'INBOUND',
    body: 'How much is the blue one?',
    messageType: 'text',
    createdAt: '2026-12-14T09:14:00.000Z',
    ...over,
  });

const show = async (list: readonly InboxMessage[]) =>
  render(await MessageStream({ messages: list, channel: 'INSTAGRAM' }));

describe('★★ the Instagram story, post or reel a message is about (Instagram-Team, 14.12)', () => {
  it('★★ a story reply: the picture once, what it is, the caption, the way to it, and the words', async () => {
    await show([
      message({
        mediaUrl: STORY,
        metadata: {
          igContext: {
            kind: 'story_reply',
            mediaType: 'image',
            mediaUrl: STORY,
            permalink: 'https://www.instagram.com/stories/brand/123/',
            caption: 'New in: the blue dress',
          },
        },
      }),
    ]);
    const card = screen.getByTestId('ig-m1');
    expect(card).toHaveAttribute('data-kind', 'story_reply');
    expect(card).toHaveTextContent('Reply to your story');
    expect(card).toHaveTextContent('New in: the blue dress');
    expect(screen.getByTestId('ig-open-m1')).toHaveAttribute(
      'href',
      'https://www.instagram.com/stories/brand/123/',
    );
    // The row's file is the story's picture: drawn once, in the card.
    expect(document.querySelectorAll('img')).toHaveLength(1);
    expect(card.querySelector('img')).not.toBeNull();
    // The customer's own words stay.
    expect(screen.getByTestId('message-m1')).toHaveTextContent('How much is the blue one?');
  });

  it('★★ a shared post: the card says it, not the adapter’s [Shared post: …] line', async () => {
    await show([
      message({
        body: '[Shared post: "Summer sale"]',
        mediaUrl: STORY,
        metadata: {
          igContext: {
            kind: 'post_share',
            mediaType: 'image',
            mediaUrl: STORY,
            caption: 'Summer sale',
          },
        },
      }),
    ]);
    expect(screen.getByTestId('ig-m1')).toHaveTextContent('Shared a post');
    expect(screen.getByTestId('message-m1').textContent).not.toMatch(/\[Shared post/);
    expect(screen.queryByTestId('unknown-m1')).toBeNull();
  });

  it('★★ a reel: the video to play, from the card - the row has no file', async () => {
    await show([
      message({
        body: '[Shared reel: "How to tie it"]',
        metadata: {
          igContext: {
            kind: 'reel_share',
            mediaType: 'video',
            mediaUrl: '/api/uploads/ig/reel-1.mp4',
          },
        },
      }),
    ]);
    const card = screen.getByTestId('ig-m1');
    expect(card).toHaveTextContent('Shared a reel');
    expect(card.querySelector('video')).not.toBeNull();
    expect(card.querySelector('img')).toBeNull();
  });

  it('★★ expired: what it was and that it is gone - no picture, no link', async () => {
    await show([
      message({
        mediaUrl: STORY,
        metadata: {
          igContext: {
            kind: 'story_mention',
            mediaType: 'image',
            mediaUrl: STORY,
            permalink: 'https://www.instagram.com/stories/x/1/',
            caption: 'Look who I found',
            expired: true,
          },
        },
      }),
    ]);
    const card = screen.getByTestId('ig-m1');
    expect(card).toHaveTextContent('Mentioned you in a story');
    expect(screen.getByTestId('ig-expired-m1')).toHaveTextContent('No longer on Instagram');
    expect(card).not.toHaveTextContent('Look who I found');
    expect(screen.queryByTestId('ig-open-m1')).toBeNull();
    expect(card.querySelector('img')).toBeNull();
  });

  it('★ not downloaded and not expired: the label alone, with its caption', async () => {
    await show([
      message({
        metadata: { igContext: { kind: 'story_reply', mediaType: 'image', caption: 'Drop 2' } },
      }),
    ]);
    const card = screen.getByTestId('ig-m1');
    expect(card).toHaveTextContent('Reply to your story');
    expect(card).toHaveTextContent('Drop 2');
    expect(card.querySelector('img, video')).toBeNull();
  });

  it('★ a kind we do not know drops the card, never the message', async () => {
    await show([message({ metadata: { igContext: { kind: 'live_reply', mediaType: 'image' } } })]);
    expect(screen.queryByTestId('ig-m1')).toBeNull();
    expect(screen.getByTestId('message-m1')).toHaveTextContent('How much is the blue one?');
  });

  it('★ Hebrew: the card speaks Hebrew', async () => {
    intl.locale = 'he';
    try {
      await show([
        message({ metadata: { igContext: { kind: 'post_share', mediaType: 'image' } } }),
      ]);
      expect(screen.getByTestId('ig-m1')).toHaveTextContent('שיתוף של פוסט');
    } finally {
      intl.locale = 'en';
    }
  });
});

describe('★★ guards', () => {
  it('★★ only an https instagram.com link is opened', () => {
    expect(instagramLink('https://www.instagram.com/p/abc/')).toBe(
      'https://www.instagram.com/p/abc/',
    );
    expect(instagramLink('https://instagram.com/p/abc/')).toBe('https://instagram.com/p/abc/');
    expect(instagramLink('http://www.instagram.com/p/abc/')).toBeNull();
    expect(instagramLink('https://instagram.com.evil.example/p/')).toBeNull();
    expect(instagramLink('https://evilinstagram.com/p/')).toBeNull();
    expect(instagramLink('javascript:alert(1)')).toBeNull();
    expect(instagramLink('')).toBeNull();
    expect(instagramLink(null)).toBeNull();
  });

  it('★ the share filler is hidden only beside a card', () => {
    const plain = message({ body: '[Shared post: "x"]' });
    expect(isIgShareFiller(plain)).toBe(false);
    const withCard = message({
      body: '[Shared post: "x"]',
      metadata: { igContext: { kind: 'post_share', mediaType: 'image' } },
    });
    expect(isIgShareFiller(withCard)).toBe(true);
  });

  it('★ he and en name the same keys, with no dashes', () => {
    const he = (heMessages as { stream: { ig: unknown } }).stream.ig;
    const en = (messages as { stream: { ig: unknown } }).stream.ig;
    const keys = (o: unknown, p = ''): string[] =>
      typeof o === 'object' && o !== null
        ? Object.entries(o).flatMap(([k, v]) => keys(v, `${p}${k}.`))
        : [p];
    expect(keys(he).sort()).toEqual(keys(en).sort());
    expect(JSON.stringify(he) + JSON.stringify(en)).not.toMatch(/[\u2013\u2014]| - /);
  });
});
