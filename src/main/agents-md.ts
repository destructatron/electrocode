// AGENTS.md support, the way other coding harnesses do it: walk up from the
// session's working directory to the filesystem root and feed every project
// AGENTS.md found to the model, closest first (project-local rules come
// before ancestor context). On top of that, a user-global AGENTS.md from
// ~/.agents (the user directory on Windows) applies to every session,
// regardless of the working directory.
//
// Each source is labelled in the prompt (project vs. global) so the model
// knows which level a rule comes from. The section renders on every request
// preparation, so edits and directory changes are picked up live.
//
// Electron-free on purpose: unit-tested in plain Node.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Extension, PromptInput } from "@earendil-works/pi-durable";
import type { AgentsMdStatus } from "@shared/ipc.js";

export type { AgentsMdStatus };

export const AGENTS_MD_NAME = "AGENTS.md";
/** Per-file cap so a runaway file cannot blow up the system prompt. */
export const AGENTS_MD_MAX_BYTES = 100_000;

/**
 * The user-global AGENTS.md directory: ~/.agents on Mac/Linux,
 * <user directory>/.agents on Windows (os.homedir() resolves both). Tests
 * point it at a fixture via ELECTROCODE_AGENTS_DIR.
 */
export function globalAgentsMdDir(): string {
  return process.env.ELECTROCODE_AGENTS_DIR ?? join(homedir(), ".agents");
}

export function globalAgentsMdPath(): string {
  return join(globalAgentsMdDir(), AGENTS_MD_NAME);
}

/**
 * Every project AGENTS.md on the path from `start` up to (and including) the
 * filesystem root, closest first. Missing parents are skipped silently.
 */
export function collectAgentsMdFiles(start: string): string[] {
  const found: string[] = [];
  let dir = start;
  for (;;) {
    const file = join(dir, AGENTS_MD_NAME);
    try {
      if (statSync(file).isFile()) found.push(file);
    } catch {
      /* no AGENTS.md in this directory */
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached the filesystem root
    dir = parent;
  }
  return found;
}

export type AgentsMdScope = "project" | "global";

export type AgentsMdSource = {
  path: string;
  scope: AgentsMdScope;
};

/**
 * Every AGENTS.md that applies to `cwd`: the user-global one (which applies to
 * every project) first, then the project files (walk up, closest first). Each
 * is tagged with its scope. The global file is included even when there is no
 * cwd, and is never listed twice if it also sits on the project path — in
 * that case it is reported once, as global.
 */
export function collectAgentsMdSources(cwd: string | undefined): AgentsMdSource[] {
  const globalPath = globalAgentsMdPath();
  const projectPaths: string[] = [];
  if (cwd && isAbsolute(cwd)) {
    for (const path of collectAgentsMdFiles(cwd)) projectPaths.push(path);
  }
  const sources: AgentsMdSource[] = [];
  try {
    if (statSync(globalPath).isFile()) sources.push({ path: globalPath, scope: "global" });
  } catch {
    /* no global AGENTS.md */
  }
  for (const path of projectPaths) {
    if (path === globalPath) continue; // already listed as the global file
    sources.push({ path, scope: "project" });
  }
  return sources;
}

export function detectAgentsMd(cwd: string | undefined): AgentsMdStatus {
  const sources = collectAgentsMdSources(cwd);
  return {
    project: sources.filter((s) => s.scope === "project").map((s) => s.path),
    global: sources.find((s) => s.scope === "global")?.path ?? null
  };
}

/** The combined, scope-labelled AGENTS.md text, or `undefined` when none exist. */
export function renderAgentsMd(cwd: string | undefined): string | undefined {
  const sources = collectAgentsMdSources(cwd);
  const parts: string[] = [];
  for (const { path, scope } of sources) {
    const label = scope === "global" ? "Global AGENTS.md" : "Project AGENTS.md";
    try {
      if (statSync(path).size > AGENTS_MD_MAX_BYTES) {
        parts.push(`## ${label} — ${path}\n(omitted: file exceeds ${AGENTS_MD_MAX_BYTES} bytes)`);
        continue;
      }
      const text = readFileSync(path, "utf8").trim();
      if (text) parts.push(`## ${label} — ${path}\n${text}`);
    } catch {
      /* unreadable file — skip it */
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/**
 * The harness extension that injects the combined AGENTS.md text into the
 * system prompt. Installed in the registry once at startup; every installed
 * extension is selected by default, so it applies to every conversation.
 */
export function createAgentsMdExtension(): Extension {
  return {
    name: "electrocode.agents-md",
    sections: [
      {
        key: "agents-md",
        render: (input: PromptInput) => renderAgentsMd(input.agent?.cwd)
      }
    ]
  };
}
