'use client';

import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  type TextareaHTMLAttributes,
} from 'react';

import styles from './Builder.module.css';

/** Four lines to start, about twelve before it scrolls inside (Omer, 15.12). */
export const MESSAGE_BOX_LINES = { min: 4, max: 12 } as const;

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'rows' | 'className' | 'style'> & {
  readonly value: string;
  /** Fewer lines to start, for a one-line field (the hand-over line). Never fewer than 2. */
  readonly minLines?: number;
};

/**
 * ★ Every box a message is typed in, in the automations editor (Omer,
 * 15.12: the message box was small, did not grow and could not scroll).
 * It starts at four lines, grows with the text to about twelve, then
 * scrolls inside. Its height is the text's own: nothing to drag.
 */
export const MessageBox = forwardRef<HTMLTextAreaElement, Props>(function MessageBox(
  { value, minLines = MESSAGE_BOX_LINES.min, ...rest },
  outer,
) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  const ref = useCallback(
    (el: HTMLTextAreaElement | null) => {
      inner.current = el;
      if (typeof outer === 'function') outer(el);
      else if (outer) outer.current = el;
    },
    [outer],
  );

  // The text's height, held between the first and the last line allowed.
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const css = getComputedStyle(el);
    const px = (v: string) => parseFloat(v) || 0;
    const line = px(css.lineHeight) || 18;
    const borders = px(css.borderTopWidth) + px(css.borderBottomWidth);
    const frame = px(css.paddingTop) + px(css.paddingBottom) + borders;
    const min = Math.max(2, minLines) * line + frame;
    const max = MESSAGE_BOX_LINES.max * line + frame;
    el.style.height = 'auto';
    // scrollHeight holds the padding, never the border (border-box).
    const wanted = el.scrollHeight + borders;
    el.style.height = `${Math.min(max, Math.max(min, wanted))}px`;
    el.style.overflowY = wanted > max ? 'auto' : 'hidden';
  }, [value, minLines]);

  return (
    <textarea
      ref={ref}
      value={value}
      rows={Math.max(2, minLines)}
      className={styles.messageBox}
      data-message-box=""
      {...rest}
    />
  );
});
