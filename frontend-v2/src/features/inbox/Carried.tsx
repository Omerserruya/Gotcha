'use client';

import { useEffect, type ReactNode } from 'react';

/**
 * A panel the live re-read does not read again: the full render draws it and leaves it here, and the
 * live render (`InboxLive`) asks for it back by the same name.
 *
 * ★★ THE SAME ELEMENT IN BOTH. The full render passes `children` and the live one passes none, at the
 *   same place in the tree: `Carried` is not remounted, and what it returns is the very node it
 *   returned before, so React keeps everything under it - the orders chip's popover, the wall's
 *   scroll, a Suggestion half-chosen. Kept after the commit (an effect), so a render that is thrown
 *   away leaves nothing behind.
 *
 * ★ The name carries the conversation: the live render bails out to a full one when the open
 *   conversation is not the one these were drawn for (`readLiveScreen`), and the name keeps a
 *   mistake from ever showing one person's orders beside another.
 */
const held = new Map<string, ReactNode>();

export function Carried({
  name,
  children,
}: {
  readonly name: string;
  readonly children?: ReactNode;
}) {
  const drawn = children !== undefined;
  useEffect(() => {
    if (drawn) held.set(name, children);
  }, [drawn, name, children]);
  return <>{drawn ? children : (held.get(name) ?? null)}</>;
}

/** Tests: forget what was kept. */
export function forgetCarriedForTests(): void {
  held.clear();
}
