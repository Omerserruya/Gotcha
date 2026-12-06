import { Fragment } from 'react';

import { splitLinks } from '@/lib/message-links';

import styles from './LinkedText.module.css';
import { UserText, unscannable } from './UserText';

/**
 * A message somebody wrote, isolated like `UserText`, with its http(s) links
 * opening in a new tab, safely (Omer, 29.11): `target="_blank"` with
 * `rel="noopener noreferrer"`, so the page opened cannot reach back into ours
 * or learn where it came from. Each link reads in a few words
 * (`lib/message-links`) and sits in its own `<bdi>`, so a host inside a
 * Hebrew line keeps its order and the sentence around it keeps its own.
 */
export function LinkedText({ text }: { readonly text: string }) {
  const parts = splitLinks(text);
  // No link left (a markdown link to a javascript: target is its label
  // alone): the text as it reads, never the raw markdown (the widget's rule).
  if (!parts.some((p) => p.kind === 'link')) {
    return <UserText>{parts.map((p) => (p.kind === 'text' ? p.text : p.label)).join('')}</UserText>;
  }
  return (
    <bdi dir="auto">
      {parts.map((part, i) =>
        part.kind === 'text' ? (
          <Fragment key={i}>{unscannable(part.text)}</Fragment>
        ) : (
          <bdi key={i}>
            <a
              className={styles.link}
              href={part.href}
              target="_blank"
              rel="noopener noreferrer"
              dir={part.given ? 'auto' : 'ltr'}
              title={part.href}
              data-testid="message-link"
            >
              {part.label}
            </a>
          </bdi>
        ),
      )}
    </bdi>
  );
}
