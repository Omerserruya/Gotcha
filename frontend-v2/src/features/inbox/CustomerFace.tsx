'use client';

import { useCallback, useState } from 'react';

import styles from './CustomerFace.module.css';

/**
 * The customer's profile photo where the initials were (Omer, 2026-12-06: "there were photos, now there are
 * none" - the legacy inbox drew `customerAvatarUrl`, this app never did). It fills the circle it is placed in,
 * so every surface keeps its own size and shape; no photo, a refused one or one that fails to load (Meta's CDN
 * links expire after days) leaves the initials exactly as before. Decorative: the name beside it says who.
 */
export function CustomerFace({
  url,
  initials,
}: {
  readonly url: string | null | undefined;
  readonly initials: string;
}) {
  const [failed, setFailed] = useState(false);
  const src = safeAvatarUrl(url);
  /*
   * ★ A photo that failed BEFORE hydration fired its error event at no listener (the server rendered the img,
   *   React attached onError later), and the row kept a broken-image glyph. Seen on the capture with an expired
   *   link: so the element is checked once it is ours.
   */
  const settled = useCallback((img: HTMLImageElement | null) => {
    if (img && img.complete && img.naturalWidth === 0) setFailed(true);
  }, []);
  if (src === null || failed) return <>{initials}</>;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={styles.face}
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      draggable={false}
      ref={settled}
      onError={() => setFailed(true)}
    />
  );
}

/** Only an https photo or one of ours; anything else (javascript:, http:, data:) is no photo. */
export function safeAvatarUrl(url: string | null | undefined): string | null {
  const value = typeof url === 'string' ? url.trim() : '';
  if (value === '') return null;
  if (value.startsWith('/api/uploads/') || value.startsWith('/api/media/')) return value;
  return /^https:\/\/[^\s/]+\//i.test(value) ? value : null;
}
