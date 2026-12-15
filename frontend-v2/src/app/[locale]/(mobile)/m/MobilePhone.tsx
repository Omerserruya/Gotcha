'use client';

import { useState, type ReactNode } from 'react';

import { BrowserPhone } from '@/features/calls/phone/BrowserPhone';
import type { NativePhone } from '@/features/calls/phone/native-phone';
import { nativeCalls } from '@/shell/mobile/native';

/**
 * ★ The app's phone (13.12, the call screen round): the website's phone with
 *   the full call screen, and, inside the GOTCHA app, the app's native calls
 *   handed to it. The phone (a feature) may not reach the shell's Capacitor
 *   bridge itself, so the layout joins the two here.
 *
 * The bridge is read once, on the client (the server render has none). It
 * changes no markup - the phone draws nothing until a call - so the first
 * client render still matches the server's. Capacitor injects the bridge
 * before the page's scripts run.
 */
export function MobilePhone({ children }: { readonly children: ReactNode }) {
  const [native] = useState<NativePhone | null>(() =>
    typeof window === 'undefined' ? null : nativeCalls(),
  );
  return (
    <BrowserPhone layout="mobile" native={native}>
      {children}
    </BrowserPhone>
  );
}
