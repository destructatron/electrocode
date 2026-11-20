// The shared provider-list bus.
//
// Every useProviders() caller (the app shell feeding the session model menu,
// the settings panel) subscribes to ONE module-level list. With per-component
// state, a "Refresh model lists" in the settings panel updated only that
// panel's copy — the session's model menu kept the old list (0 models) until
// the app restarted. One list + listeners keeps every viewer in sync.
import type { ProviderInfo } from "@shared/ipc.js";

type Listener = (providers: ProviderInfo[]) => void;
const listeners = new Set<Listener>();

let current: ProviderInfo[] = [];

/** Replace the shared list and notify every subscriber. */
export function publishProviders(providers: ProviderInfo[]): void {
  current = providers;
  for (const listener of listeners) listener(providers);
}

export function onProviders(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The current list, so a late subscriber (e.g. the settings panel) seeds
 *  itself with fresh data instead of an empty flash. */
export function currentProviders(): ProviderInfo[] {
  return current;
}
