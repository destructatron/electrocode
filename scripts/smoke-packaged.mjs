// Smoke test for a PACKAGED app (dist/): launches the built binary with
// remote debugging in a throwaway user-data dir, connects to the renderer
// over CDP, and verifies the bridge + runtime + database all work inside
// the asar/installed layout — the parts a plain `npm start` would mask.
//
// Usage: npm run package:mac && node scripts/smoke-packaged.mjs
// (or: node scripts/smoke-packaged.mjs <path-to-app-binary>)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBinary() {
  if (process.argv[2]) return process.argv[2];
  const arch = process.arch;
  const candidates =
    process.platform === "darwin"
      ? [
          join("dist", `mac-${arch}`, "Electrocode.app", "Contents", "MacOS", "Electrocode"),
          join("dist", "mac", "Electrocode.app", "Contents", "MacOS", "Electrocode")
        ]
      : process.platform === "win32"
        ? [join("dist", "win-unpacked", "Electrocode.exe")]
        : [join("dist", "linux-unpacked", "electrocode")];
  for (const rel of candidates) {
    const full = join(root, rel);
    if (existsSync(full)) return full;
  }
  console.error("Could not find a packaged binary in dist/ — build one first (npm run package:mac).");
  process.exit(1);
}

const binary = findBinary();
// 0 = let Chromium pick a free ephemeral port and record it in
// <userData>/DevToolsActivePort (read back below), so a normally running
// app — or a concurrent test run — can never collide with us.
// SMOKE_PORT forces a fixed port for manual attaching.
const requestedPort = Number(process.env.SMOKE_PORT ?? 0);
// Keep in sync with src/main/index.ts: marks this as a test-driven instance
// (skips the single-instance lock) and lets orphan sweeps target it by argv.
const TEST_MARKER = "--electrocode-test-run";
const userData = mkdtempSync(join(tmpdir(), `electrocode-smoke-${Date.now()}`));
const child = spawn(
  binary,
  [TEST_MARKER, `--remote-debugging-port=${requestedPort}`, `--user-data-dir=${userData}`],
  {
    detached: true,
    stdio: "ignore"
  }
);

let port = requestedPort;
if (!port) {
  const portFile = join(userData, "DevToolsActivePort");
  for (let i = 0; i < 150 && !port; i++) {
    if (existsSync(portFile)) {
      port = Number(readFileSync(portFile, "utf8").split("\n", 1)[0].trim()) || 0;
    }
    if (!port) await sleep(200);
  }
  if (!port) {
    console.error("packaged app did not write DevToolsActivePort in time");
    process.exit(1);
  }
}
const base = `http://127.0.0.1:${port}`;
let wsUrl = null;
for (let i = 0; i < 100 && !wsUrl; i++) {
  try {
    const targets = await (await fetch(`${base}/json`)).json();
    const page = targets.find((t) => t.type === "page" && t.title === "Electrocode");
    if (page) wsUrl = page.webSocketDebuggerUrl;
  } catch {
    /* not up yet */
  }
  if (!wsUrl) await sleep(300);
}

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

try {
  if (!wsUrl) {
    check("app window reachable over CDP", false);
  } else {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("websocket error"));
    });
    let seq = 0;
    const pending = new Map();
    const errors = [];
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
        errors.push(String(msg.params.exceptionDetails?.exception?.description ?? "uncaught"));
      }
    };
    const send = (method, params = {}) => {
      const id = ++seq;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    };
    const evaluate = async (expression) => {
      const res = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (res.result?.exceptionDetails) {
        throw new Error(res.result.exceptionDetails.exception?.description ?? "evaluate failed");
      }
      return res.result?.result?.value;
    };

    // give the renderer a moment to mount
    await sleep(1500);
    check("renderer mounted (sidebar present)", await evaluate(`!!document.querySelector("nav.sidebar")`));
    check("bridge object present", await evaluate(`!!window.electrocode`));

    let sessions;
    try {
      sessions = await evaluate(`window.electrocode.sessions.list()`);
    } catch (error) {
      check("sessions.list() through packaged main process", false, String(error));
    }
    if (sessions !== undefined) {
      check("sessions.list() through packaged main process", Array.isArray(sessions));
    }
    const settings = await evaluate(`window.electrocode.settings.get()`).catch((error) => ({ error: String(error) }));
    check("settings.get() resolves", !!settings && !settings.error, settings?.model?.modelId ? `default model: ${settings.model.provider}/${settings.model.modelId}` : "");
    const status = await evaluate(`window.electrocode.agentsMd.status(null)`).catch((error) => ({ error: String(error) }));
    check("agentsMd.status() resolves", !!status && !status.error);
    const providers = await evaluate(`window.electrocode.providers.list()`).catch((error) => ({ error: String(error) }));
    check("providers.list() resolves", !!providers && !providers.error, Array.isArray(providers) ? `${providers.length} provider(s)` : "");

    check("no renderer console errors/exceptions", errors.length === 0, errors.join(" | "));
    ws.close();
  }
} finally {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  rmSync(userData, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nPackaged app smoke test: OK" : `\nPackaged app smoke test: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
