import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from "electron";
import { join } from "node:path";
import { ipc, type CustomProviderPatch, type NotificationRequest } from "@shared/ipc.js";
import type { NotificationOutcome } from "@shared/ipc.js";
import { notificationOutcome } from "./notifications.js";
import { openableUrl } from "./external-url.js";
import { Runtime } from "./runtime.js";

// Pin the app's data directory. Electron's default userData is derived from
// the *packaged* productName ("Electrocode"), while the dev build uses the
// package name ("electrocode") — without this, the dev and installed apps
// would keep separate profiles (saved settings, credentials, sessions). Pin
// to appData/electrocode so both share one profile, and so
// test/helpers/pi.mjs can locate it without Electron.
//
// MUST NOT run when --user-data-dir was passed: the UI tests launch the
// built app in a throwaway profile that way, and setPath would silently
// re-point them at the real profile and let their (intentional) settings
// changes land there.
if (!process.argv.some((arg) => arg.startsWith("--user-data-dir"))) {
  app.setPath("userData", join(app.getPath("appData"), "electrocode"));
}

// Test-run marker: test/helpers/cdp.mjs and scripts/smoke-packaged.mjs pass
// this switch to every app instance they drive. It makes test processes
// distinguishable from a normal instance (an orphan sweep targets them by
// command line — see cdp.mjs) and opts them out of the single-instance lock:
// that lock lives in userData, so a test run is isolated from a normally
// running app only by its throwaway --user-data-dir. With the marker, a
// profile clash can never make a test instance quit itself or hand its args
// to the user's live window. Keep the string in sync with the launchers.
const isTestRun = process.argv.includes("--electrocode-test-run");

let win: BrowserWindow | null = null;
let runtime: Runtime;

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 760,
    minHeight: 480,
    title: "Electrocode",
    backgroundColor: "#0f1115",
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  if (!app.isPackaged && process.argv.includes("--devtools")) {
    window.webContents.openDevTools({ mode: "detach" });
  }
  // Links go to the OS browser (see the shell IPC), so nothing here ever wants
  // a second window: without this, a stray window.open or a link click that
  // slipped past the renderer handler would open an Electron window.
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.loadFile(join(__dirname, "../renderer/index.html"));
  return window;
}

function sendToWindow(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

/**
 * Post an OS notification for a finished turn. Focus is decided here, not in
 * the renderer: main owns the window (and with it minimized/hidden state), so
 * the renderer just offers every finished turn up and this drops the ones the
 * user is already looking at. See notifications.ts for the policy.
 */
function showNotification(request: NotificationRequest): NotificationOutcome {
  // No window at all counts as unfocused: nobody is looking at the app.
  const outcome = notificationOutcome({
    focused: Boolean(win && !win.isDestroyed() && win.isFocused()),
    supported: Notification.isSupported(),
    testRun: isTestRun
  });
  if (outcome !== "shown") return outcome;
  try {
    const notification = new Notification({ title: request.title, body: request.body });
    // Clicking the notification is the way back into the app.
    notification.on("click", () => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.focus();
    });
    // macOS (Electron 42+) posts through UNNotification, which refuses an
    // unsigned app: show() does not throw, it emits `failed` (UNErrorDomain
    // error 1) and Notification.isSupported() is still true. Without this
    // handler the notification is silently dropped and the user is never told
    // why the turn finished in silence.
    notification.on("failed", (_event, error) => {
      console.error(
        "[electrocode] the system refused the notification (macOS needs a code-signed app):",
        error
      );
    });
    notification.show();
    return "shown";
  } catch (error) {
    console.error("[electrocode] notification failed", error);
    return "unsupported";
  }
}

export function registerIpc(): void {
  // ── sessions ──────────────────────────────────────────────────────────
  ipcMain.handle(ipc.sessionsList, () => runtime.listSessions());
  ipcMain.handle(ipc.sessionsCreate, (_e, options) => runtime.createSession(options ?? {}));
  ipcMain.handle(ipc.sessionsDelete, (_e, id) => runtime.deleteSession(Number(id)));

  // ── chat ──────────────────────────────────────────────────────────────
  ipcMain.handle(ipc.chatOpen, async (_e, conversationId: number) => {
    return runtime.openSession(conversationId);
  });
  ipcMain.handle(ipc.chatClose, () => runtime.closeWatch());
  ipcMain.handle(ipc.chatEntries, (_e, conversationId: number, cursor: unknown) =>
    runtime.entries(conversationId, cursor)
  );
  ipcMain.handle(ipc.chatSend, (_e, conversationId: number, text: string, whenBusy?: "steer" | "followUp") =>
    runtime.send(conversationId, text, whenBusy)
  );
  ipcMain.handle(ipc.chatStop, (_e, conversationId: number) => runtime.stop(conversationId));
  ipcMain.handle(ipc.chatReset, (_e, conversationId: number, handoff?: string) =>
    runtime.reset(conversationId, handoff)
  );
  ipcMain.handle(ipc.chatConfigure, (_e, conversationId: number, change) =>
    runtime.configure(conversationId, change)
  );

  // ── providers ─────────────────────────────────────────────────────────
  ipcMain.handle(ipc.providersList, () => runtime.listProviders());
  ipcMain.handle(ipc.providersRefresh, () => runtime.refreshProviders());
  ipcMain.handle(ipc.providersSetKey, (_e, providerId: string, key: string) =>
    runtime.setProviderKey(providerId, key)
  );
  ipcMain.handle(ipc.providersLogout, (_e, providerId: string) => runtime.logoutProvider(providerId));
  ipcMain.handle(ipc.providersLoginStart, (_e, providerId: string, type: "api_key" | "oauth") =>
    runtime.login(providerId, type)
  );
  ipcMain.on(ipc.providersLoginAnswer, (_e, promptId: string, value: string) =>
    runtime.loginAnswer(promptId, value)
  );
  ipcMain.on(ipc.providersLoginCancel, () => runtime.cancelLogin());
  ipcMain.handle(ipc.providersCustomAdd, (_e, input) => runtime.addCustomProvider(input));
  ipcMain.handle(ipc.providersCustomRemove, (_e, id: string) => runtime.removeCustomProvider(id));
  ipcMain.handle(
    ipc.providersCustomPatch,
    (_e, id: string, patch: CustomProviderPatch) => runtime.patchCustomProvider(id, patch)
  );

  // ── settings ───────────────────────────────────────────────────────────
  ipcMain.handle(ipc.settingsGet, () => runtime.getSettings());
  ipcMain.handle(ipc.settingsSet, (_e, patch) => runtime.setSettings((patch ?? {}) as never));

  // ── agents.md ───────────────────────────────────────────────────────────
  ipcMain.handle(ipc.agentsMdStatus, (_e, cwd) =>
    runtime.agentsMdStatus(typeof cwd === "string" ? cwd : null)
  );

  // ── skills ────────────────────────────────────────────────────────────
  ipcMain.handle(ipc.skillsStatus, (_e, cwd) =>
    runtime.skillsStatus(typeof cwd === "string" ? cwd : null)
  );

  // ── notifications ─────────────────────────────────────────────────────
  ipcMain.handle(ipc.notificationsShow, (_e, request: NotificationRequest) =>
    showNotification(request)
  );

  // ── dialogs ───────────────────────────────────────────────────────────
  ipcMain.handle(ipc.dialogPickDir, async () => {
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle(ipc.shellOpenExternal, async (_e, url: unknown) => {
    const target = openableUrl(url);
    if (!target) {
      console.error(`[electrocode] refused a link with an unsafe scheme: ${String(url).slice(0, 200)}`);
      return;
    }
    // A driven test run must not launch the user's browser.
    if (isTestRun) return;
    await shell.openExternal(target);
  });
}

export function attachChatSink(): void {
  runtime.onChatUpdate((state) => {
    sendToWindow(ipc.chatWatchEvent, state);
  });
  runtime.onLoginEvent((event) => {
    sendToWindow(ipc.providersLoginEvent, event);
  });
}

export async function bootstrap(): Promise<void> {
  runtime = new Runtime();
  await runtime.init();
  registerIpc();
  attachChatSink();

  win = createWindow();
  win.on("closed", () => {
    win = null;
  });

  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on("before-quit", async () => {
    try {
      await runtime.close();
    } catch (error) {
      console.error("[electrocode] shutdown failed", error);
    }
  });
}

app.whenReady().then(async () => {
  if (!isTestRun && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  try {
    await bootstrap();
  } catch (error) {
    console.error("[electrocode] failed to start", error);
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
