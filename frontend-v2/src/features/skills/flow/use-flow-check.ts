'use client';

import { useEffect, useState } from 'react';

import type { SkillGraph, SkillValidation } from '@/api/contracts/skills';

import { checkFlow } from '../skill-actions';

export type FlowCheckState =
  | { readonly state: 'checking' }
  /** The validator did not answer: the screen says nothing it does not know; Save decides. */
  | { readonly state: 'unread' }
  | { readonly state: 'read'; readonly check: SkillValidation };

/** How long typing settles before the server is asked (09d checks after each edit). */
export const CHECK_DELAY = 500;

/**
 * The server's validator on the flow as it is now. An answer for a graph
 * that has since changed is dropped: only the latest one is shown.
 */
export function useFlowCheck(skillId: string, graph: SkillGraph | null): FlowCheckState {
  const key = graph ? JSON.stringify(graph) : null;
  const [answer, setAnswer] = useState<{ readonly key: string; readonly state: FlowCheckState }>({
    key: '',
    state: { state: 'checking' },
  });

  useEffect(() => {
    if (key === null) return;
    let live = true;
    const timer = setTimeout(() => {
      void checkFlow(skillId, JSON.parse(key) as SkillGraph).then((r) => {
        if (!live) return;
        setAnswer({
          key,
          state: r.ok ? { state: 'read', check: r.check } : { state: 'unread' },
        });
      });
    }, CHECK_DELAY);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [skillId, key]);

  return answer.key === key ? answer.state : { state: 'checking' };
}
