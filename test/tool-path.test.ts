/**
 * The PATH the model's commands run with (test/tool-path.test.ts).
 *
 * The pure layers run on fixtures; the shell capture runs a real shell against a
 * throwaway HOME, because the whole point is what rc files contribute.
 */
import { existsSync, mkdtempSync, chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  detectToolPath,
  floorPathEntries,
  joinPathEntries,
  normalizePathEntries,
  parsePathCapture
} from "../src/main/tool-path.js";

const dirs = (...names: string[]): string => names.join(":");

describe("normalizePathEntries", () => {
  it("expands home-prefixed entries and drops ones that name nothing", () => {
    expect(normalizePathEntries("~/.bin:~:$HOME/x:relative::/abs", "/home/u")).toEqual([
      "/home/u/.bin",
      "/home/u",
      "/home/u/x",
      "/abs"
    ]);
  });

  it("keeps first occurrence order so layering survives de-duplication", () => {
    expect(normalizePathEntries("/a:/b:/a:/c", undefined)).toEqual(["/a", "/b", "/c"]);
  });

  it("drops a literal ~ entry when there is no home to expand it against", () => {
    // The shape of a broken rc line such as `export PATH="~/.dotnet/tools:$PATH"`.
    expect(normalizePathEntries("~/.dotnet/tools:/usr/bin", undefined)).toEqual(["/usr/bin"]);
  });

  it("applies Windows path rules when told the value is a Windows PATH", () => {
    expect(normalizePathEntries("C:\\a;~\\bin;relative", "C:\\Users\\u", "win32")).toEqual([
      "C:\\a",
      "C:\\Users\\u\\bin"
    ]);
    expect(joinPathEntries(["C:\\a", "C:\\b"], "win32")).toBe("C:\\a;C:\\b");
  });
});

describe("parsePathCapture", () => {
  it("takes only the wrapped value out of noisy rc output", () => {
    const stdout = `warning: no job control\n___  ______ _\nWelcome, harley\n__electrocode_path_begin__/opt/homebrew/bin:/usr/bin__electrocode_path_end__\nnvm is slow today\n`;
    expect(parsePathCapture(stdout)).toBe("/opt/homebrew/bin:/usr/bin");
  });

  it("returns null when the shell never printed the sentinel", () => {
    expect(parsePathCapture("/usr/bin:/bin")).toBeNull();
    expect(parsePathCapture("__electrocode_path_begin__")).toBeNull();
    expect(parsePathCapture("__electrocode_path_begin____electrocode_path_end__")).toBeNull();
  });
});

describe("floorPathEntries", () => {
  it("appends the curated tool dirs behind the inherited PATH", () => {
    const entries = floorPathEntries({ PATH: "/usr/bin:/bin", HOME: "/home/u" }, "darwin");
    expect(entries.slice(0, 2)).toEqual(["/usr/bin", "/bin"]);
    expect(entries).toContain("/opt/homebrew/bin");
    expect(entries).toContain("/home/u/.local/bin");
  });

  it("leaves a Windows PATH exactly as inherited", () => {
    const inherited = "C:\\Program Files\\nodejs;C:\\Windows";
    expect(floorPathEntries({ PATH: inherited }, "win32")).toEqual(inherited.split(";"));
  });
});

describe("detectToolPath", () => {
  const roots: string[] = [];
  function tempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "electrocode-path-"));
    roots.push(dir);
    return dir;
  }

  afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  });

  it("uses an ELECTROCODE_PATH override outright", async () => {
    const detected = await detectToolPath({
      env: { ELECTROCODE_PATH: dirs("/opt/pinned/bin", "/usr/bin"), PATH: "/usr/bin" },
      platform: "darwin"
    });
    expect(detected.source).toBe("override");
    expect(detected.path).toBe(dirs("/opt/pinned/bin", "/usr/bin"));
  });

  it("inherits without probing on Windows", async () => {
    const inherited = "C:\\Windows;C:\\Program Files\\nodejs";
    const detected = await detectToolPath({
      env: { PATH: inherited, SHELL: "/definitely/not/a/shell" },
      platform: "win32"
    });
    expect(detected.source).toBe("inherited");
    expect(detected.path).toBe(inherited);
    expect(detected.warning).toBeUndefined();
  });

  it("falls back to the floor, with a warning, when the shell is missing", async () => {
    const detected = await detectToolPath({
      env: { PATH: "/usr/bin", HOME: "/home/u", SHELL: "/nonexistent/shell" },
      platform: "linux"
    });
    expect(detected.source).toBe("floor");
    expect(detected.warning).toBeTruthy();
    expect(detected.path.startsWith("/usr/bin")).toBe(true);
    expect(detected.path).toContain("/opt/homebrew/bin");
    expect(detected.path).toContain(join("/home/u", ".local", "bin"));
  });

  it("falls back when the shell hangs instead of answering", async () => {
    const root = tempRoot();
    const sleeper = join(root, "sleepy-shell");
    // `exec` so a kill aimed at the shell takes the sleep with it.
    writeFileSync(sleeper, "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o755 });
    chmodSync(sleeper, 0o755);
    const detected = await detectToolPath({
      env: { PATH: "/usr/bin", HOME: "/home/u" },
      platform: "linux",
      shell: sleeper,
      timeoutMs: 250
    });
    expect(detected.source).toBe("floor");
    expect(detected.warning).toContain("did not finish");
  });

  it("takes PATH from a real login+interactive shell, including rc-file exports", async () => {
    const home = join(tempRoot(), "home");
    mkdirSync(home);
    // A desktop login shell reads `.zprofile`; only an interactive one reads
    // `.zshrc` / `.bashrc`. Both exports must reach the result, so a probe that
    // drops `-i` fails this test.
    const loginDir = join(home, "login-bin");
    const interactiveDir = join(home, "interactive-bin");
    const toolDir = join(home, "noisy-tool-bin");
    for (const dir of [loginDir, interactiveDir, toolDir]) mkdirSync(dir);
    writeFileSync(join(home, ".zprofile"), `export PATH="${loginDir}:$PATH"\n`);
    writeFileSync(join(home, ".zshrc"), `echo "banner from rc"\nexport PATH="${interactiveDir}:$PATH"\n`);
    writeFileSync(join(home, ".bash_profile"), `export PATH="${loginDir}:$PATH"\n`);
    writeFileSync(join(home, ".bashrc"), `echo "banner from rc"\nexport PATH="${interactiveDir}:$PATH"\n`);

    const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
    const detected = await detectToolPath({
      env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell },
      platform: process.platform,
      shell,
      timeoutMs: 10_000
    });

    expect(detected.source).toBe("shell");
    expect(detected.warning).toBeUndefined();
    const entries = detected.path.split(":");
    expect(entries).toContain(loginDir);
    expect(entries).toContain(interactiveDir);
    // The rc banner is noise: it never becomes a PATH entry.
    expect(detected.path).not.toContain("banner");
    // The app's own PATH survives behind the shell's, and nothing duplicates:
    // (macOS path_helper may have reordered system dirs inside the capture,
    // which is the shell's business, so only membership is asserted.)
    expect(entries).toContain("/usr/bin");
    expect(new Set(entries).size).toBe(entries.length);
  });

  it("joins entries with the platform delimiter", () => {
    expect(joinPathEntries(["/a", "/b"])).toBe(dirs("/a", "/b"));
  });
});

describe("the detected PATH reaches the tool shell", () => {
  // Guards the assumption that NodeExecutionEnv's shellEnv lands on children:
  // if that merge changes, every session silently loses its tools again.
  const root = mkdtempSync(join(tmpdir(), "electrocode-env-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), "#!/bin/sh\necho shim-ok\n", { mode: 0o755 });
  chmodSync(join(bin, "node"), 0o755);

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("runs a bare command name found only in shellEnv PATH", async () => {
    const env = new NodeExecutionEnv({ cwd: root, shellEnv: { PATH: bin } });
    let output = "";
    const result = await env.exec(
      "node --version",
      { onOutput: (text: string) => void (output += text) },
      BACKGROUND_CONTEXT
    );
    if (!result.ok) throw result.error;
    expect(result.value.exitCode).toBe(0);
    expect(output.trim()).toBe("shim-ok");
  });
});
