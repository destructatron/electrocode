import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import type {
  ChatViewState,
  EntryView,
  NotificationRequest,
  ProviderInfo,
  ProviderRefreshResult,
  SessionInfo
} from "@shared/ipc.js";
import { announceEntry, announceLiveDelta } from "./announce.js";
import { turnCompleteNotice } from "./notify.js";
import { liveRegionPush, liveRegionClear, onLiveRegion } from "./live-region.js";
import { currentAnnouncements, currentNotifyOnTurnComplete } from "./settings-bus.js";
import { publishProviders, onProviders, currentProviders } from "./providers-bus.js";

export { liveRegionPush, liveRegionClear, onLiveRegion };

export function useSessions(): {
  sessions: SessionInfo[];
  refresh: () => Promise<void>;
} {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const refresh = useCallback(async () => {
    try {
      setSessions(await api.sessions.list());
    } catch (error) {
      console.error("[electrocode] sessions failed", error);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    const onChange = (): void => void refresh();
    window.addEventListener("focus", onChange);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onChange);
    };
  }, [refresh]);
  return { sessions, refresh };
}

export function useProviders(): {
  providers: ProviderInfo[];
  reload: () => Promise<void>;
  refreshDynamic: () => Promise<ProviderRefreshResult>;
} {
  // All useProviders() callers share one list (providers-bus): a refresh in
  // the settings panel must also update the session model menu, which is fed
  // by the app shell's own instance of this hook.
  const [providers, setProviders] = useState<ProviderInfo[]>(currentProviders());
  useEffect(() => onProviders(setProviders), []);
  const reload = useCallback(async () => {
    try {
      publishProviders(await api.providers.list());
    } catch (error) {
      console.error("[electrocode] providers failed", error);
    }
  }, []);
  const refreshDynamic = useCallback(async (): Promise<ProviderRefreshResult> => {
    try {
      const result = await api.providers.refresh();
      publishProviders(result.providers);
      return result;
    } catch (error) {
      console.error("[electrocode] provider refresh failed", error);
      return { providers: [...currentProviders()], errors: {} };
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { providers, reload, refreshDynamic };
}

export type ChatState = {
  state: ChatViewState | null;
  /** Every entry we know about, oldest → newest. */
  entries: EntryView[];
  busy: boolean;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => Promise<void>;
  error: string | null;
};

export function useChat(sessionId: number | null): ChatState {
  const [state, setState] = useState<ChatViewState | null>(null);
  const [history, setHistory] = useState<EntryView[]>([]);
  const [hasEarlier, setHasEarlier] = useState(true);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cursors = useRef<unknown[]>([]);
  const seen = useRef<Set<number>>(new Set());
  const prevLive = useRef<ChatViewState["live"] | undefined>(undefined);
  const announcedIds = useRef<Set<number>>(new Set());

  const announce = useCallback((text: string) => {
    if (!text) return;
    // Screen readers read the aria-live region; the visible region is
    // rendered in <LiveRegion> from this same stream.
    liveRegionPush(text);
  }, []);

  // Whether the window is focused is main's call, not ours: it owns the
  // BrowserWindow, so every finished turn is offered up and main drops the
  // ones the user is already looking at.
  const notify = useCallback((request: NotificationRequest | null) => {
    if (!request) return;
    api.notifications.show(request).catch((error: unknown) => {
      console.error("[electrocode] notification failed", error);
    });
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    setState(null);
    setHistory([]);
    setHasEarlier(true);
    setError(null);
    seen.current = new Set();
    announcedIds.current = new Set();
    cursors.current = [];
    prevLive.current = undefined;
    liveRegionClear();

    const handle = (next: ChatViewState): void => {
      if (disposed || next.conversation.id !== sessionId) return;
      if (seen.current.size === 0) {
        // First view of a fresh open: remember the window without replaying it.
        for (const entry of next.entries) {
          seen.current.add(entry.id);
          announcedIds.current.add(entry.id);
        }
      } else {
        for (const entry of next.entries) {
          if (!seen.current.has(entry.id)) {
            seen.current.add(entry.id);
            if (!announcedIds.current.has(entry.id)) {
              announcedIds.current.add(entry.id);
              const text = announceEntry(entry, currentAnnouncements());
              if (text) announce(text);
            }
          }
        }
      }
      announceLiveDelta(prevLive.current, next.live, announce, currentAnnouncements());
      if (currentNotifyOnTurnComplete()) {
        notify(turnCompleteNotice(prevLive.current, next.live, next.entries, sessionId));
      }
      prevLive.current = next.live;
      setState(next);
      setHistory((prev) => {
        const map = new Map(prev.map((e) => [e.id, e]));
        for (const entry of next.entries) map.set(entry.id, entry);
        return [...map.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      });
    };

    const off = api.chat.onWatch(handle);
    api.chat
      .open(sessionId)
      .then((initial) => handle(initial))
      .catch((err: unknown) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
      off();
      void api.chat.close();
    };
  }, [sessionId, announce, notify]);

  const loadEarlier = useCallback(async () => {
    if (!sessionId || loadingEarlier || !hasEarlier) return;
    setLoadingEarlier(true);
    try {
      const page = await api.chat.entries(sessionId, cursors.current.at(-1));
      if (page.nextCursor == null) {
        setHasEarlier(false);
      } else {
        cursors.current.push(page.nextCursor);
      }
      setHistory((prev) => {
        const map = new Map(prev.map((e) => [e.id, e]));
        for (const entry of page.entries) {
          map.set(entry.id, entry);
          seen.current.add(entry.id);
          announcedIds.current.add(entry.id);
        }
        return [...map.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
      });
    } catch (err) {
      console.error("[electrocode] load earlier failed", err);
    } finally {
      setLoadingEarlier(false);
    }
  }, [sessionId, loadingEarlier, hasEarlier]);

  return {
    state,
    entries: history,
    busy: state?.live?.run !== undefined,
    hasEarlier,
    loadingEarlier,
    loadEarlier,
    error
  };
}

// ── live-region bus (re-exported above) ─────────────────────────────────
// The bus lives in ./live-region.js so it can be unit-tested without the
// rest of the app. It carries events (push | clear); clears reset the region
// so one session's announcements never bleed into the next. `announce()` and
// `useChat()` above use the re-imported liveRegionPush / liveRegionClear.
