import { useEffect, useState } from "react";
import { api } from "./api.js";
import { useProviders } from "./hooks.js";
import { publishAnnouncements, publishNotifyOnTurnComplete } from "./settings-bus.js";
import { ANNOUNCEMENT_EVENTS } from "@shared/ipc.js";
import type {
  AnnouncementEventId,
  AppSettings,
  LoginPrompt,
  ModelRef,
  ProviderInfo,
  ProviderRefreshResult,
  SettingsPatch,
  ThinkingLevel
} from "@shared/ipc.js";

export function LoginDialog({ provider, onClose }: { provider: ProviderInfo; onClose: () => void }): React.JSX.Element {
  const [events, setEvents] = useState<{ kind: string; text?: string; url?: string }[]>([]);
  const [prompt, setPrompt] = useState<LoginPrompt | null>(null);
  const [value, setValue] = useState("");
  const [done, setDone] = useState<{ ok: boolean; error?: string } | null>(null);

  useEffect(() => {
    const off = api.providers.onLoginEvent((event) => {
      switch (event.kind) {
        case "prompt":
          setPrompt(event.prompt);
          setValue("");
          break;
        case "info":
          setEvents((prev) => [...prev.slice(-8), { kind: "info", text: event.message }]);
          break;
        case "auth_url":
          setEvents((prev) => [
            ...prev.slice(-8),
            { kind: "auth_url", text: event.instructions, url: event.url }
          ]);
          break;
        case "device_code":
          setEvents((prev) => [
            ...prev.slice(-8),
            {
              kind: "device_code",
              text: `Open ${event.verificationUri} and enter code ${event.userCode}`
            }
          ]);
          break;
        case "done":
          setPrompt(null);
          setDone({ ok: event.ok, error: event.error });
          break;
      }
    });
    void api.providers.loginStart(provider.id, provider.loginAvailable ? "oauth" : "api_key");
    return () => {
      off();
    };
  }, [provider]);

  const answer = (): void => {
    if (prompt) api.providers.loginAnswer(prompt.promptId, value);
    setPrompt(null);
  };

  return (
    <div className="overlay" role="presentation">
      <div className="modal" role="dialog" aria-modal="true" aria-label={`Login to ${provider.name}`}>
        <div className="modal-header">
          <h2>Sign in — {provider.name}</h2>
          <button onClick={() => api.providers.loginCancel()} className="small">
            Close
          </button>
        </div>
        <div className="modal-body">
          <div className="login-box">
            {events.slice(-4).map((event, i) => (
              <div key={i}>
                {event.kind === "auth_url" && event.url ? (
                  <a className="login-link" href={event.url}>
                    {event.text || event.url}
                  </a>
                ) : (
                  <div className="login-message">{event.text}</div>
                )}
              </div>
            ))}
            {prompt && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  answer();
                }}
              >
                <p className="login-message">{prompt.message}</p>
                {prompt.type === "select" ? (
                  <select
                    autoFocus
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    aria-label={prompt.message}
                  >
                    <option value="" disabled>
                      Choose…
                    </option>
                    {prompt.options.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                        {option.description ? ` — ${option.description}` : ""}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    autoFocus
                    type={prompt.type === "secret" ? "password" : "text"}
                    value={value}
                    placeholder={prompt.placeholder}
                    onChange={(e) => setValue(e.target.value)}
                    aria-label={prompt.message}
                  />
                )}
                <div style={{ marginTop: 8 }}>
                  <button type="submit" className="primary" disabled={!value}>
                    Submit
                  </button>{" "}
                  <button type="button" onClick={() => api.providers.loginCancel()}>
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {done && (
              <div>
                {done.ok ? (
                  <div style={{ color: "var(--ok)" }}>Signed in.</div>
                ) : (
                  <div className="error-text">
                    Login failed{done.error ? `: ${done.error}` : "."}
                  </div>
                )}
                <div style={{ marginTop: 8 }}>
                  <button className="primary" onClick={onClose}>
                    Done
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function ProviderRow({
  provider,
  onChanged,
  onLogin
}: {
  provider: ProviderInfo;
  onChanged: () => void;
  onLogin: (provider: ProviderInfo) => void;
}): React.JSX.Element {
  const [editingKey, setEditingKey] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <div className="provider-row">
      <div className="provider-top">
        <span className={`status-dot ${provider.configured ? "ok" : ""}`} aria-hidden />
        <span className="provider-name">{provider.name}</span>
        <span className="badge">{provider.origin}</span>
        {provider.dynamic && <span className="badge">dynamic</span>}
        <span style={{ marginLeft: "auto" }} className="provider-sub">
          {provider.configured
            ? `configured${provider.authSource ? ` via ${provider.authSource}` : ""}`
            : "not configured"}
        </span>
      </div>
      {provider.baseUrl && (
        <div className="provider-sub">{provider.baseUrl}</div>
      )}
      <div className="provider-actions">
        {editingKey ? (
          <form
            className="key-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                await api.providers.setKey(provider.id, key);
                setEditingKey(false);
                setKey("");
                onChanged();
              } finally {
                setBusy(false);
              }
            }}
          >
            <input
              type="password"
              value={key}
              autoFocus
              placeholder="API key"
              onChange={(e) => setKey(e.target.value)}
              aria-label={`${provider.name} API key`}
            />
            <button type="submit" disabled={busy || !key.trim()}>
              Save
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingKey(false);
                setKey("");
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <>
            <button className="small" onClick={() => setEditingKey(true)}>
              {provider.configured ? "Replace key" : "Enter key…"}
            </button>
            {provider.loginAvailable && (
              <button className="small" onClick={() => onLogin(provider)}>
                Sign in…
              </button>
            )}
            {provider.configured && (
              <button
                className="small danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.providers.logout(provider.id);
                    onChanged();
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Log out
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function ProviderSettings({
  providers,
  reload,
  refreshDynamic,
  onLogin
}: {
  providers: ProviderInfo[];
  reload: () => Promise<void>;
  refreshDynamic: () => Promise<ProviderRefreshResult>;
  onLogin: (provider: ProviderInfo) => void;
}): React.JSX.Element {
  const [tab, setTab] = useState<"builtin" | "custom">("builtin");
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ id: "", name: "", baseUrl: "", apiKey: "", api: "openai-completions", reasoning: false });
  const [error, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [patchingId, setPatchingId] = useState<string | null>(null);

  const customProviders = providers.filter((p) => p.origin === "custom");
  const otherProviders = providers.filter((p) => p.origin !== "custom");

  return (
    <div>
      <p className="hint">
        Providers configured in your pi setup (~/.pi/agent/auth.json and models.json) are loaded
        automatically and are marked “pi”. Keys you enter here are stored for this app.
      </p>
      <div className="tabs" role="tablist">
        <button
          className="tab"
          role="tab"
          aria-selected={tab === "builtin"}
          onClick={() => setTab("builtin")}
        >
          Built-in & pi ({otherProviders.length})
        </button>
        <button
          className="tab"
          role="tab"
          aria-selected={tab === "custom"}
          onClick={() => setTab("custom")}
        >
          Custom endpoints ({customProviders.length})
        </button>
      </div>
      <p className="hint" style={{ display: "flex", justifyContent: "space-between" }}>
        {tab === "builtin" ? "" : (
          <button className="small" onClick={() => setAdding(true)}>
            Add custom endpoint
          </button>
        )}
        <button
          className="small"
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            try {
              const result = await refreshDynamic();
              const failed = Object.entries(result.errors);
              setRefreshError(
                failed.length
                  ? `Refresh failed for ${failed.length} provider${failed.length > 1 ? "s" : ""}: ${failed
                      .map(([id, message]) => `${id}: ${message}`)
                      .join("; ")}`
                  : null
              );
            } finally {
              setRefreshing(false);
            }
          }}
        >
          {refreshing ? "Refreshing…" : "Refresh model lists"}
        </button>
      </p>
      {refreshError && <p className="error-text">{refreshError}</p>}
      {error && <p className="error-text">{error}</p>}

      {tab === "builtin" &&
        otherProviders.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} onChanged={reload} onLogin={onLogin} />
        ))}

      {tab === "custom" && (
        <>
          {adding && (
            <form
              className="provider-row"
              style={{ display: "flex", flexDirection: "column", gap: 8 }}
              onSubmit={async (e) => {
                e.preventDefault();
                setError(null);
                try {
                  await api.providers.customAdd({
                    id: form.id,
                    name: form.name || form.id,
                    baseUrl: form.baseUrl,
                    apiKey: form.apiKey || undefined,
                    api: form.api as never,
                    reasoning: form.reasoning || undefined
                  });
                  setAdding(false);
                  setForm({ id: "", name: "", baseUrl: "", apiKey: "", api: "openai-completions", reasoning: false });
                  await reload();
                } catch (err) {
                  setError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <label className="field">
                  ID
                  <input
                    value={form.id}
                    onChange={(e) => setForm({ ...form, id: e.target.value.toLowerCase() })}
                    placeholder="my-ollama"
                    required
                  />
                </label>
                <label className="field">
                  Name
                  <input
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="Ollama"
                  />
                </label>
                <label className="field">
                  Base URL
                  <input
                    value={form.baseUrl}
                    onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                    placeholder="http://localhost:11434/v1"
                    required
                  />
                </label>
                <label className="field">
                  API
                  <select
                    value={form.api}
                    onChange={(e) => setForm({ ...form, api: e.target.value })}
                  >
                    <option value="openai-completions">OpenAI chat completions</option>
                    <option value="openai-responses">OpenAI responses</option>
                    <option value="anthropic-messages">Anthropic messages</option>
                  </select>
                </label>
              </div>
              <label className="field">
                API key (optional for local servers)
                <input
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                />
              </label>
              <label className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={form.reasoning}
                  onChange={(e) => setForm({ ...form, reasoning: e.target.checked })}
                />
                <span>Models support reasoning (thinking)</span>
              </label>
              <p className="hint">
                The model list is fetched from the endpoint’s /models route. Works with Ollama,
                vLLM, LM Studio, LiteLLM and other OpenAI-compatible servers. The reasoning flag
                lets sessions offer a thinking level for the endpoint’s models.
              </p>
              <div>
                <button type="submit" className="primary">
                  Add
                </button>{" "}
                <button type="button" onClick={() => setAdding(false)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          {customProviders.map((provider) => (
            <div className="provider-row" key={provider.id}>
              <div className="provider-top">
                <span className={`status-dot ${provider.configured ? "ok" : ""}`} aria-hidden />
                <span className="provider-name">{provider.name}</span>
                <span className="badge">custom</span>
                <span className="provider-sub" style={{ marginLeft: "auto" }}>
                  {provider.models.length} model{provider.models.length === 1 ? "" : "s"}
                </span>
              </div>
              <div className="provider-sub">{provider.baseUrl}</div>
              <div className="provider-actions">
                <button
                  className="small"
                  disabled={patchingId === provider.id}
                  aria-pressed={provider.reasoning ?? false}
                  title="Mark this endpoint's models as reasoning-capable so sessions can offer a thinking level. Re-fetches the model list."
                  onClick={async () => {
                    setPatchingId(provider.id);
                    try {
                      await api.providers.customPatch(provider.id, {
                        reasoning: !(provider.reasoning ?? false)
                      });
                      await reload();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setPatchingId(null);
                    }
                  }}
                >
                  {patchingId === provider.id
                    ? "Updating…"
                    : `Reasoning: ${provider.reasoning ? "on" : "off"}`}
                </button>
                <button
                  className="small danger"
                  onClick={async () => {
                    await api.providers.customRemove(provider.id);
                    await reload();
                  }}
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
          {customProviders.length === 0 && !adding && (
            <p className="hint">No custom endpoints yet.</p>
          )}
        </>
      )}
    </div>
  );
}

/** What each announcement reads as in the live region, for the settings UI. */
const ANNOUNCEMENT_LABELS: Record<AnnouncementEventId, string> = {
  userMessages: "Your sent messages (“You: …”)",
  assistantMessages: "Assistant replies (each response's summary)",
  assistantWorking: "The assistant starts working (“The assistant is working”)",
  assistantFinished: "The assistant finishes (“The assistant finished working”)",
  toolStarted: "Tools starting (“Running the read tool”)",
  toolResults: "Tool results (“The read tool returned: …”)",
  subagentStarted: "Subagent sessions starting",
  contextChanges: "Context summarized or reset"
};

function NotificationSettings({
  settings,
  saving,
  onChange,
  onNotifyChange
}: {
  settings: AppSettings;
  saving: boolean;
  onChange: (id: AnnouncementEventId, value: boolean) => void;
  onNotifyChange: (value: boolean) => void;
}): React.JSX.Element {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <h3>Live region (screen reader)</h3>
      <p className="hint">
        Choose which events are read out in the live region while the agent works.
        Failed tool calls, failed responses and run errors are always announced.
      </p>
      {ANNOUNCEMENT_EVENTS.map((id) => (
        <label key={id} className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="checkbox"
            checked={settings.announcements[id] !== false}
            disabled={saving}
            onChange={(e) => onChange(id, e.target.checked)}
          />
          <span>{ANNOUNCEMENT_LABELS[id]}</span>
        </label>
      ))}
      <h3>System notification</h3>
      <label className="field" style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input
          type="checkbox"
          checked={settings.notifyOnTurnComplete}
          disabled={saving}
          onChange={(e) => onNotifyChange(e.target.checked)}
        />
        <span>Notify when an agent turn finishes</span>
      </label>
      <p className="hint">
        Posts a desktop notification with a summary of the answer — but only
        while the Electrocode window is not focused, and only for the session
        you have open. Turning this off does not silence the live region.
      </p>
    </div>
  );
}

/**
 * App-wide settings: per-session defaults (model, thinking level), the
 * provider management that used to live on the session screen, and how you
 * get told when the agent finishes (live-region announcements and the OS
 * notification). Changes are persisted in the app's data dir and reloaded on
 * startup.
 */
export function SettingsPanel({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { providers, reload, refreshDynamic } = useProviders();
  const [tab, setTab] = useState<"defaults" | "providers" | "notifications">("defaults");
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [loginFor, setLoginFor] = useState<ProviderInfo | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let disposed = false;
    void api.settings.get().then((value) => {
      if (!disposed) setSettings(value);
    });
    return () => {
      disposed = true;
    };
  }, []);

  const applyChange = async (patch: SettingsPatch): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const next = await api.settings.set(patch);
      setSettings(next);
      // The announce and notify paths read the toggles synchronously from the bus.
      publishAnnouncements(next.announcements);
      publishNotifyOnTurnComplete(next.notifyOnTurnComplete);
    } catch (error) {
      console.error(error);
    } finally {
      setSaving(false);
    }
  };

  const changeModel = async (value: string): Promise<void> => {
    let model: ModelRef | null = null;
    if (value) {
      const [provider, modelId] = value.split("::");
      model = { provider, modelId };
    }
    await applyChange({ model });
  };

  const changeThinking = async (value: string): Promise<void> => {
    await applyChange({
      thinkingLevel: value === "" ? null : (value as ThinkingLevel)
    });
  };

  const changeAnnouncement = (id: AnnouncementEventId, value: boolean): void => {
    void applyChange({ announcements: { [id]: value } });
  };

  const changeNotify = (value: boolean): void => {
    void applyChange({ notifyOnTurnComplete: value });
  };

  const modelValue = settings?.model ? `${settings.model.provider}::${settings.model.modelId}` : "";
  const thinkingValue = settings?.thinkingLevel ?? "";

  return (
    <div className="overlay" role="presentation">
      <div className="modal" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="modal-header">
          <h2>Settings</h2>
          <button onClick={onClose} className="small">
            Close
          </button>
        </div>
        <div className="modal-body">
          <div className="tabs" role="tablist">
            <button
              className="tab"
              role="tab"
              aria-selected={tab === "defaults"}
              onClick={() => setTab("defaults")}
            >
              Defaults
            </button>
            <button
              className="tab"
              role="tab"
              aria-selected={tab === "providers"}
              onClick={() => setTab("providers")}
            >
              Providers
            </button>
            <button
              className="tab"
              role="tab"
              aria-selected={tab === "notifications"}
              onClick={() => setTab("notifications")}
            >
              Notifications
            </button>
          </div>

          {tab === "defaults" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p className="hint">
                New sessions start with these defaults. Each session can still change its own model
                and thinking level from the session screen.
              </p>
              <label className="field">
                Default model
                <select
                  aria-label="Default model"
                  value={modelValue}
                  disabled={!settings || saving || providers.length === 0}
                  onChange={(e) => void changeModel(e.target.value)}
                >
                  <option value="">No default — choose per session</option>
                  {providers
                    .filter((p) => p.configured)
                    .map((provider) => (
                      <optgroup key={provider.id} label={provider.name}>
                        {provider.models.map((m) => (
                          <option key={`${provider.id}::${m.id}`} value={`${provider.id}::${m.id}`}>
                            {m.name} ({m.contextWindow / 1000}k)
                          </option>
                        ))}
                      </optgroup>
                    ))}
                </select>
              </label>
              <label className="field">
                Default thinking level
                <select
                  aria-label="Default thinking level"
                  value={thinkingValue}
                  disabled={!settings || saving}
                  onChange={(e) => void changeThinking(e.target.value)}
                >
                  <option value="">No default</option>
                  <option value="off">No thinking</option>
                  <option value="minimal">Minimal</option>
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </label>
            </div>
          ) : tab === "notifications" ? (
            settings && (
              <NotificationSettings
                settings={settings}
                saving={saving}
                onChange={changeAnnouncement}
                onNotifyChange={changeNotify}
              />
            )
          ) : (
            <ProviderSettings
              providers={providers}
              reload={reload}
              refreshDynamic={refreshDynamic}
              onLogin={setLoginFor}
            />
          )}
        </div>
      </div>
      {loginFor && <LoginDialog provider={loginFor} onClose={() => setLoginFor(null)} />}
    </div>
  );
}
