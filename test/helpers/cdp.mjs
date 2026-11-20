// CDP driver for the app-ui test: launches the built Electron app with
// remote debugging in an isolated user-data dir, connects to the renderer,
// and offers evaluate() plus a console-error collector.
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { appDataDir } from "./pi.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Keep in sync with src/main/index.ts (isTestRun). Present in the command
// line of every test-driven instance — including Chromium's helper processes,
// which inherit the switches — so the orphan sweep can target whole process
// groups, and a normally running app can never match.
export const TEST_MARKER = "--electrocode-test-run";

const normalizePath = (p) => p.replace(/^\/private\/(var|tmp)/, "/$1");

/**
 * Kill test apps orphaned by an interrupted run. launchApp spawns detached,
 * so killing vitest does not kill the app: its launcher survives, reparented
 * to launchd (ppid 1). A live concurrent run's processes still have a living
 * parent, and a normal app instance never carries the marker, so neither is
 * touched. Matching additionally requires the project root, so a test run
 * from a different checkout is left alone too.
 */
function sweepOrphanedTestApps(projectRoot) {
  let listing = "";
  try {
    listing = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,args="], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024
    });
  } catch {
    return; // no ps (Windows) — the sweep is best-effort
  }
  const rows = [];
  for (const line of listing.split("\n")) {
    if (!line.includes(TEST_MARKER) || !line.includes(projectRoot)) continue;
    const [pid, ppid, pgid] = line.trim().split(/\s+/);
    rows.push({ pgid: Number(pgid), orphan: ppid === "1", line });
  }
  const groups = new Set(rows.filter((r) => r.orphan).map((r) => r.pgid));
  if (!groups.size) return;
  for (const pgid of groups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const row of rows) {
    if (!groups.has(row.pgid)) continue;
    const dir = row.line.match(/--user-data-dir=(\S*electrocode-(?:ui|smoke)-\S+)/)?.[1];
    if (dir && normalizePath(dir).startsWith(normalizePath(tmpdir()))) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Launch the built app. `seed` copies these files from the developer's real
 * app data dir into the temp profile *before* the app starts, so the UI
 * tests run against the same saved settings/keys the developer uses (the
 * live tests are gated on the saved default model).
 *
 * The app is started with `--remote-debugging-port=0`, so Chromium binds an
 * ephemeral free port and records it in <userData>/DevToolsActivePort. The
 * port is read back from *this child's* throwaway profile, so CDP discovery
 * can only ever find the instance we launched — never an already-running
 * app or another test run (which previously shared a fixed port, and could
 * only fail fast, not tell zombie from live).
 */
export async function launchApp({ projectRoot, seed = [] }) {
  const userData = mkdtempSync(join(tmpdir(), `electrocode-ui-${randomUUID()}`));
  const realData = appDataDir();
  for (const file of seed) {
    const from = join(realData, file);
    if (existsSync(from)) copyFileSync(from, join(userData, file));
  }
  sweepOrphanedTestApps(projectRoot);
  let exited = null;
  const child = spawn(
    join(projectRoot, "node_modules", ".bin", "electron"),
    [".", TEST_MARKER, `--remote-debugging-port=0`, `--user-data-dir=${userData}`],
    { cwd: projectRoot, detached: true, stdio: "ignore" }
  );
  child.on("exit", (code) => {
    exited = code;
  });

  const portFile = join(userData, "DevToolsActivePort");
  let port = 0;
  for (let i = 0; i < 150 && !port && !exited; i++) {
    if (existsSync(portFile)) {
      port = Number(readFileSync(portFile, "utf8").split("\n", 1)[0].trim());
    }
    if (!port) await sleep(200);
  }
  if (!port) {
    throw new Error(
      exited !== null
        ? `test app exited (code ${exited}) before opening a DevTools port`
        : `test app did not write ${portFile} in time`
    );
  }

  const base = `http://127.0.0.1:${port}`;
  let targets = null;
  for (let i = 0; i < 100 && !exited; i++) {
    try {
      targets = await (await fetch(`${base}/json`)).json();
      if (targets.some((t) => t.title === "Electrocode")) break;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  return { child, base, userData, port, targets };
}

export async function killApp(child, userData) {
  try {
    if (child?.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  if (userData) rmSync(userData, { recursive: true, force: true });
}

/** Connect a WebSocket to the renderer page. Returns { ws, dispose, errors, evaluate }. */
export function connectRenderer(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const errors = [];
  let seq = 0;
  const pending = new Map();

  const opened = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP websocket error"));
  });

  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      errors.push(
        msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ") || "(console.error)"
      );
    } else if (msg.method === "Runtime.exceptionThrown") {
      errors.push(
        String(
          msg.params.exceptionDetails?.exception?.description ??
            msg.params.exceptionDetails?.text ??
            "uncaught exception"
        )
      );
    }
  };

  function send(method, params = {}) {
    const id = ++seq;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression, { awaitPromise = false, timeout = 120_000 } = {}) {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
      timeout
    });
    if (res.result?.exceptionDetails) {
      throw new Error(res.result.exceptionDetails.exception?.description ?? "evaluate failed");
    }
    return res.result?.result?.value;
  }

  async function dispose() {
    try {
      ws.close();
    } catch {
      /* noop */
    }
  }

  return { opened, evaluate, dispose, errors, send };
}
