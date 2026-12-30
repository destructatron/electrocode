import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import { liveRegionPush, liveRegionClear, useProviders } from "./hooks.js";
import { useLiveRegionMessages } from "./live-region.js";
import { publishAnnouncements, publishNotifyOnTurnComplete } from "./settings-bus.js";
import { Sidebar } from "./Sidebar.js";
import { ChatView } from "./ChatView.js";
import { SettingsPanel } from "./SettingsPanel.js";

/**
 * The screen-reader live region. Every announcement (new user/assistant
 * messages, tool calls and results, run failures, session deletions) lands
 * here and is read by any attached screen reader. The text mirrors what the
 * UI shows — collapsed thinking is not read out — and holds the last two
 * announcements so long readings are never cut off mid-sentence. The region
 * resets on every session change, so an announcement from one session
 * (e.g. “Session N deleted”) is never re-read alongside a later, unrelated
 * session's announcements.
 */
export function LiveRegion(): React.JSX.Element {
  const messages = useLiveRegionMessages();

  return (
    <div className="sr-only" aria-live="assertive" aria-atomic="true" role="status">
      {messages.join(". ")}
    </div>
  );
}

export function App(): React.JSX.Element {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const { providers } = useProviders();

  // The announcement toggles and the notification toggle feed the announce /
  // notify paths synchronously; load them once at startup (the settings panel
  // republishes on every change).
  useEffect(() => {
    api.settings
      .get()
      .then((settings) => {
        publishAnnouncements(settings.announcements);
        publishNotifyOnTurnComplete(settings.notifyOnTurnComplete);
      })
      .catch((error: unknown) => console.error("[electrocode] settings load failed", error));
  }, []);

  const announce = useCallback((text: string) => {
    liveRegionPush(text);
  }, []);

  // Reset the announce stream when a NEW session opens (not on the way out:
  // a deletion announcement must survive until the next session clears it,
  // and React commits the selectedId=null change after the delete handler
  // has already pushed, so clearing there would wipe the announcement).
  useEffect(() => {
    if (selectedId === null) return;
    liveRegionClear();
  }, [selectedId]);

  return (
    <div className="app">
      <Sidebar
        selectedId={selectedId}
        onSelect={setSelectedId}
        onOpenSettings={() => setShowSettings(true)}
      />
      <main className="main">
        {selectedId ? (
          <ChatView
            sessionId={selectedId}
            providers={providers}
            announce={announce}
            onOpenSession={setSelectedId}
          />
        ) : (
          <div className="empty-state">
            <h2>Electrocode</h2>
            <p>A graphical coding harness on the pi-durable runtime.</p>
            <p>
              Pick a session in the sidebar, or press “New session”. Use ↑/↓ to navigate the session
              and message lists, and Backspace to delete the focused session.
            </p>
          </div>
        )}
      </main>
      {showSettings && <SettingsPanel onClose={() => setShowSettings(false)} />}
      <LiveRegion />
    </div>
  );
}
