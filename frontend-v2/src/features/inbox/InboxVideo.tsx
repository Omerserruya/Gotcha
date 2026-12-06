'use client';

import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';

import styles from './Inbox.module.css';

/**
 * A video with its controls; one that can no longer be read (2026-12-02: a product video the per-tenant cache cap
 * evicted, a provider link that expired) says so instead of showing a dead player.
 */
export function InboxVideo({
  src,
  id,
  gone,
}: {
  readonly src: string;
  readonly id: string;
  readonly gone: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <p className={styles.mediaGone} data-testid={`video-gone-${id}`}>
        <TriangleAlert size={14} aria-hidden="true" />
        {gone}
      </p>
    );
  }
  return (
    <video
      className={styles.video}
      src={src}
      controls
      preload="metadata"
      data-testid={`video-${id}`}
      onError={() => setFailed(true)}
    />
  );
}
