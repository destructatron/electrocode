import type {
  AgentConfigChange,
  AgentsMdStatus,
  AppSettings,
  ChatViewState,
  CustomProviderInput,
  CustomProviderPatch,
  EntryPage,
  LoginEvent,
  ModelRef,
  NotificationOutcome,
  NotificationRequest,
  ProviderInfo,
  ProviderRefreshResult,
  SessionInfo,
  SettingsPatch,
  SkillsStatus
} from "./ipc.js";

/** The surface the preload script exposes on `window.electrocode`. */
export interface ElectronApi {
  sessions: {
    list(): Promise<SessionInfo[]>;
    create(options?: { model?: ModelRef; cwd?: string }): Promise<number>;
    delete(id: number): Promise<void>;
  };
  chat: {
    open(conversationId: number): Promise<ChatViewState>;
    close(): Promise<void>;
    entries(conversationId: number, cursor?: unknown): Promise<EntryPage>;
    send(conversationId: number, text: string, whenBusy?: "steer" | "followUp"): Promise<void>;
    stop(conversationId: number): Promise<void>;
    reset(conversationId: number, handoff?: string): Promise<void>;
    configure(conversationId: number, change: AgentConfigChange): Promise<void>;
    onWatch(cb: (state: ChatViewState) => void): () => void;
  };
  providers: {
    list(): Promise<ProviderInfo[]>;
    refresh(): Promise<ProviderRefreshResult>;
    setKey(providerId: string, key: string): Promise<void>;
    logout(providerId: string): Promise<void>;
    loginStart(providerId: string, type: "api_key" | "oauth"): Promise<void>;
    loginAnswer(promptId: string, value: string): void;
    loginCancel(): void;
    onLoginEvent(cb: (event: LoginEvent) => void): () => void;
    customAdd(input: CustomProviderInput): Promise<ProviderInfo[]>;
    customRemove(id: string): Promise<ProviderInfo[]>;
    customPatch(id: string, patch: CustomProviderPatch): Promise<ProviderInfo[]>;
  };
  notifications: {
    /**
     * Ask main to post an OS notification. Main decides whether it is wanted —
     * a focused window (or an unsupported platform) suppresses it — so the
     * renderer never has to peek at window state.
     */
    show(request: NotificationRequest): Promise<NotificationOutcome>;
  };
  dialog: {
    pickDir(): Promise<string | null>;
  };
  shell: {
    /** Open a link in the user's browser. Main refuses anything but web/mail. */
    openExternal(url: string): Promise<void>;
  };
  settings: {
    get(): Promise<AppSettings>;
    /** Apply a partial update; the returned value is the full new settings. */
    set(patch: SettingsPatch): Promise<AppSettings>;
  };
  agentsMd: {
    /** Which AGENTS.md exist for a working directory (null = none selected). */
    status(cwd: string | null): Promise<AgentsMdStatus>;
  };
  skills: {
    /** Skills advertised for a working directory, plus parse failures. */
    status(cwd: string | null): Promise<SkillsStatus>;
  };
}
