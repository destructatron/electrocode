# AGENTS.md

Guidance for AI coding agents working in this repository.

## What this is

**Electrocode** is a graphical coding harness for AI: an Electron + React +
TypeScript desktop app on top of `@earendil-works/pi-durable` (the durable
agent runtime from the team behind the [Pi coding agent](https://pi.dev)).
Every model turn, tool call, and message is committed to a local SQLite
database (`pi-durable` storage) before it is shown, so sessions survive
crashes.

## Commands

```bash
npm install
npm run dev            # electron-vite dev with HMR
npm run build          # production bundles -> out/{main,preload,renderer}
npm start              # run the built app (electron-vite preview)
npm run typecheck      # tsc --noEmit for both tsconfigs (node + web)
npm test               # builds, then runs the full vitest suite
npm run test:watch     # vitest watch mode (no rebuild per run)
```

`npm test` has a `pretest` that rebuilds the app — the UI tests drive the
*built* bundle, so always rebuild after renderer changes.

## Layout

```
src/main/        Electron main process
  index.ts         bootstrap, IPC registration, login relay
  runtime.ts       Runtime: pi-durable Harness, sessions, chat, providers
  pi-config.ts     reads ~/.pi/agent/{models.json,auth.json}, LayeredCredentialStore
  db.ts            raw-SQL session deletion (electron-free module)
  agents-md.ts     AGENTS.md discovery + system-prompt section (electron-free)
  settings.ts      app-wide defaults: load/save/normalize settings.json — default
                   model, thinking level, web search provider, the live-region
                   announcement toggles, and the turn-complete notification toggle
                   (electron-free)
  notifications.ts when a finished turn earns a desktop notification: a focused
                   window suppresses it, a test run never posts (electron-free;
                   index.ts supplies focus/support and does the posting)
  provider-build.ts shared provider construction (runtime + test helpers, electron-free); custom providers normalize their base URL (OpenAI-family gets /v1), fetch /models on refresh, keyless providers resolve as configured, and the user's per-provider reasoning flag applies to fetched models (an explicit /models response statement wins), and `ASSUMED_MAX_TOKENS` (32768) is the output cap for models whose `/models` response states none — `max_model_len` is only ever the context window
  models-store.ts  file-backed ModelsStore for fetched model lists (model-catalog.json, electron-free)
  external-url.ts  scheme allowlist for links handed to the OS browser (electron-free)
  model-capabilities.ts  input modalities + chat/not-chat read off a /models entry
                   (endpoint-stated only, default text; electron-free)
  image-processor.ts  pi-durable's Photon image processor for the `read` tool
  tool-path.ts     the PATH model commands run with: login+interactive shell
                   capture, curated floor, `ELECTROCODE_PATH` override (electron-free)
  web-tools.ts     web_search + web_fetch tools; pluggable WebSearchProvider
                   registry (duckduckgo default), HTML→text, truncation (electron-free)
  subagent.ts      the subagent tool: task-owned child conversations, follow-ups
                   by session id (pi-durable's "Abort and Subagents" pattern)
                   (electron-free)
  skills.ts        Agent Skills discovery (.agents/skills) + advertised "skills"
                   system-prompt section; parse failures surface via the
                   skills.status IPC → the header badge (electron-free)
src/preload/     contextBridge -> window.electrocode (the ElectronApi)
src/renderer/    React UI: App, Sidebar, ChatView, MessageItem, Markdown,
                 SettingsPanel (defaults + providers + notifications, incl. the
                 login dialog), providers-bus.ts (shared provider list: every
                 useProviders() subscriber sees one list, so a settings refresh
                 updates the session model menu without a restart),
                 settings-bus.ts (shared announcement + notification toggles: the
                 announce/notify paths read them synchronously, so the settings
                 panel just publishes), notify.ts (the turn-complete
                 notification's wording, from the same summarizers as the
                 live region)
src/shared/      ipc.ts (channel names + wire types), api.ts (ElectronApi)
test/            vitest: unit (announce, live-region, notify, notifications,
                   pi-config, db-delete, settings,
                   web-tools, provider-build, models-store, subagent, skills,
                   external-url, tool-path, model-capabilities, image-processor),
                   integration (runtime, model,
                   subagent-model), CDP UI (app-ui)
test/helpers/    cdp.mjs (launch built app + CDP, seeds app state), pi.mjs
                 (same provider registry as the app, saved default model)
```

Add a new IPC capability by touching all four: channel in `shared/ipc.ts`,
method in `shared/api.ts` (ElectronApi), implementation in `preload/index.ts`
and `main/index.ts`. The renderer only ever talks to the app through
`window.electrocode` — no direct Electron APIs in renderer code.

## pi-durable: things that bite

- **IDs are branded numbers**, not strings. Over IPC and in the UI, session
  and entry IDs are plain `number`.
- **WatchHandle**: `watch.value` is a synchronous property; `watch.start(fn)`
  is not awaited; `watch.closed` is a `Promise<WatchEnd>`; stop with
  `await watch.stop()`. The Runtime keeps exactly one active watch
  (`watchedId`) and closes it before opening another. Watch listeners and
  end results are **tagged** (pi-durable 1.5.0+): a listener gets a
  `WatchCall` (`{ kind: "value", value, ops, retired }`), and `WatchEnd` /
  `SessionEnd` carry `kind` — a failed watch or session ends
  `kind: "failed"` (never `reason: "session_failed"`).
- **The Session caches point reads** of conversation/task records
  (pi-durable 1.5.0+), so rows deleted by raw SQL behind its back stay
  readable via `harness.conversation(id)` until LRU-evicted. Scans hit
  storage directly; `Runtime` keeps a `deletedIds` set and refuses
  re-acquiring deleted sessions.
- **Tool schemas are plain JSON Schema** built with
  `@earendil-works/pi-schema` (`obj`/`str`/`num`/`opt`, direct dependency).
  pi-ai no longer re-exports typebox's `Type` (removed in its 1.5.0).
- **Conversation scans** go through a commit:
  `harness.commit(tx => tx.scanConversations({}, limit, undefined), ctx)`.
- **There is no conversation-delete API** (transcripts are an append-only
  log). Deletion is raw SQL in `src/main/db.ts` on a *second* WAL connection,
  and `Runtime.deleteSession` must first close the watch and abort any
  running turn. `db.ts` must stay free of Electron imports (unit-tested in
  plain Node). `ROOT_CONVERSATION_ID` (1) is reserved — never deletable.
- **`node:sqlite` works in Electron**, but `DatabaseSync.exec(sql)` accepts
  no bound parameters — use `db.prepare(sql).run(...params)` for anything
  parameterized.
- **pi's own config is read-only**: `~/.pi/agent/models.json` contributes
  providers, `auth.json` a credential fallback. App credentials
  (`credentials.json`, mode 0600) win. Never write to pi's files. Tests set
  `PI_CONFIG_DIR` to point `pi-config.ts` at fixtures.
- **AGENTS.md** flows in as a registry extension section
  (`agents-md.ts` → `createAgentsMdExtension()`): installed once in
  `Runtime.init`, selected by default for every conversation, and rendered on
  each request preparation from `input.agent.cwd` — so directory picks and file
  edits apply without reconfiguration. The user-global
  `~/.agents/AGENTS.md` (`globalAgentsMdPath()`, overridable via
  `ELECTROCODE_AGENTS_DIR` for tests) is labelled `## Global AGENTS.md —` and is
  presented **first** (general context before specific); project files (walk-up,
  closest first) follow as `## Project AGENTS.md — <path>`. The global applies
  even when a session has no working directory. `detectAgentsMd(cwd)`
  is the electron-free source for the header badge, exposed over IPC as
  `agentsMd.status` (a `project[]`/`global|null` status → the UI shows
  project / global / both / none). `renderAgentsMd` is its render path; keep
  the two in sync. Rendered sections land in `pi.system` entries as
  `model[0].sections[key]` (the UI shows them as
  “System prompt updated” dividers).
- **Agent Skills follow the spec's progressive disclosure** (`skills.ts`,
  agentskills.io): a skill is a directory with a `SKILL.md` (frontmatter
  `name` — lowercase-hyphen, must equal the directory name — and
  `description`). Sources: user-global `~/.agents/skills/` (same
  `ELECTROCODE_AGENTS_DIR` override as AGENTS.md) plus every ancestor's
  `.agents/skills/` from the cwd; **nearest name wins** (project shadows
  ancestor shadows global). Only `name — description` + the SKILL.md path
  are advertised into the system prompt (extension `electrocode.skills`,
  rendered per request like agents-md — live edits and new skills need no
  restart; subagents inherit it); the model activates a skill by `read`ing
  its SKILL.md. A SKILL.md that fails to parse is **never advertised** (a
  broken description must not teach wrong triggers) — it surfaces only in
  `skills.status` → the header badge as "Skills: N (M failed)". Don't add a
  second activation path (no use_skill tool).
- **Custom-provider model refresh** (`provider-build.ts`): the fetch URL is
  `${normalizedBase}/models` — `new URL("/models", base)` treats the path as
  absolute and silently drops the `/v1` prefix (shipped bug: refresh 404'd and
  the UI sat at 0 models). `models.refresh()` returns per-provider
  `errors` — surface them (Settings → Refresh button shows them; main also
  logs them), never swallow. And a **keyless** provider's `auth.apiKey.resolve`
  must return `{ auth: {} }`, not `undefined`: `undefined` means “not
  configured”, which makes `models.refresh()` skip the provider silently and
  blocks its chat.
- **Subagents are task-owned conversations, not app sessions.** `subagent.ts`
  implements pi-durable's documented pattern ("Abort and Subagents" in the
  pi-durable README): inside `api.commit()` the tool creates the child with
  `ownership: { kind: "task", taskId: api.taskId }`, configures it with
  `extensions: { remove: [subagentExtension] }` (a task-owned conversation
  copies the parent's agent; without this, subagents nest), submits with a
  deterministic `requestId`, and is `replay: "safe"` — a post-crash rerun
  finds the same child via `tx.scanConversations({ ownerTaskId })` and the
  same submission via the request id, never a second subagent. Ownership
  gives the lifecycle: the parent's abort/Esc tears down the child, and the
  parent's turn is not idle while the child runs. The UI contract:
  `listSessions` **hides** task-owned conversations (`record.owner`) so long
  runs don't clutter the sidebar — a subagent is opened only from its tool
  card, which keys off the call's `details.conversationId` (the live slot and
  the result entry both carry it); `ChatViewState.parent` (from
  `view.conversation.owner`) powers the child's "Back to parent session"
  header button; `deleteSession` aborts the parent (cascading into the
  subtree) and deletes child rows found via
  `tx.scanConversations({ ownerConversationId })`. The list keydown handler
  must not treat Enter/r as message toggles when a BUTTON is the event target
  (the card's open button needs its native activation). The subagent's full
  final message returns to the parent un-truncated — that is the point of the
  delegation.
- **Subagent follow-ups continue an existing child session.** The result's
  footer hands the model `[subagent session N — …]`; `subagent({ task,
  sessionId: N })` messages that child instead of spawning (queued into the
  child's inbox with `whenBusy: "followUp"` — it may be mid-run, even on a
  message the user sent it directly). Validation is mandatory: sessionId is
  honored only when the child's owner edge names the calling conversation
  (`record.owner.conversationId === api.conversationId`), otherwise the call
  errors and lists the addressable ids — a borrowed or hallucinated id must
  never inject prompts into another session. Follow-up answers are scanned
  from entries committed *after the call started* (`minEntryId`), or the
  previous turn's answer would look like the new one. Ownership edges survive
  the spawning task settling (the scheduler walks the subtree through
  settled tasks), so parent-abort and delete cascades still cover the child.
- **Fetched model lists need a persistent `ModelsStore`** — `builtinModels`
  defaults to an in-memory store, so a dynamic provider's models would vanish
  on restart (empty model menu). The app passes `createFileModelsStore`
  (`models-store.ts` → `model-catalog.json`) and `Runtime.init` runs
  `models.refresh({ allowNetwork: false })` after registering providers: that
  restores the cached lists into the in-memory registry with **no network**,
  so the menu is populated at startup. Removing a custom provider also
  `modelsStore.delete(id)`s its stale cache. The cache stores the numbers as
  fetched, so a change to an assumed default reaches an existing install only
  after the user refreshes (Settings → Refresh).
- **Model input modalities come from the endpoint, never from a guess.**
  `detectCapabilities()` (`model-capabilities.ts`) reads whatever dialect the
  `/models` entry speaks (`model_type` on omlx, `architecture.input_modalities`
  on OpenRouter, a `capabilities` list on Ollama, `supports_vision` booleans) and
  defaults to `["text"]` when it says nothing: pi-ai drops image blocks for a
  text-only model, but a model marked image-capable that isn't produces failures
  or nonsense, so an unset assumption errs toward text. pi's vocabulary is
  `text | image` only. An entry whose `model_type` is not chat (tts, embedding,
  rerank, image generation) is **not listed at all** — selecting it could only
  fail. A declared model entry still wins over the fetched one: pi-ai merges
  fetched *over* declared by id, so `overrideFromDeclaration()` in
  `provider-build.ts` applies the declaration after the fetch or Refresh erases
  it.
- **`read` needs an image processor to be useful with vision models.** Without
  one it accepts only inline formats already inside 2000×2000 / 4.5 MB of base64
  and reports anything bigger as unreadable; BMP is unreadable outright. Runtime
  installs `createImageProcessor()` (`image-processor.ts`) into
  `createCodingTools({ images })` — pi-durable's Photon-in-a-worker processor,
  which also handles EXIF orientation and converts BMP to PNG.
- **Model commands do not inherit your shell's PATH.** `Runtime.init` builds one
  with `detectToolPath()` (`tool-path.ts`) and hands it to
  `new NodeExecutionEnv({ cwd, shellEnv })` — the seam pi-durable provides for
  this; `shellEnv` is merged over `process.env` onto every command. Two reasons
  it can't come from anywhere else: a desktop-launched app inherits launchd's
  PATH (`/usr/bin:/bin:/usr/sbin:/sbin`, no Homebrew), and the `bash` tool runs
  `/bin/bash -c`, which sources neither `.zprofile` nor `.zshrc`. Probe flags:
  `-ilc` — `-l` alone misses the exports people put in `.zshrc` — and the value
  is read from a sentinel pair around `$PATH`, because rc files print whatever
  they like. Detection never throws: a missing or hanging shell falls back to the
  curated floor and logs a `console.error`, so `node` is still found. Set
  `ELECTROCODE_PATH` to pin the value outright (tests, power users).
- `builtinModels` comes from `@earendil-works/pi-ai/providers/all`;
  `BackgroundContext` from `@earendil-works/chord/context`.

## Accessibility contract (do not break)

The screen and the accessibility tree must always show the *same* state:

- A message's accessible name is a **short summary** (head of text,
  word-boundary-aware truncation, 400-char cap). **Enter** on the focused
  message toggles summary ↔ full text; **r** toggles the reasoning trace —
  the two are independent and each is mirrored on screen and in the name.
- **Navigation is ↑/↓ plus Home/End** (first/last message) in both lists.
  The keydown handlers derive the focused item from `document.activeElement`
  (not `focusin` state) so they work in unfocused/CDP windows — the UI test
  drives real DOM focus + keydown the same way. The lists' accessible names
  are static and advertise the keys (e.g. `Messages (arrow keys to navigate,
  Home and End for first and last, …)`); a UI test asserts the exact string,
  so keep label and handler in sync.
- **Collapsed (hidden) thinking is never exposed** — not in `aria-label`,
  not in the live region. `assistantSummary(entry, visibleThinking, maxText)`
  in `renderer/src/announce.ts` is the single source for both; keep it that
  way.
- **A failed turn is an assistant entry, and must read like one**: pi commits a
  provider failure as a `pi.assistant` entry carrying `stopReason: "error" |
  "aborted"` and `errorMessage` with no answer text — a blank bubble that
  announces "Assistant responded" is a swallowed error. So is
  `stopReason: "length"` — the response hit the model's output ceiling (thinking
  shares that budget, so the usual shape is a long trace and no answer) while
  the runtime counts the turn as completed, leaving no run failure to show
  instead. `assistantFailure()` +
  `assistantFailureText()` are the single wording source for the
  `.assistant-error` card in `MessageItem`, `assistantSummary`, and the live
  region. `runFailureReason()` words the live `runFailure.reason` code for the
  run-failure card and the live region; unknown codes read through verbatim so a
  new runtime reason is never blank.
- **Markdown bubbles** (`renderer/src/Markdown.tsx`): message text is
  GitHub-flavoured markdown rendered by `react-markdown` + `remark-gfm`. Raw
  HTML in model output is never executed (shown as literal text). A link click is
  intercepted and handed to the `shell.openExternal` IPC, so links open in the
  user's browser and never inside the app; keep the anchor's `href` (assistive
  tech needs a real link) and keep `openableUrl` (`external-url.ts`) as the
  scheme allowlist — http/https/mailto only, because `file:` or a custom scheme
  would have the OS launch something. `webContents` also denies window opens, so
  nothing spawns an Electron window. The accessible name mirrors the **rendered**
  text,
  not the source: `renderedMarkdownText()` (`markdown-text.ts`) converts the
  source to what the screen shows (link text, no markers), and *both* the
  visible summary and the name truncate on the rendered length — so the
  screen and the name never disagree about where a summary ends. Never run
  thinking or tool output through it (those screens show the raw text).
- **Accessible names must stay static.** Never put a dynamic count or any
  per-update value in an `aria-label` (e.g. “Messages (N items, …)”) — screen
  readers announce *name changes*, so a label that changes on every new
  message is read out right on top of the live region's announcement of that
  message, and gets cut off mid-sentence. (Shipped once: VoiceOver said
  “Messages” and was interrupted.)
- The list keydown handlers derive the focused item from
  `document.activeElement`, **not** from `focusin` state — `focusin` does not
  fire in unfocused/background/CDP windows, and the UI tests rely on that.
- **Never pair a controlled `<details open={state}>` with an `onToggle` that
  flips the state** — the native toggle event feeds the state, the state
  feeds the attribute, and the DOM ping-pongs open/closed at event rate
  (this bug shipped once; it made UI tests flaky in a phase-dependent way).
  Control `open` from state only; intercept the summary click instead.
- **Live region** (`live-region.ts`): the bus carries *events* (push | clear),
  and the component resets on clear. Clears fire when a session is **opened**,
  never on the way out: the delete handler pushes “Session N deleted” in an
  async continuation, and React commits the `selectedId=null` change *after*
  that push, so clearing there would wipe the announcement. Regression this
  prevents: a deletion re-announced next to the new session's “Assistant is
  working”. Screen readers read the region directly — there is no separate
  spoken-audio path to keep in sync.

## Testing

- **Serial by design**: `fileParallelism: false` in `vitest.config.ts` —
  live tests share one small local inference server (the `omlx` provider
  from `~/.pi/agent/models.json`). Keep it that way if you add live tests.
- Live-model tests skip automatically when the app has no saved default
  model (`savedDefaultModel()` in `test/helpers/pi.mjs` reads the real
  `settings.json`).
- **UI tests are safe to run while another Electrocode instance is up.**
  Every test-driven launch carries the switch `--electrocode-test-run`
  (recognised in `src/main/index.ts` — test runs skip
  `requestSingleInstanceLock()`, whose lock lives in userData) and uses
  `--remote-debugging-port=0`; the real port is read back from
  `<userData>/DevToolsActivePort`, so CDP can only ever attach to the
  instance the run launched — never the user's app or a concurrent run
  (no fixed port to collide on).
- **Interrupted UI runs self-heal.** `launchApp` spawns the child detached,
  so killing vitest does not kill the app. The next `launchApp` sweeps
  orphans automatically: processes whose command line contains the test
  marker *and* this project's path and whose parent is launchd (ppid 1 —
  the launcher died with the interrupted run) are killed by process group,
  and their temp profiles removed. A live run's app (living parent) and a
  normal instance (no marker) are never touched.
- **Model output is non-deterministic.** Assert on deterministic surfaces:
  the user prompt (deliberately >200 chars so it summarizes), DOM structure,
  aria-label invariants. The UI test retries the model run 3× because the
  inference server occasionally fails a run (the UI then shows a run-failure
  card).
- `test/app-ui.test.mjs` launches the **built** app over CDP (ephemeral
  port, see above) in
  a **temp `--user-data-dir`** (`test/helpers/cdp.mjs`), drives the real React
  UI, and collects `console.error`/exceptions. Never point tests at the real
  `~/Library/Application Support/electrocode` profile; tests clean up the
  sessions they create via the API. Anything that runs in main and re-points
  `app.getPath("userData")` (e.g. the dev/packaged profile pin in
  `index.ts`) MUST skip when `--user-data-dir` is in `process.argv` — an
  unconditional `setPath` silently overrides the flag and lets the tests'
  intentional settings changes land in the developer's real profile (this
  shipped once: it rewrote the saved default model).
- Suites take minutes (real model calls). `testTimeout: 300s`,
  `hookTimeout: 180s` are intentional — don't lower them to fix a slow test.
- Before shipping UI changes, run `test/app-ui.test.mjs` more than once:
  phase/timing bugs (see the `<details>` above) only show up inconsistently.

## Conventions

- Strict TypeScript, ESM throughout; relative imports use the `.js`
  extension. `tsconfig.node.json` covers main/preload/shared,
  `tsconfig.web.json` covers the renderer.
- No `any` leaks across the IPC boundary: shared wire types live in
  `src/shared/ipc.ts`.
- App state lives in `~/Library/Application Support/electrocode/`
  (`electrocode.sqlite`, `credentials.json`, `providers.json`, `settings.json` —
  the default model + thinking level applied to new sessions; `model-catalog.json`
  caches fetched model lists). The path is
  pinned in `src/main/index.ts` to `appData/electrocode` so dev and packaged
  builds share one profile (the packaged productName would otherwise give a
  separate `Electrocode` dir on case-sensitive volumes and Linux); the pin is
  skipped when `--user-data-dir` is passed. Packaging is electron-builder
  (config in `package.json` "build"): `npm run package:mac|win|linux`,
  icon from `build/icon.png` (`npm run icon`), packaged-app smoke test in
  `scripts/smoke-packaged.mjs`. Defaults are applied at **session creation**
  in `Runtime.createSession`; per-session changes (chat header) override them
  afterwards. Don't make the renderer own the defaults — main is the single
  source of truth.
- **Live-region announcements are user-configurable, but errors are not.**
  `settings.announcements` (per `ANNOUNCEMENT_EVENTS` in `shared/ipc.ts`) gates the
  entry and live-delta announcements in `announce.ts`; the renderer reads the toggles
  synchronously from `settings-bus.ts` at announce time. Failed tool results, failed or
  truncated assistant responses, and run failures bypass the toggles — a silenced error
  is a swallowed error. Keep new announcement kinds gated except when they are failures.
- **The turn-complete desktop notification is renderer wording, main gating.**
  When the run slot disappears (`before.run && !after.run`), `useChat` asks
  `notify.ts` for the text — it reuses `assistantSummary`/`runFailureReason`, so the
  notification never reads as a success when the response failed, and a collapsed
  reasoning trace never leaks — and sends it over `notifications.show`. Main
  (`notifications.ts` → `index.ts`) decides whether to post: **a focused window
  suppresses it** (the point is to reach someone who is not looking), an
  unsupported platform reports instead of failing quietly, and a test run never
  posts. Keep the focus check in main: it owns the window (minimized/hidden
  count as unfocused), and the renderer must stay free of window state. Only the
  watched session notifies — the runtime watches one conversation at a time.
  `settings.notifyOnTurnComplete` (on by default, Settings → Notifications) gates
  the whole feature; it is separate from the announcement toggles, which are the
  live region.
- **macOS delivers a notification only from a code-signed app.** Electron 42+
  posts through UNNotification, which rejects an unsigned binary with
  `UNErrorDomain error 1` — and `show()` does not throw: the `Notification`
  object emits `failed`, while `Notification.isSupported()` still returns
  `true`. So `showNotification` subscribes to `failed` and logs it; never drop
  that handler, or the notification is silently dropped and the user is never
  told their turn finished unheard. `npm start` (the unsigned Electron.app in
  node_modules, linker-signed only) hits this; `npm run sign:dev`
  (`scripts/sign-dev-mac.mjs`) re-signs it so the feature can be tested.
  Packaging uses `mac.identity: "-"` for the same reason — an ad-hoc signature
  is enough, `identity: null` is not — and separately, macOS only *presents*
  the notification if the app is allowed to notify (System Settings →
  Notifications); a denied app gets sound and no banner, with no error anywhere.
  Verified end to end by reading usernoted's own log, not by trusting `show()`.
- **Web search is provider-pluggable, not DuckDuckGo.** `web-tools.ts` exposes
  a `WebSearchProvider` registry (`registerWebSearchProvider` / `createWebSearchProvider`);
  DuckDuckGo is registered as the default because it needs no key. To add a
  keyed service (Tavily, Firecrawl, …): register a factory in `web-tools.ts`,
  and select it through `settings.webSearchProvider` (validated against the
  registry in `normalizeSettings`, so unknown ids fall back to the default).
  Never hardcode a provider inside the `web_search` tool — it only calls
  `provider.search()`. `web_fetch` stays a local HTTP fetch, provider-agnostic.
- Don't leave `console.log`/debug scaffolding in; error paths use
  `console.error` with an `[electrocode]` prefix in main.
- The `read`/`write`/`edit`/`bash` coding tools come from
  `@earendil-works/pi-durable/tools` (`createCodingTools`), run in the
  per-session working directory — don't reinvent them.
