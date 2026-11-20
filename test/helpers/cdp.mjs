// CDP driver for the app-ui test: launches the built Electron app with
// remote debugging in an isolated user-data dir, connects to the renderer,
// and offers evaluate() plus a console-error collector.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { appDataDir } from "./pi.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Launch the built app. `seed` copies these files from the developer's real
 * app data dir into the temp profile *before* the app starts, so the UI
 * tests run against the same saved settings/keys the developer uses (the
 * live tests are gated on the saved default model).
 */
export async function launchApp({ port, projectRoot, seed = [] }) {
  const userData = mkdtempSync(join(tmpdir(), `electrocode-ui-${randomUUID()}`));
  const realData = appDataDir();
  for (const file of seed) {
    const from = join(realData, file);
    if (existsSync(from)) copyFileSync(from, join(userData, file));
  }
  // Fail fast when a stale test app (e.g. from an interrupted run — the child
  // is detached, so killing vitest does not kill it) still owns the debugging
  // port: without this, the CDP probe below would connect to the zombie and
  // the test would silently drive the wrong app.
  try {
    await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(1000) });
    throw new Error(
      `remote debugging port ${port} is already in use — a stale test app is still running (an interrupted run leaves it behind); kill it (pkill -f "remote-debugging-port=${port}") and re-run`
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("remote debugging port")) throw error;
    /* port free (fetch rejected) — or the probe itself failed; continue */
  }
  const child = spawn(
    join(projectRoot, "node_modules", ".bin", "electron"),
    [".", `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`],
    { cwd: projectRoot, detached: true, stdio: "ignore" }
  );
  const base = `http://127.0.0.1:${port}`;
  let targets = null;
  for (let i = 0; i < 100; i++) {
    try {
      targets = await (await fetch(`${base}/json`)).json();
      if (targets.some((t) => t.title === "Electrocode")) break;
    } catch {
      /* not up yet */
    }
    await sleep(300);
  }
  return { child, base, userData, targets };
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
