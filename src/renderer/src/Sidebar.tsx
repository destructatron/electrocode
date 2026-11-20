import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "./api.js";
import { liveRegionPush, useSessions } from "./hooks.js";
import type { SessionInfo } from "@shared/ipc.js";

export function Sidebar({
  selectedId,
  onSelect,
  onOpenSettings
}: {
  selectedId: number | null;
  onSelect: (id: number | null) => void;
  onOpenSettings: () => void;
}): React.JSX.Element {
  const { sessions, refresh } = useSessions();
  const [focusIndex, setFocusIndex] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // keep focus on the selected session
  useEffect(() => {
    if (!selectedId) return;
    const idx = sessions.findIndex((s) => s.id === selectedId);
    if (idx >= 0) setFocusIndex(idx);
  }, [selectedId, sessions]);

  const focusRow = useCallback(
    (index: number) => {
      const clamped = Math.max(0, Math.min(index, sessions.length - 1));
      setFocusIndex(clamped);
      const list = listRef.current;
      if (!list) return;
      const node = list.children[clamped] as HTMLElement | undefined;
      if (node) {
        node.tabIndex = 0;
        node.focus({ preventScroll: true });
        node.scrollIntoView({ block: "nearest" });
      }
    },
    [sessions.length]
  );

  const deleteSession = useCallback(
    async (index: number) => {
      const session = sessions[index];
      if (!session || deleting) return;
      setDeleting(true);
      try {
        await api.sessions.delete(session.id);
        if (selectedId === session.id) onSelect(null);
        await refresh();
        setFocusIndex((prev) => Math.min(prev, Math.max(0, sessions.length - 2)));
        liveRegionPush(`Session ${session.id} deleted`);
      } catch (error) {
        console.error(error);
        liveRegionPush(`Could not delete session ${session.id}`);
      } finally {
        setDeleting(false);
      }
    },
    [sessions, deleting, selectedId, onSelect, refresh]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLUListElement>) => {
      // Derive the focused row from actual DOM focus. focusin does not fire
      // in an unfocused window (e.g. background/CDP), so the tracked
      // focusIndex can lag; document.activeElement is always correct here.
      const list = listRef.current;
      const active = list
        ? [...list.children].indexOf(document.activeElement as HTMLElement)
        : -1;
      const idx = active >= 0 ? active : focusIndex;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          focusRow(idx + 1);
          break;
        case "ArrowUp":
          event.preventDefault();
          focusRow(idx - 1);
          break;
        case "Home":
          event.preventDefault();
          focusRow(0);
          break;
        case "End":
          event.preventDefault();
          focusRow(sessions.length - 1);
          break;
        case "Enter":
        case " ": {
          event.preventDefault();
          const session = sessions[idx];
          if (session) onSelect(session.id);
          break;
        }
        case "Backspace":
        case "Delete": {
          // remove the focused session from the list (and the storage behind it)
          event.preventDefault();
          void deleteSession(idx);
          break;
        }
      }
    },
    [focusIndex, focusRow, sessions, onSelect, deleteSession]
  );

  const create = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    try {
      // The saved default model / thinking level are applied by the runtime.
      const id = await api.sessions.create({});
      await refresh();
      onSelect(id);
    } catch (error) {
      console.error(error);
    } finally {
      setCreating(false);
    }
  }, [creating, onSelect, refresh]);

  return (
    <nav className="sidebar" aria-label="Sessions">
      <div className="sidebar-header">
        <h1>Electrocode</h1>
        <span className="badge" title="pi-durable runtime">
          durable
        </span>
      </div>
      <ul
        className="sessions"
        ref={listRef}
        role="listbox"
        aria-label="Sessions (Backspace to delete the focused session)"
        onKeyDown={onKeyDown}
      >
        {sessions.map((session, index) => (
          <SessionRow
            key={session.id}
            session={session}
            selected={session.id === selectedId}
            focused={index === focusIndex}
            onEnter={() => onSelect(session.id)}
            onFocusRow={() => focusRow(index)}
          />
        ))}
        {sessions.length === 0 && (
          <li className="session" style={{ color: "var(--text-faint)" }}>
            No sessions yet
          </li>
        )}
      </ul>
      <div className="sidebar-footer">
        <button className="primary" disabled={creating} onClick={() => void create()}>
          {creating ? "Creating…" : "New session"}
        </button>
        <button onClick={onOpenSettings} title="Default model, thinking level, and providers">
          Settings
        </button>
      </div>
    </nav>
  );
}

function SessionRow({
  session,
  selected,
  focused,
  onEnter,
  onFocusRow
}: {
  session: SessionInfo;
  selected: boolean;
  focused: boolean;
  onEnter: () => void;
  onFocusRow: () => void;
}): React.JSX.Element {
  return (
    <li
      className="session"
      role="option"
      aria-selected={selected}
      aria-current={selected}
      tabIndex={focused ? 0 : -1}
      onClick={onEnter}
      onFocus={onFocusRow}
      title={session.title}
    >
      <div className="session-title">{session.title}</div>
      <div className="session-meta">
        <span>session {session.id}</span>
        {session.busy && <span className="badge busy">working</span>}
        {session.model && (
          <span className="badge" title={session.model.provider}>
            {session.model.modelId}
          </span>
        )}
      </div>
    </li>
  );
}
