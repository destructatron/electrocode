# Electrocode

A graphical coding harness for AI. Electron + React + TypeScript on top of
[`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) —
the durable agent runtime from the team behind the [Pi coding agent](https://pi.dev).

Every model turn, tool call, and message is committed to a local SQLite
database before it is shown, so sessions survive crashes and restarts.

## Features

- **Sessions**: durable conversations with navigation (↑/↓/Home/End, Enter to
  open, Backspace/Delete to delete). New sessions, per-session model +
  thinking level, working directory, and context reset. Deleting a session
  removes it from the durable database (the pi-durable runtime has no delete
  API, so the app removes the conversation and its rows directly).
- **Live coding agent**: the built-in `read` / `write` / `edit` / `bash` coding tools
  run in the selected working directory; tool calls and results render as cards,
  streaming output included.
- **Web search & fetch**: `web_search` and `web_fetch` tools run alongside the
  coding tools. Search goes through a pluggable provider — DuckDuckGo by
  default (no API key needed) — so keyed services (Tavily, Firecrawl, …) can be
  added without touching the tool. `web_fetch` converts HTML to text (scripts
  and styles removed, block boundaries kept) and truncates to 50KB / 2000
  lines; output is shown in the tool card like any other tool result.
- **Markdown messages**: message bubbles render GitHub-flavoured markdown
  (headings, lists, links, code, tables, blockquotes) via `react-markdown`.
  Raw HTML in model output is never executed — it is shown as literal text —
  and links are handed to the OS so they open in the user's browser, never in
  the app itself. Messages whose *rendered* text fits
  the summary cap show in full (line breaks intact); longer ones collapse to
  a one-line summary of the clean rendered text (expand with Enter). Each
  message's accessible name mirrors the rendered text — no markdown syntax.
- **AGENTS.md**: like other coding harnesses, project instructions are loaded
  automatically: every `AGENTS.md` found walking up from the session's working
  directory to the filesystem root (closest first) is injected into the system
  prompt, alongside a user-global `~/.agents/AGENTS.md` (the user directory on
  Windows) that applies to every session. Each source is labelled in the prompt
  so the model knows which level a rule comes from, and it is re-read on every
  request so edits apply live. The session header shows which scope(s) are in
  effect: project, global, both, or none.
- **Accessibility**: the message list and session list are keyboard-navigable
  with roving focus (↑/↓, Home/End for first/last). Each message's accessible
  name is a short summary; two
  independent toggles work on the focused message and always keep the screen
  and the a11y tree in sync: Enter swaps the text between summary and full,
  `r` shows/hides the reasoning trace (also clickable via the “Thinking”
  header). A screen-reader live region announces new messages, tool calls,
  tool results, run failures, and session deletions. The region resets
  whenever a new session opens, so a deletion announcement is never re-read
  in a later session. Collapsed (hidden) thinking is never exposed to the
  accessible name.
- **Settings** (from the sidebar): the default model and default thinking
  level that new sessions start with — each session can still override both
  from its own screen — the provider management below, and how you get told
  when the agent finishes (the **Notifications** tab). Changes persist
  to `settings.json` in the app's data dir and are reloaded on startup.
- **Turn notifications**: when an agent turn ends and the Electrocode window
  is *not* focused, the app posts a desktop notification carrying a summary of
  the answer — or, when the run ended without one, why it failed. Clicking the
  notification brings the app back. It covers the session you have open, it is
  switched off from Settings → Notifications, and it never stands in for the
  live-region announcements (a focused window is not interrupted).
  On macOS the app must also be **code-signed** and **allowed to notify** —
  see **Packaging** below for both, and for why a silent app is usually one of
  those two rather than a bug.
- **Providers** (in the settings panel): all pi-ai built-in providers plus
  - existing pi configuration: custom providers from `~/.pi/agent/models.json`
    and credentials from `~/.pi/agent/auth.json` are loaded automatically
    (marked “pi” in the panel),
  - API keys entered per provider (stored for this app, never written into pi's files),
  - interactive login flows (OAuth device-code / prompts) for providers that offer them,
  - custom OpenAI-compatible endpoints (Ollama, vLLM, LM Studio, …) with dynamic
    model discovery: “Refresh model lists” fetches the endpoint's `/models`
    route (failures are shown inline), and the fetched list is saved to
    `model-catalog.json` so the model menu keeps it after a restart.
  - a per-endpoint “models support reasoning” flag (set when adding a custom
    endpoint, toggled per provider afterwards) so sessions can offer a
    thinking level for models whose `/models` response doesn't advertise it.

## Run

```bash
npm install
npm run dev        # electron-vite dev with HMR
npm run build && npm start
```

## Packaging

Distributable apps are built with [electron-builder](https://www.electron.build).
`prepackage` runs the electron-vite build first, so the bundled code is always
fresh:

```bash
npm run package:mac      # dist/Electrocode-<version>-mac-<arch>.dmg (+ .zip)
npm run package:win      # NSIS installer + portable .exe
npm run package:linux    # AppImage + .deb
```

The win/linux builds are cross-buildable from any OS. The mac build defaults
to the machine's architecture; pass flags for others:

```bash
npm run package:mac -- --x64          # Intel Macs
npm run package:mac -- --universal    # one binary for both
```

- The mac builds are **ad-hoc signed** (`mac.identity: "-"`). That is not for
  Gatekeeper — an ad-hoc signature satisfies nobody's Gatekeeper policy — it is
  because **macOS delivers desktop notifications only from a code-signed app**
  (see *Turn notifications* above). With `identity: null` the bundle keeps the
  linker's signature, `Info.plist` is not bound to it, and every notification
  is refused with `UNErrorDomain error 1`. An unsigned build still runs; it just
  notifies nobody. To ship properly, remove `identity: "-"` and provide a
  Developer ID certificate via the `CSC` / `CSC_KEY_PASSWORD` environment
  variables.
- Two things to know when a packaged app stays silent:
  - **Reinstall after rebuilding.** macOS keys notifications to the bundle id,
    and LaunchServices may still be pointing at an older copy in `/Applications`.
    A fresh `dist/` build does nothing until it replaces the installed one.
  - **The app has to be allowed to notify.** The first signed launch asks; if
    that prompt was dismissed or answered "Don't Allow", macOS keeps the
    notification as sound-only (`authorizationStatus: Denied`, no banner, no
    Notification Center entry) and says nothing about it. Check System Settings
    → Notifications → Electrocode. Because an ad-hoc signature changes on every
    build, some users may be asked again after an update.
- In development, `npm start` runs the unsigned Electron.app from node_modules,
  so notifications never appear. `npm run sign:dev` re-signs that bundle with an
  ad-hoc signature (drop `npm install` and it is gone; re-run it), or with a
  self-signed certificate for a stable identity that keeps the keychain prompt
  from coming back: `npm run sign:dev -- "My Dev Certificate"`.
- The icon is a single 1024px PNG (`build/icon.png`); electron-builder
  derives the platform icons (.icns/.ico/sized .png) from it. Regenerate it
  with `npm run icon` (`scripts/generate-icon.mjs`, dependency-free).
- `scripts/smoke-packaged.mjs` launches the packaged binary in an isolated
  profile over CDP and verifies the bridge, runtime, and database all work
  inside the installed layout: `node scripts/smoke-packaged.mjs`.
- App state (SQLite database, credentials, settings) lives in the usual
  per-platform app-data directory — it is never bundled — and pi's own
  `~/.pi/agent` config is read as usual when present.

## Tests

```bash
npm test             # unit + integration + UI tests (builds the app first)
npm run test:watch   # same, in watch mode
```

- `test/announce.test.ts` — the live-region / accessible-name summarizers,
  including the rule that hidden (collapsed) thinking is never exposed.
- `test/live-region.test.ts` — the announcement bus: the rolling window, and
  the regression that one session's announcements (e.g. a deletion) never
  bleed into a later session.
- `test/notify.test.ts` — the turn-complete notification's wording: the run
  ending is the trigger (a queued follow-up that replaces the run is not), the
  answer is summarized, and a collapsed reasoning trace never leaks.
- `test/notifications.test.ts` — when a finished turn earns a desktop
  notification: not while the window is focused, never from a test run.
- `test/pi-config.test.ts` — reading pi's `models.json`/`auth.json` and the
  layered credential store (app credentials win; pi's file is never written).
- `test/runtime.test.mjs` — the durable harness: create, watch, submit, scan.
- `test/model.test.mjs` — a real model run that calls the `read` coding tool,
  plus a test proving AGENTS.md content reaches the model's context (random
  motto in the answer, and the rendered section in the `pi.system` entry).
  Runs against the app's **saved default model** (settings) with the saved
  default thinking level — no machine-specific provider hardcoded.
- `test/agents-md.test.ts` — AGENTS.md discovery (walk up to the root,
  closest first), combining, size caps, and the prompt section.
- `test/web-tools.test.ts` — DuckDuckGo result parsing (incl. `uddg`
  redirect decoding), HTML→text, head truncation, the pluggable search
  provider registry (a registered Tavily-style backend), and the
  `web_search`/`web_fetch` tools — all with an injected fetch, no network.
- `test/db-delete.test.ts` — deleting a session removes the conversation and
  every row it owns (entries, tasks, submissions, documents, record ids)
  without touching sibling sessions.
- `test/app-ui.test.mjs` — launches the built app over CDP (seeding your real
  `settings.json`/`credentials.json`/`providers.json` into the temp profile),
  drives the UI (new session, composer), verifies the saved defaults are
  applied to the new session, that the rendered a11y tree matches the screen,
  that sessions delete with Backspace — announcing at delete time without
  lingering into the next session — and that settings persist across a
  window reload. Tests clean up the sessions they create instead of wiping
  the app profile.

The live-model tests run against the app's **saved default model**
(`settings.json` in the app's data dir) and skip automatically when no
default model is saved, or it is not resolvable/configured — so any
developer with a configured default model can run the full suite, no
machine-specific provider needed.

## Layout

```
src/main/        Electron main: Runtime (pi-durable Harness), pi config import,
                 web tools (pluggable search provider), IPC
src/preload/     contextBridge API (window.electrocode)
src/renderer/    React UI: sidebar, chat view, settings panel, live region
src/shared/      IPC channel names + payload types
test/            vitest suite: unit, integration, and CDP-driven UI tests
```

State lives in the per-platform app-data directory (SQLite session
database, app credentials, custom providers, and app-wide settings).
