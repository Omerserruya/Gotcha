import type { InboxMessage } from '@/api/contracts/inbox';
import { UserText } from '@/design-system/primitives/text/UserText';

import { igContextOf, instagramLink, safeMediaUrl } from './media';
import { InboxVideo } from './InboxVideo';
import styles from './Inbox.module.css';

type IgKind = 'story_reply' | 'story_mention' | 'post_share' | 'reel_share';

/** The stream's own translator, narrowed to what this needs. */
type T = (key: `ig.kind.${IgKind}` | 'ig.expired' | 'ig.open' | 'videoGone') => string;

/**
 * What an Instagram message is about (Instagram-Team, 14.12): the story it
 * answers, the story it was mentioned in, the post or reel shared - a small
 * card at the top of the bubble, as the quote of a reply is. Its picture (or
 * the video, to play), what it is, a line of its caption, and the way to it
 * on Instagram. Gone from Instagram: what it was, and that it is no longer
 * there. Not downloaded (yet, or ever): what it was, without a picture.
 */
export function IgContextCard({ message, t }: { readonly message: InboxMessage; readonly t: T }) {
  const ig = igContextOf(message);
  if (!ig) return null;
  const expired = ig.expired === true;
  const media = expired ? null : safeMediaUrl(ig.mediaUrl ?? null);
  const link = expired ? null : instagramLink(ig.permalink);
  const caption = ig.caption?.trim() || null;
  return (
    <div
      className={styles.igCard}
      data-testid={`ig-${message.id}`}
      data-kind={ig.kind}
      data-expired={expired ? '' : undefined}
    >
      {media && ig.mediaType === 'video' ? (
        <InboxVideo src={media} id={`ig-${message.id}`} gone={t('videoGone')} />
      ) : media ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className={styles.igThumb} src={media} alt="" loading="lazy" />
      ) : null}
      <span className={styles.igText}>
        <span className={styles.igKind}>{t(`ig.kind.${ig.kind}`)}</span>
        {expired ? (
          <span className={styles.igGone} data-testid={`ig-expired-${message.id}`}>
            {t('ig.expired')}
          </span>
        ) : caption ? (
          <UserText className={styles.igCaption}>{caption}</UserText>
        ) : null}
        {link ? (
          <a
            className={styles.contactLink}
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`ig-open-${message.id}`}
          >
            {t('ig.open')}
          </a>
        ) : null}
      </span>
    </div>
  );
}
