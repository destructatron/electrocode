// The screen-reader live region bus.
//
// Events, not just text: a `clear` resets the region. Session changes push
// clears, so an announcement from one session (e.g. "Session N deleted")
// never lingers in the rolling window and gets re-announced alongside an
// unrelated announcement from a later session.
import { useCallback, useEffect, useState } from "react";

export type LiveRegionEvent = { type: "push"; text: string } | { type: "clear" };

/** The LiveRegion component's rolling window: the last two messages. */
export function reduceLiveRegionMessages(prev: string[], event: LiveRegionEvent): string[] {
  if (event.type === "clear") return [];
  return [...prev.slice(-1), event.text];
}

type Listener = (event: LiveRegionEvent) => void;
const listeners = new Set<Listener>();

export function liveRegionPush(text: string): void {
  if (!text) return;
  const event: LiveRegionEvent = { type: "push", text };
  for (const listener of listeners) listener(event);
}

export function liveRegionClear(): void {
  const event: LiveRegionEvent = { type: "clear" };
  for (const listener of listeners) listener(event);
}

export function onLiveRegion(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The visible aria-live region. Holds the last two announcements so screen
 * readers get a full sentence, and resets on every `clear` (session change).
 */
export function useLiveRegionMessages(): string[] {
  const [messages, setMessages] = useState<string[]>([]);
  const update = useCallback((event: LiveRegionEvent) => {
    setMessages((prev) => reduceLiveRegionMessages(prev, event));
  }, []);
  useEffect(() => onLiveRegion(update), [update]);
  return messages;
}
