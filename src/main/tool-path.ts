/**
 * The PATH handed to every command the model runs.
 *
 * An app started from the desktop inherits launchd's PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), not the user's, because no shell ever ran
 * to set it up. And pi-durable's `bash` tool runs `/bin/bash -c`, a non-login,
 * non-interactive shell, which sources neither `.zprofile` nor `.zshrc`. So the
 * tool PATH has to be built here and passed into the child environment — no
 * shell startup file will do it.
 *
 * Three layers, highest first: an exact `ELECTROCODE_PATH` override (tests and
 * anyone who wants to pin it), the user's own login+interactive shell, then a
 * curated floor. The `-i` flag matters: on macOS Homebrew lands in `.zprofile`,
 * which `-l` alone catches, but version managers and language toolchains are
 * conventionally exported from `.zshrc`, which only an interactive shell reads.
 */
import { spawn } from "node:child_process";
import {
  delimiter as POSIX_DELIMITER,
  isAbsolute as posixIsAbsolute,
  join as posixJoin,
  win32 as win32Path
} from "node:path";

/** How the PATH was obtained. */
export type ToolPathSource =
  /** The exact `ELECTROCODE_PATH` value. */
  | "override"
  /** Detected from the user's login+interactive shell. */
  | "shell"
  /** Inherited PATH plus the curated floor, because detection failed. */
  | "floor"
  /** Inherited PATH unchanged (Windows, where it is already correct). */
  | "inherited";

export type ToolPath = {
  /** The value to hand child processes; empty only when nothing is known. */
  path: string;
  source: ToolPathSource;
  /** The shell the value was captured from. */
  shell?: string;
  /** Why detection fell back; the reason a command's PATH is the floor. */
  warning?: string;
};

export type DetectOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Override the shell to probe; a test seam, and the `SHELL` fallback. */
  shell?: string;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 5000;
const MAX_CAPTURE_BYTES = 64_000;
const CAPTURE_BEGIN = "__electrocode_path_begin__";
const CAPTURE_END = "__electrocode_path_end__";
const CAPTURE_SCRIPT = `printf '${CAPTURE_BEGIN}%s${CAPTURE_END}' "$PATH"`;

/**
 * Path rules for the platform being described, not the one running the code:
 * the value being cleaned may belong to a Windows PATH, and a test on macOS has
 * to be able to say so.
 */
function rules(platform: NodeJS.Platform) {
  const windows = platform === "win32";
  return {
    delimiter: windows ? win32Path.delimiter : POSIX_DELIMITER,
    isAbsolute: (entry: string): boolean => (windows ? win32Path.isAbsolute(entry) : posixIsAbsolute(entry)),
    join: (...parts: string[]): string => (windows ? win32Path.join(...parts) : posixJoin(...parts))
  };
}

/** Prefixes an rc file may leave unexpanded in a PATH entry. */
const HOME_PREFIXES = ["$HOME", "~"] as const;

/** Home as the running platform names it. */
function homeDir(env: NodeJS.ProcessEnv): string | undefined {
  return env.HOME ?? env.USERPROFILE;
}

/** Where a GUI-launched app finds installed tools when the shell didn't say. */
function curatedDirs(home: string | undefined, platform: NodeJS.Platform): string[] {
  const dirs = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"];
  if (home) dirs.push(rules(platform).join(home, ".local", "bin"));
  return dirs;
}

/**
 * Split, expand, and de-duplicate a PATH value: first occurrence wins, so the
 * caller's layering survives. Entries that cannot name a program are dropped —
 * an empty field, a relative path, or an rc line that wrote `~/bin` where the
 * shell should have expanded it.
 */
export function normalizePathEntries(
  value: string | undefined,
  home?: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const { delimiter, isAbsolute, join } = rules(platform);
  const entries: string[] = [];
  for (const raw of (value ?? "").split(delimiter)) {
    let entry = raw.trim();
    if (!entry) continue;
    // `~/x`, `~\x`, `$HOME/x` reach here unexpanded only when an rc line quoted
    // them; a literal `~` entry is dropped, because it names no program.
    const prefix = HOME_PREFIXES.find(
      (candidate) => entry === candidate || /^(?:\/|\\)/.test(entry.slice(candidate.length))
    );
    if (prefix) {
      if (!home) continue;
      const rest = entry.slice(prefix.length).replace(/^[/\\]+/, "");
      entry = rest ? join(home, rest) : home;
    }
    if (!isAbsolute(entry)) continue;
    if (!entries.includes(entry)) entries.push(entry);
  }
  return entries;
}

export function joinPathEntries(
  entries: readonly string[],
  platform: NodeJS.Platform = process.platform
): string {
  return entries.join(rules(platform).delimiter);
}

/** The PATH printed by a shell that ignores the floor, in priority order. */
export function floorPathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const inherited = normalizePathEntries(env.PATH, homeDir(env), platform);
  if (platform === "win32") return inherited;
  const extras = curatedDirs(homeDir(env), platform).filter((dir) => !inherited.includes(dir));
  return [...inherited, ...extras];
}

/**
 * The captured PATH between the sentinels, or null. The shell's rc files are
 * allowed to print anything they like, so only the wrapped value counts.
 */
export function parsePathCapture(stdout: string): string | null {
  const begin = stdout.lastIndexOf(CAPTURE_BEGIN);
  if (begin < 0) return null;
  const rest = stdout.slice(begin + CAPTURE_BEGIN.length);
  const end = rest.indexOf(CAPTURE_END);
  if (end < 0) return null;
  return rest.slice(0, end).trim() || null;
}

function captureFromShell(
  shell: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ path?: string; warning?: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, ["-ilc", CAPTURE_SCRIPT], { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ warning: `could not start ${shell}: ${(error as Error).message}` });
      return;
    }
    let captured = "";
    let settled = false;
    const stop = (reason?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve(reason ? { warning: reason } : {});
    };
    const timer = setTimeout(() => stop(`${shell} did not finish within ${timeoutMs}ms`), timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      captured += chunk.toString();
      if (captured.length > MAX_CAPTURE_BYTES) stop(`${shell} printed more than ${MAX_CAPTURE_BYTES} bytes`);
    });
    child.stderr?.resume();
    child.on("error", (error) => stop(`${shell}: ${error.message}`));
    child.on("close", (code) => {
      const path = parsePathCapture(captured);
      resolve(path ? { path } : { warning: `${shell} reported no PATH (exit ${code ?? "signal"})` });
    });
  });
}

/** Build the PATH for model commands; never throws — every failure falls back. */
export async function detectToolPath(options: DetectOptions = {}): Promise<ToolPath> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const override = normalizePathEntries(env.ELECTROCODE_PATH, homeDir(env), platform);
  if (override.length > 0) return { path: joinPathEntries(override, platform), source: "override" };

  // Windows inherits a usable PATH from the registry, and its shell is not a
  // POSIX login shell worth probing.
  if (platform === "win32")
    return { path: joinPathEntries(floorPathEntries(env, platform), platform), source: "inherited" };

  const shell = options.shell ?? env.SHELL ?? "/bin/zsh";
  const captured = await captureFromShell(shell, env, timeoutMs);
  const entries = normalizePathEntries(captured.path, homeDir(env), platform);
  if (entries.length === 0) {
    const warning = captured.warning ?? `${shell} reported no PATH`;
    return {
      path: joinPathEntries(floorPathEntries(env, platform), platform),
      source: "floor",
      shell,
      warning
    };
  }
  // Anything the shell didn't mention (the app's own entries, the curated
  // floor) stays behind it, so a broken rc line can't remove node from PATH.
  const tail = floorPathEntries(env, platform).filter((dir) => !entries.includes(dir));
  return { path: joinPathEntries([...entries, ...tail], platform), source: "shell", shell };
}
