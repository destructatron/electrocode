import { app } from "electron";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Harness,
  createRegistry,
  LiveDoc,
  AgentDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationView,
  type EntryRecord,
  type ModelRef
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { createWebTools } from "./web-tools.js";
import { createImageProcessor } from "./image-processor.js";
import { createSubagentExtension } from "./subagent.js";
import { createSkillsExtension, detectSkills } from "./skills.js";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { detectToolPath } from "./tool-path.js";
import {
  createProvider,
  InMemoryCredentialStore,
  type Model,
  type Provider,
  type Api,
  type Credential,
  type AuthInteraction,
  type AuthEvent,
  type AuthPrompt,
  type AuthType
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelsStore } from "@earendil-works/pi-ai";
import { createFileModelsStore } from "./models-store.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { deleteConversationRows } from "./db.js";
import { createAgentsMdExtension, detectAgentsMd } from "./agents-md.js";
import {
  applyPatch,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings
} from "./settings.js";
import {
  customProvider,
  piProvider,
  type StoredCustomProvider
} from "./provider-build.js";
import {
  LayeredCredentialStore,
  piDir,
  readPiAuthJson,
  readPiModelsJson,
  type PiCustomProviderDef
} from "./pi-config.js";
import type {
  AgentConfigChange,
  AgentsMdStatus,
  AppSettings,
  ChatViewState,
  CustomProviderInput,
  CustomProviderPatch,
  EntryPage,
  EntryView,
  LoginEvent,
  LoginPrompt,
  ProviderInfo,
  ProviderRefreshResult,
  SessionInfo,
  SettingsPatch,
  SkillsStatus
} from "@shared/ipc.js";

const ctx = BACKGROUND_CONTEXT;

function customProvidersPath(): string {
  return join(app.getPath("userData"), "providers.json");
}

function loadCustomProviders(): StoredCustomProvider[] {
  try {
    const parsed = JSON.parse(readFileSync(customProvidersPath(), "utf8"));
    return Array.isArray(parsed) ? (parsed as StoredCustomProvider[]) : [];
  } catch {
    return [];
  }
}

function saveCustomProviders(providers: StoredCustomProvider[]): void {
  mkdirSync(app.getPath("userData"), { recursive: true });
  writeFileSync(customProvidersPath(), JSON.stringify(providers, null, 2));
}

function appAuthPath(): string {
  return join(app.getPath("userData"), "credentials.json");
}

/** The durable session database (pi-durable's default sqlite schema). */
function sessionsDbPath(): string {
  return join(app.getPath("userData"), "electrocode.sqlite");
}

/** In-memory credential store persisted to a JSON file (app-level keys). */
class FileCredentialStore extends InMemoryCredentialStore {
  private filePath: string;

  constructor(filePath: string) {
    super();
    this.filePath = filePath;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      for (const [providerId, credential] of Object.entries(parsed)) {
        if (credential && typeof credential === "object" && "type" in credential) {
          void this.modify(providerId, () => Promise.resolve(credential as Credential));
        }
      }
    } catch {
      /* first launch */
    }
  }

  private persist(): void {
    void (async () => {
      const all: Record<string, unknown> = {};
      for (const info of await this.list()) {
        const credential = await this.read(info.providerId);
        if (credential) all[info.providerId] = credential;
      }
      writeFileSync(this.filePath, JSON.stringify(all, null, 2), { mode: 0o600 });
    })();
  }

  override async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>
  ): Promise<Credential | undefined> {
    const result = await super.modify(providerId, fn);
    this.persist();
    return result;
  }

  override async delete(providerId: string): Promise<void> {
    await super.delete(providerId);
    this.persist();
  }
}

export type ChatUpdateListener = (state: ChatViewState) => void;

/** Owns the pi-durable Harness: sessions, chats, providers. */
export class Runtime {
  private harness!: Awaited<ReturnType<typeof Harness.open>>;
  private models!: ReturnType<typeof builtinModels>;
  private modelsStore!: ModelsStore;
  private credentials!: LayeredCredentialStore;
  private registry = createRegistry();
  private watchStop: (() => Promise<void>) | null = null;
  private watchedId: number | null = null;
  private readonly deletedIds = new Set<number>();
  private listeners = new Set<ChatUpdateListener>();
  private loginListeners = new Set<(event: LoginEvent) => void>();
  private activeLogin: {
    controller: AbortController;
    pending: Map<string, (value: string) => void>;
  } | null = null;
  private customProviders!: StoredCustomProvider[];
  private settings: AppSettings = DEFAULT_SETTINGS;

  async init(): Promise<void> {
    const dataDir = app.getPath("userData");
    mkdirSync(dataDir, { recursive: true });

    // App-wide defaults (model, thinking level) — loaded on startup so new
    // sessions pick them up; settings.json lives next to the session db.
    this.settings = loadSettings(dataDir);

    this.credentials = new LayeredCredentialStore(
      new FileCredentialStore(appAuthPath()),
      readPiAuthJson()
    );
    // Fetched model lists are persisted (model-catalog.json) so dynamic
    // providers keep their models across restarts.
    this.modelsStore = createFileModelsStore(join(dataDir, "model-catalog.json"));
    this.models = builtinModels({
      credentials: this.credentials,
      modelsStore: this.modelsStore
    });

    // `read` needs an image processor to shrink and convert images outside the
    // provider limits; without one, a large screenshot or a BMP is unreadable.
    const images = await createImageProcessor();
    this.registry.install(createCodingTools(images ? { images } : {}));
    // Web search + fetch. The search backend is provider-pluggable (settings
    // `webSearchProvider`, default DuckDuckGo — no key needed); keyed services
    // (tavily/firecrawl) register in web-tools.ts and select through settings.
    this.registry.install(
      createWebTools({ provider: this.settings.webSearchProvider ?? undefined })
    );
    this.registry.install(createSubagentExtension());
    // Advertise Agent Skills (~/.agents/skills + per-project .agents/skills):
    // name/description/path only; the model reads a SKILL.md to activate one.
    this.registry.install(createSkillsExtension());
    // Inject each session's AGENTS.md (walked up from its working directory)
    // into the system prompt; re-read on every request, so edits are live.
    this.registry.install(createAgentsMdExtension());

    // pi's own custom providers from ~/.pi/agent/models.json.
    for (const [id, def] of Object.entries(readPiModelsJson())) {
      if (this.models.getProvider(id)) continue;
      try {
        this.models.setProvider(piProvider(this.credentials, def));
      } catch (error) {
        console.error(`[electrocode] could not load pi provider ${id}`, error);
      }
    }

    this.customProviders = loadCustomProviders();
    for (const def of this.customProviders) this.models.setProvider(customProvider(this.credentials, def));

    // Restore the cached model lists offline (no network) so the model menu
    // is populated at startup; the user's refresh re-fetches live.
    const restored = await this.models.refresh({ allowNetwork: false });
    for (const [id, error] of restored.errors) {
      console.error(`[electrocode] model catalog restore failed for ${id}`, error);
    }

    const storage = await openNodeSqliteStorage(join(dataDir, "electrocode.sqlite"));
    // Commands need the user's tool PATH, not the one a desktop-launched app
    // inherits from launchd — that one has no Homebrew in it, so the model has
    // to go hunting for `node` with a full path every time.
    const toolPath = await detectToolPath();
    if (toolPath.warning) {
      console.error(`[electrocode] command PATH is the fallback, not the shell's: ${toolPath.warning}`);
    }
    const shellEnv = toolPath.path ? { PATH: toolPath.path } : undefined;
    this.harness = await Harness.open(
      storage,
      {
        models: this.models,
        registry: this.registry,
        env: ({ cwd }) =>
          new NodeExecutionEnv({
            cwd: cwd ?? process.cwd(),
            ...(shellEnv ? { shellEnv } : {})
          }),
        settings: {
          progress: { partialIntervalMs: 100, outputIntervalMs: 100 },
          afterFailedRun: "keep"
        }
      },
      ctx
    );
    this.harness.resume();

    this.harness.closed.then((end) => {
      if (end.kind === "failed") console.error("[electrocode] session failed:", end.error);
    });
  }

  async close(): Promise<void> {
    if (this.watchStop) {
      await this.watchStop();
      this.watchStop = null;
    }
    await this.harness.close(ctx);
  }

  /** Re-read pi's auth.json so keys configured in the pi CLI are picked up. */
  refreshPiAuth(): void {
    this.credentials.refreshPi(readPiAuthJson());
  }

  onChatUpdate(listener: ChatUpdateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onLoginEvent(listener: (event: LoginEvent) => void): () => void {
    this.loginListeners.add(listener);
    return () => this.loginListeners.delete(listener);
  }

  private loginEmit(event: LoginEvent): void {
    for (const listener of this.loginListeners) {
      try {
        listener(event);
      } catch {
        /* renderer gone */
      }
    }
  }

  private emit(state: ChatViewState): void {
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (error) {
        console.error("[electrocode] chat update listener failed", error);
      }
    }
  }

  // ── settings ──────────────────────────────────────────────────────────

  getSettings(): AppSettings {
    return this.settings;
  }

  setSettings(patch: SettingsPatch): AppSettings {
    const dataDir = app.getPath("userData");
    this.settings = saveSettings(dataDir, applyPatch(this.settings, patch));
    return this.settings;
  }

  /** Which AGENTS.md apply to a working directory (for the session UI badge). */
  agentsMdStatus(cwd: string | null): AgentsMdStatus {
    return detectAgentsMd(cwd ?? undefined);
  }

  /** Which skills are advertised for a working directory (badge + failures). */
  skillsStatus(cwd: string | null): SkillsStatus {
    return detectSkills(cwd ?? undefined);
  }

  // ── sessions ──────────────────────────────────────────────────────────

  async listSessions(): Promise<SessionInfo[]> {
    const { items } = await this.harness.commit(
      (tx) => tx.scanConversations({}, 200, undefined),
      ctx
    );
    const infos: SessionInfo[] = [];
    for (const record of items) {
      // Subagent sessions are task-owned children: hidden here (a long run
      // would bury the user under them) and opened from the tool card in
      // the session that launched them.
      if (record.owner) continue;
      const conversation = await this.harness.conversation(record.id, ctx);
      if (!conversation) continue;
      const [live, agent] = await Promise.all([
        this.harness.snapshot(LiveDoc, record.id, ctx),
        this.harness.snapshot(AgentDoc, record.id, ctx)
      ]);
      let updatedAt: number | null = null;
      let title = "New session";
      try {
        const newest = await conversation.entries({ order: "descending" }, 1, undefined, ctx);
        if (newest.items[0]) updatedAt = Number(newest.items[0].id);
        const oldest = await conversation.entries({ order: "ascending" }, 100, undefined, ctx);
        const firstUser = oldest.items.find(
          (e) => e.kind === "pi.user" && e.model?.[0]?.role === "user"
        );
        if (firstUser) {
          const content = (firstUser.model![0] as { content: unknown }).content;
          const text = typeof content === "string" ? content : jsonText(content);
          if (text) title = text.length > 60 ? `${text.slice(0, 57)}…` : text;
        }
      } catch (error) {
        console.error("[electrocode] session metadata failed", error);
      }
      infos.push({
        id: Number(record.id),
        title,
        createdAt: Number(record.id),
        updatedAt,
        busy: live?.run !== undefined,
        model: agent?.model as ModelRef | undefined,
        cwd: agent?.cwd
      });
    }
    infos.sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
    return infos;
  }

  /**
   * Create a session. The saved defaults (model, thinking level) apply when
   * the caller does not override them; per-session changes still override
   * the defaults afterwards via configure().
   */
  async createSession(options: { model?: ModelRef; cwd?: string }): Promise<number> {
    const agent: {
      model?: ModelRef;
      thinkingLevel?: AppSettings["thinkingLevel"];
      cwd?: string;
    } = {};
    const model = options.model ?? this.settings.model;
    if (model) agent.model = model;
    if (this.settings.thinkingLevel) agent.thinkingLevel = this.settings.thinkingLevel;
    if (options.cwd) agent.cwd = options.cwd;
    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent
      },
      ctx
    );
    return Number(conversation.id);
  }

  /**
   * Delete a session for good: stop any watch, abort any running turn (and
   * the subagent subtree — task-owned conversations live in the ownership
   * scope, so aborting the parent tears its children down), then remove the
   * conversation, its subagent children, and all of their entries, tasks,
   * submissions, and documents from the durable database.
   */
  async deleteSession(id: number): Promise<void> {
    if (id === Number(ROOT_CONVERSATION_ID)) throw new Error("The root session cannot be deleted");
    if (this.watchedId === id) await this.closeWatch();
    this.deletedIds.add(id);
    let hadRun = false;
    const childIds: number[] = [];
    try {
      const conversation = await this.harness.conversation(id as never, ctx);
      if (conversation) {
        const live = await this.harness.snapshot(LiveDoc, id as never, ctx);
        hadRun = live?.run !== undefined;
        await conversation.abort(ctx);
        const { items } = await this.harness.commit(
          (tx) => tx.scanConversations({ ownerConversationId: id as never }, 200, undefined),
          ctx
        );
        for (const child of items) childIds.push(Number(child.id));
      }
    } catch {
      /* already gone — still delete the rows */
    }
    // Give the scheduler a moment to settle the aborted run before its rows go.
    if (hadRun) await new Promise((resolve) => setTimeout(resolve, 500));
    for (const childId of childIds) {
      this.deletedIds.add(childId);
      deleteConversationRows(sessionsDbPath(), childId);
    }
    deleteConversationRows(sessionsDbPath(), id);
  }

  async openSession(id: number): Promise<ChatViewState> {
    if (this.watchStop) {
      await this.watchStop();
      this.watchStop = null;
    }
    this.watchedId = id;
    const conversation = await this.acquire(id);
    const watch = await conversation.watch(ctx);
    const initial = watch.value;
    this.watchStop = async () => {
      await watch.stop();
    };
    watch.closed.then((end) => {
      if (this.watchStop) {
        this.watchStop = null;
        if (end.kind === "failed") {
          console.error("[electrocode] watch ended: session failed");
        }
      }
    });
    watch.start(async (call) => {
      if (call.kind === "value") this.emit(viewToState(call.value));
    });
    return viewToState(initial);
  }

  async closeWatch(): Promise<void> {
    if (this.watchStop) {
      await this.watchStop();
      this.watchStop = null;
      this.watchedId = null;
    }
  }

  // ── chat ──────────────────────────────────────────────────────────────

  private async acquire(id: number): Promise<Conversation> {
    // The Session caches point reads of conversation records, so a row
    // deleted behind its back (raw SQL in deleteSession) can stay readable
    // from the cache until evicted; refuse ids this process deleted.
    if (this.deletedIds.has(id)) throw new Error(`No such session: ${id}`);
    const conversation = await this.harness.conversation(id as never, ctx);
    if (!conversation) throw new Error(`No such session: ${id}`);
    return conversation;
  }

  async entries(id: number, cursor: unknown): Promise<EntryPage> {
    const conversation = await this.acquire(id);
    const page = await conversation.entries(
      { order: "descending" },
      50,
      (cursor as never) ?? undefined,
      ctx
    );
    return {
      entries: page.items.map(toEntryView),
      nextCursor: page.next ?? null,
      total: page.items.length
    };
  }
  async send(id: number, text: string, whenBusy?: "steer" | "followUp"): Promise<void> {
    const conversation = await this.acquire(id);
    const draft: Parameters<Conversation["submit"]>[0] = { type: "input", content: text };
    if (whenBusy) (draft as { whenBusy?: string }).whenBusy = whenBusy;
    await conversation.submit(draft, ctx);
  }

  async stop(id: number): Promise<void> {
    const conversation = await this.acquire(id);
    await conversation.abort(ctx);
  }

  async reset(id: number, handoff?: string): Promise<void> {
    const conversation = await this.acquire(id);
    await conversation.reset(handoff, ctx);
  }

  async configure(id: number, change: AgentConfigChange): Promise<void> {
    this.refreshPiAuth();
    const conversation = await this.acquire(id);
    const durableChange: { model?: ModelRef | null; thinkingLevel?: unknown; cwd?: string | null } = {};
    if (change.model !== undefined) durableChange.model = change.model;
    if (change.thinkingLevel !== undefined) durableChange.thinkingLevel = change.thinkingLevel;
    if (change.cwd !== undefined) durableChange.cwd = change.cwd;
    if (change.instructions !== undefined) {
      (durableChange as { instructions?: string | null }).instructions = change.instructions;
    }
    await conversation.configure(durableChange as never, ctx);
  }

  // ── providers ─────────────────────────────────────────────────────────

  async listProviders(): Promise<ProviderInfo[]> {
    this.refreshPiAuth();
    const out: ProviderInfo[] = [];
    for (const provider of this.models.getProviders()) {
      let configured = false;
      let authSource: string | undefined;
      let type: "api_key" | "oauth" | undefined;
      try {
        const auth = await this.models.getAuth(provider.id);
        if (auth) {
          configured = true;
          authSource = auth.source;
        } else {
          const check = await this.models.checkAuth(provider.id);
          if (check) {
            configured = true;
            authSource = check.source;
            type = check.type;
          }
        }
      } catch {
        configured = false;
      }
      const customDef = this.customProviders.find((p) => p.id === provider.id);
      const origin = customDef
        ? "custom"
        : readPiModelsJson()[provider.id]
          ? "pi"
          : "builtin";
      out.push({
        id: provider.id,
        name: provider.name,
        baseUrl: provider.baseUrl,
        origin,
        configured,
        authSource,
        reasoning: customDef ? customDef.reasoning ?? false : undefined,
        loginAvailable: Boolean(provider.auth.oauth) || Boolean((provider.auth.apiKey as { login?: unknown } | undefined)?.login),
        dynamic: Boolean(provider.refreshModels),
        models: provider
          .getModels()
          .filter((m) => !m.type || m.type === "chat")
          .map((m) => ({
            provider: provider.id,
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
            reasoning: m.reasoning,
            input: (m as { input?: string[] }).input ?? ["text"]
          }))
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async refreshProviders(): Promise<ProviderRefreshResult> {
    const result = await this.models.refresh();
    const errors: Record<string, string> = {};
    for (const [id, error] of result.errors) {
      errors[id] = error.message;
      console.error(`[electrocode] model refresh failed for ${id}`, error);
    }
    return { providers: await this.listProviders(), errors };
  }

  async setProviderKey(providerId: string, key: string): Promise<void> {
    await this.credentials.modify(providerId, () =>
      Promise.resolve({ type: "api_key" as const, key })
    );
  }

  async logoutProvider(providerId: string): Promise<void> {
    await this.models.logout(providerId);
  }

  /**
   * Run a provider login flow. Prompts and OAuth events are relayed to the
   * renderer; the renderer answers them through loginAnswer().
   */
  async login(providerId: string, type: AuthType): Promise<void> {
    if (this.activeLogin) throw new Error("A login is already in progress.");
    const controller = new AbortController();
    const pending = new Map<string, (value: string) => void>();
    let nextPrompt = 0;
    this.activeLogin = { controller, pending };

    const interaction: AuthInteraction = {
      signal: controller.signal,
      prompt: (prompt: AuthPrompt) => {
        const promptId = `p${nextPrompt++}`;
        const wire: LoginPrompt =
          prompt.type === "select"
            ? {
                promptId,
                type: "select",
                message: prompt.message,
                options: prompt.options.map((o) => ({
                  id: o.id,
                  label: o.label,
                  description: o.description
                }))
              }
            : {
                promptId,
                type: prompt.type === "manual_code" ? "manual_code" : prompt.type === "secret" ? "secret" : "text",
                message: prompt.message,
                placeholder: prompt.placeholder
              };
        return new Promise<string>((resolve, reject) => {
          pending.set(promptId, resolve);
          this.loginEmit({ kind: "prompt", prompt: wire });
          controller.signal.addEventListener(
            "abort",
            () => {
              if (pending.has(promptId)) {
                pending.delete(promptId);
                reject(new Error("Login cancelled"));
              }
            },
            { once: true }
          );
        });
      },
      notify: (event: AuthEvent) => {
        switch (event.type) {
          case "info":
            this.loginEmit({
              kind: "info",
              message: event.message,
              links: event.links?.map((link) => ({ url: link.url, label: link.label }))
            });
            break;
          case "auth_url":
            this.loginEmit({ kind: "auth_url", url: event.url, instructions: event.instructions });
            break;
          case "device_code":
            this.loginEmit({
              kind: "device_code",
              userCode: event.userCode,
              verificationUri: event.verificationUri,
              intervalSeconds: event.intervalSeconds,
              expiresInSeconds: event.expiresInSeconds
            });
            break;
          case "progress":
            this.loginEmit({ kind: "info", message: event.message });
            break;
        }
      }
    };

    try {
      await this.models.login(providerId, type, interaction);
      this.loginEmit({ kind: "done", ok: true });
    } catch (error) {
      this.loginEmit({
        kind: "done",
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      });
    } finally {
      for (const resolve of pending.values()) resolve("__cancelled__");
      pending.clear();
      this.activeLogin = null;
    }
  }

  loginAnswer(promptId: string, value: string): void {
    const resolve = this.activeLogin?.pending.get(promptId);
    if (resolve) {
      this.activeLogin?.pending.delete(promptId);
      resolve(value);
    }
  }

  cancelLogin(): void {
    this.activeLogin?.controller.abort();
  }

  async addCustomProvider(input: CustomProviderInput): Promise<ProviderInfo[]> {
    if (input.id.includes(":") || this.models.getProvider(input.id)) {
      throw new Error(`Provider id "${input.id}" is not available`);
    }
    if (input.apiKey) {
      await this.credentials.modify(input.id, () =>
        Promise.resolve({ type: "api_key" as const, key: input.apiKey })
      );
    }
    this.customProviders = this.customProviders.filter((p) => p.id !== input.id);
    this.customProviders.push(input);
    saveCustomProviders(this.customProviders);
    this.models.setProvider(customProvider(this.credentials, input));
    return this.listProviders();
  }

  async removeCustomProvider(id: string): Promise<ProviderInfo[]> {
    this.customProviders = this.customProviders.filter((p) => p.id !== id);
    saveCustomProviders(this.customProviders);
    this.models.deleteProvider(id);
    await this.modelsStore.delete(id);
    return this.listProviders();
  }

  /**
   * Update a stored custom provider in place (name, base URL, reasoning
   * flag, …) and re-fetch its model list so the change is live in the
   * registry and the persisted catalog. When the endpoint is unreachable the
   * cached list is restored instead and the error is logged.
   */
  async patchCustomProvider(id: string, patch: CustomProviderPatch): Promise<ProviderInfo[]> {
    const existing = this.customProviders.find((p) => p.id === id);
    if (!existing) throw new Error(`Provider "${id}" is not a custom provider`);
    const updated = { ...existing, ...patch, id };
    this.customProviders = this.customProviders.map((p) => (p.id === id ? updated : p));
    saveCustomProviders(this.customProviders);
    this.models.setProvider(customProvider(this.credentials, updated));
    const result = await this.models.refresh({ providers: [id] });
    for (const [providerId, error] of result.errors) {
      if (providerId === id) console.error(`[electrocode] provider refresh failed for ${id}`, error);
    }
    return this.listProviders();
  }
}

function jsonText(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => jsonText(v)).join(" ").trim();
  if (value && typeof value === "object") {
    const block = value as { text?: unknown; type?: unknown };
    if (typeof block.text === "string") return block.text;
  }
  return "";
}

export function toEntryView(entry: EntryRecord): EntryView {
  return {
    id: Number(entry.id),
    kind: entry.kind,
    data: entry.data,
    head: entry.head !== undefined ? Number(entry.head) : undefined,
    model: (entry.model ?? []).map((message) => message as never)
  };
}

export function viewToState(view: ConversationView): ChatViewState {
  const docs = view.docs ?? {};
  const live = docs["pi.live"] as ChatViewState["live"] | undefined;
  const agent = docs["pi.agent"] as { model?: ModelRef; thinkingLevel?: string; cwd?: string } | undefined;
  const inbox = docs["pi.inbox"] as { queued?: unknown[] } | undefined;
  return {
    conversation: { id: Number(view.conversation.id) },
    /** Set when this session is a subagent: the session that launched it. */
    parent: view.conversation.owner ? Number(view.conversation.owner.conversationId) : undefined,
    entries: view.entries.map(toEntryView),
    live: live as ChatViewState["live"],
    inbox: inbox ? { queued: Array.isArray(inbox.queued) ? inbox.queued.length : 0 } : undefined,
    usage: docs["pi.usage"],
    agent: agent as ChatViewState["agent"]
  };
}

