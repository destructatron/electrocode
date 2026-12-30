/**
 * Shared IPC contract between main and renderer.
 * Everything crosses the preload bridge as plain JSON.
 */

export type ModelRef = { provider: string; modelId: string };

export type ProviderModelInfo = {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: string[];
};

export type ProviderInfo = {
  id: string;
  name: string;
  baseUrl?: string;
  /** Where this provider came from. */
  origin: "builtin" | "pi" | "custom";
  /** Auth is configured and ready. */
  configured: boolean;
  /** Human label of the auth source: env var name, "OAuth", a file path… */
  authSource?: string;
  /** Providers with an interactive login flow (OAuth or guided key entry). */
  loginAvailable: boolean;
  /** Whether the model list can change (fetched from the endpoint). */
  dynamic: boolean;
  /** Custom providers only: the user's “models support reasoning” flag. */
  reasoning?: boolean;
  models: ProviderModelInfo[];
};

/** Result of refreshing the dynamically-fetched model lists, with any
 *  per-provider failures surfaced instead of silently showing 0 models. */
export type ProviderRefreshResult = {
  providers: ProviderInfo[];
  /** providerId → error message; empty when every refresh succeeded. */
  errors: Record<string, string>;
};

export type ProviderAuthStatus = {
  providerId: string;
  configured: boolean;
  authSource?: string;
  type?: "api_key" | "oauth";
};

export type CustomProviderInput = {
  /** Stable id, e.g. "my-ollama". Must not collide with a built-in provider. */
  id: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  /**
   * Static models; when omitted the provider fetches its list from the
   * endpoint's OpenAI-compatible /models route on refresh.
   */
  models?: CustomModelInput[];
  /** Which chat api to speak. Defaults to openai-completions. */
  api?: "openai-completions" | "openai-responses" | "anthropic-messages";
  /**
   * The endpoint's models support reasoning (thinking). Applied to fetched
   * models unless the endpoint's /models response states it per model; lets
   * the app offer a thinking level for them (the endpoint's own default
   * thinking behavior is untouched — no extra request params are sent).
   */
  reasoning?: boolean;
  /**
   * Headers sent with every request (e.g. a required Authorization override).
   */
  headers?: Record<string, string>;
};

/** The mutable subset of a custom provider (identity and key are separate). */
export type CustomProviderPatch = Partial<Omit<CustomProviderInput, "id" | "apiKey">>;

export type CustomModelInput = {
  id: string;
  name?: string;
  reasoning?: boolean;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
};

export type SessionInfo = {
  /** Durable numeric conversation id (monotonic mint order). */
  id: number;
  title: string;
  /** Monotonic creation order (the conversation id itself). */
  createdAt: number;
  /** Newest entry id seen in the session, or null when empty. */
  updatedAt: number | null;
  busy: boolean;
  model?: ModelRef;
  cwd?: string;
};

export type EntryModelMessage = {
  role: "user" | "assistant" | "toolResult" | "system";
  content: unknown;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  [key: string]: unknown;
};

export type EntryView = {
  id: number;
  kind: string;
  /** Application payload (compaction summary, reset handoff, tool details…). */
  data?: unknown;
  /** Model-facing messages contributed by this entry, if any. */
  model?: EntryModelMessage[];
  /** First entry the active context selected by this entry (compaction). */
  head?: number;
};

export type LiveToolView = {
  callId: string;
  name: string;
  status: "pending" | "running" | "done";
  output?: string;
  details?: unknown;
};

export type LiveView = {
  run?: { taskId: string; inputs: string[] };
  generation?: {
    attempt: number;
    message?: { content: unknown; stopReason?: string };
    retry?: { at: number; error: string };
  };
  tools?: LiveToolView[];
  compactions?: { taskId: string; reason: string; blocking: boolean }[];
  compactionFailure?: { taskId: string; reason: string; error: string };
  /** Last run ended without an answer: e.g. model_error, aborted, turn_limit. */
  runFailure?: { reason: string; detail?: string };
};

export type ChatViewState = {
  conversation: { id: number };
  /**
   * When this session is a subagent session: the id of the session that
   * launched it (the task-ownership edge). Absent for ordinary sessions.
   */
  parent?: number;
  /** Active window over the transcript: head marker then newest entries, oldest first. */
  entries: EntryView[];
  live?: LiveView;
  inbox?: { queued: number };
  usage?: unknown;
  agent?: { model?: ModelRef; thinkingLevel?: string; cwd?: string };
};

export type EntryPage = {
  entries: EntryView[];
  nextCursor: unknown;
  total: number;
};

export type LoginPrompt =
  | { promptId: string; type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | {
      promptId: string;
      type: "select";
      message: string;
      options: { id: string; label: string; description?: string }[];
    };

export type LoginEvent =
  | { kind: "prompt"; prompt: LoginPrompt }
  | { kind: "info"; message: string; links?: { url: string; label?: string }[] }
  | {
      kind: "auth_url";
      url: string;
      instructions?: string;
    }
  | {
      kind: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { kind: "done"; ok: boolean; error?: string };

export type NewSessionOptions = {
  model?: ModelRef;
  cwd?: string;
};

/** Thinking levels the ui offers; "off" disables reasoning. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";

/**
 * The live-region announcements a user can switch off. Failure events
 * (failed tool results, failed/truncated assistant responses, run failures)
 * are NOT in this list — they are always announced, so a setting can silence
 * chatter but never swallow an error.
 */
export const ANNOUNCEMENT_EVENTS = [
  "userMessages",
  "assistantMessages",
  "assistantWorking",
  "assistantFinished",
  "toolStarted",
  "toolResults",
  "subagentStarted",
  "contextChanges"
] as const;
export type AnnouncementEventId = (typeof ANNOUNCEMENT_EVENTS)[number];

/** Per-event live-region toggles; a missing key means on. */
export type AnnouncementSettings = Partial<Record<AnnouncementEventId, boolean>>;

/**
 * An OS notification the renderer asks main to post. The renderer only knows
 * *what* happened in a turn; main owns the window and decides whether the
 * notification is wanted (see NotificationOutcome).
 */
export type NotificationRequest = {
  title: string;
  body: string;
};

/**
 * Why main did or didn't post a notification. `focused` is the normal
 * suppression: the user is looking at the app, so the OS would only interrupt
 * them. `test-run` is a driven test instance (the marker switch), which must
 * never pop notifications on the developer's desktop.
 */
export type NotificationOutcome = "shown" | "focused" | "unsupported" | "test-run";

/** App-wide defaults, persisted to settings.json in the app's data dir. */
export type AppSettings = {
  /** Default model for new sessions; null = no default (choose per session). */
  model: ModelRef | null;
  /** Default thinking level for new sessions; null = harness default. */
  thinkingLevel: ThinkingLevel | null;
  /**
   * Web search backend for the web_search tool; null = built-in default
   * (DuckDuckGo). Must be a registered provider id (web-tools.ts) — keyed
   * providers like tavily/firecrawl register there.
   */
  webSearchProvider: string | null;
  /** Which live-region events fire; missing keys default to on. */
  announcements: AnnouncementSettings;
  /**
   * Post an OS notification when an agent turn ends — but only while the app's
   * window is not focused. This is separate from the announcement toggles:
   * those are the screen-reader live region, this is the desktop notification
   * center for when you are not looking at the app.
   */
  notifyOnTurnComplete: boolean;
};

export type SettingsPatch = Omit<Partial<AppSettings>, "announcements"> & {
  /** Per-event toggles; merged over the current values (absent keys unchanged). */
  announcements?: AnnouncementSettings;
};

export type ChatSendOptions = {
  conversationId: string;
  text: string;
  /** steer = interrupt with new instruction; followUp (default) = queue after. */
  whenBusy?: "steer" | "followUp";
};

export type AgentConfigChange = {
  model?: ModelRef | null;
  thinkingLevel?: ThinkingLevel | null;
  cwd?: string | null;
  instructions?: string | null;
};

/** Which AGENTS.md exist for a working directory — for the session UI. */
export type AgentsMdStatus = {
  /** Project files found walking up from the cwd, closest first. */
  project: string[];
  /** The user-global ~/.agents/AGENTS.md, when it exists. */
  global: string | null;
};

/** Skills advertised for a working directory — for the session UI badge. */
export type SkillsStatus = {
  /** Skills that parsed and are listed in the system prompt. */
  count: number;
  /** Skill folders with a SKILL.md that failed to parse, with the reason. */
  failed: { dir: string; reason: string }[];
};

export const ipc = {
  // sessions
  sessionsList: "electrocode:sessions:list",
  sessionsCreate: "electrocode:sessions:create",
  sessionsDelete: "electrocode:sessions:delete",
  // chat
  chatOpen: "electrocode:chat:open",
  chatClose: "electrocode:chat:close",
  chatEntries: "electrocode:chat:entries",
  chatSend: "electrocode:chat:send",
  chatStop: "electrocode:chat:stop",
  chatReset: "electrocode:chat:reset",
  chatConfigure: "electrocode:chat:configure",
  chatWatchEvent: "electrocode:chat:watch",
  // providers
  providersList: "electrocode:providers:list",
  providersRefresh: "electrocode:providers:refresh",
  providersSetKey: "electrocode:providers:set-key",
  providersLoginStart: "electrocode:providers:login:start",
  providersLoginAnswer: "electrocode:providers:login:answer",
  providersLoginCancel: "electrocode:providers:login:cancel",
  providersLoginEvent: "electrocode:providers:login:event",
  providersLogout: "electrocode:providers:logout",
  providersCustomAdd: "electrocode:providers:custom:add",
  providersCustomRemove: "electrocode:providers:custom:remove",
  providersCustomPatch: "electrocode:providers:custom:patch",
  // settings
  settingsGet: "electrocode:settings:get",
  settingsSet: "electrocode:settings:set",
  // agents.md
  agentsMdStatus: "electrocode:agents-md:status",
  // skills
  skillsStatus: "electrocode:skills:status",
  // notifications
  notificationsShow: "electrocode:notifications:show",
  // misc
  dialogPickDir: "electrocode:dialog:pick-dir",
  shellOpenExternal: "electrocode:shell:open-external",
} as const;
