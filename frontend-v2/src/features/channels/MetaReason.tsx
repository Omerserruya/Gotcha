import { useTranslations } from 'next-intl';
import { Fragment } from 'react';

import { isolateLtr, parseMetaReason, partText } from './meta-reason';

/**
 * Meta's reason for a refused template, in words (see meta-reason.ts): a
 * known code or state in the catalogue's words, anything else as Meta wrote
 * it inside an LTR `bdi`, so an English code never jumps to a Hebrew line's
 * start. Renders nothing for no reason.
 */
export function MetaReason({ reason }: { readonly reason: string | null | undefined }) {
  const t = useTranslations('templates.metaReason');
  const say = (key: string, values?: Record<string, string>) =>
    t(key as 'code.SCAM', values as never);
  return parseMetaReason(reason).map((part, i) => (
    <Fragment key={i}>
      {i > 0 ? ' ' : null}
      {part.kind === 'raw' ? (
        <bdi dir="ltr" data-meta-reason="raw">
          {part.text}
        </bdi>
      ) : (
        partText(part, say, isolateLtr)
      )}
    </Fragment>
  ));
}
