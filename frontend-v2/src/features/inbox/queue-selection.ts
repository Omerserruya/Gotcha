import { useSyncExternalStore } from 'react';

/**
 * The conversations picked with shift-click - 02's "Shift-click to pick
 * several", which the queue menu then acts on.
 *
 * A module-level store, like the pending click: the rows and the menu sit in
 * a server-rendered list with no client parent in common.
 */
const NONE: readonly string[] = [];
let selected: readonly string[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly string[]) {
  selected = next;
  for (const listener of listeners) listener();
}

export function toggleSelected(id: string): void {
  publish(selected.includes(id) ? selected.filter((it) => it !== id) : [...selected, id]);
}

export function clearSelected(): void {
  if (selected.length > 0) publish([]);
}

export function currentSelection(): readonly string[] {
  return selected;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSelection(): readonly string[] {
  return useSyncExternalStore(
    subscribe,
    () => selected,
    // One empty list, not a new one per call: React warns of an infinite loop otherwise.
    () => NONE,
  );
}

/*
 * ★ SELECT MODE (tags, 2026-12-06): the list's "בחירה". While it is on, a plain click on a row picks it, as a
 *   shift-click always has, and opens nothing; "סיום" ends it and lets the selection go. One flag for the page,
 *   beside the selection it governs.
 */
let selecting = false;
const modeListeners = new Set<() => void>();

export function setSelecting(on: boolean): void {
  if (selecting === on) return;
  selecting = on;
  if (!on) {
    clearSelected();
    publishTag(null);
  }
  for (const listener of modeListeners) listener();
}

export function isSelecting(): boolean {
  return selecting;
}

export function useSelecting(): boolean {
  return useSyncExternalStore(
    (listener) => {
      modeListeners.add(listener);
      return () => modeListeners.delete(listener);
    },
    () => selecting,
    () => false,
  );
}

/*
 * ★ THE "+" CHIP'S TAG (Omer, 2026-12-09, like WhatsApp's "add list"): a tag picked or named first, then the
 *   chats picked in select mode, then Save. A new name is only a name until Save - Cancel leaves no tag behind.
 *   Ending select mode lets it go with the selection.
 */
export type PendingTag =
  | { readonly id: string; readonly name: string; readonly color: string | null }
  | { readonly id: null; readonly name: string; readonly color: null };

let pendingTag: PendingTag | null = null;
const tagListeners = new Set<() => void>();

function publishTag(next: PendingTag | null) {
  if (pendingTag === next) return;
  pendingTag = next;
  for (const listener of tagListeners) listener();
}

/** Picks or names the tag, then turns select mode on for its chats. */
export function startTagging(tag: PendingTag): void {
  publishTag(tag);
  setSelecting(true);
}

export function usePendingTag(): PendingTag | null {
  return useSyncExternalStore(
    (listener) => {
      tagListeners.add(listener);
      return () => tagListeners.delete(listener);
    },
    () => pendingTag,
    () => null,
  );
}
