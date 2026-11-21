// Agent Skills (https://agentskills.io) support, discovery stage.
//
// A skill is a directory containing a SKILL.md: YAML frontmatter with a
// `name` (lowercase-hyphen, matching the directory name) and a
// `description` (what it does and when to use it), then Markdown
// instructions. Skills follow the spec's progressive disclosure: only the
// name + description + SKILL.md path are advertised into the system prompt
// (~100 tokens each); when a task matches, the model activates the skill
// itself by reading that path with the `read` tool, and any
// scripts/references/assets load only as the instructions call for them.
//
// Sources mirror AGENTS.md: a user-global `~/.agents/skills/` (overridable
// via ELECTROCODE_AGENTS_DIR, shared with agents-md.ts) plus every
// ancestor's `.agents/skills/` from the working directory up. Nearest wins:
// a project skill shadows an ancestor's or the global one of the same name.
//
// A SKILL.md that fails to parse is skipped from the prompt (a broken
// description must not teach the model wrong triggers) and reported through
// skillsStatus() — the UI badge shows failures.
//
// Electron-free on purpose: unit-tested in plain Node.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Extension, PromptInput } from "@earendil-works/pi-durable";
import { globalAgentsMdDir } from "./agents-md.js";

export const SKILL_FILE_NAME = "SKILL.md";
export const SKILLS_DIR_NAME = "skills";
/** Spec caps, enforced at parse time. */
export const SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;
/** Cap on the whole advertised list so a huge tree cannot flood the prompt. */
export const SKILLS_RENDER_MAX_BYTES = 16_000;
const SKILL_FILE_MAX_BYTES = 128_000;

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export type Skill = {
  name: string;
  description: string;
  /** Absolute path of the SKILL.md — what the model is told to read. */
  path: string;
  /** The skill's directory; SKILL.md file references are relative to it. */
  dir: string;
  scope: "project" | "global";
};

export type SkillFailure = {
  dir: string;
  reason: string;
};

export type SkillsFound = {
  skills: Skill[];
  failures: SkillFailure[];
};

type TopField = { value: string; block: boolean };

/**
 * Read the top-level scalar fields of one frontmatter block, enough of YAML
 * for the spec's fields: plain, quoted, and `>`/`|` folded values (folded to
 * spaces — the advertised fields are prose). Nested maps (metadata) and
 * their indented lines are ignored.
 */
function frontmatterFields(block: string): Map<string, TopField> {
  const fields = new Map<string, TopField>();
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(name|description|license|compatibility|metadata|allowed-tools)\s*:\s*(.*)$/);
    if (!match) continue;
    const [, key, rawRest] = match;
    const rest = rawRest.trim();
    if (/^[>|][-+]?$/.test(rest)) {
      // A folded/literal block scalar: consume the indented lines below.
      const collected: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) {
        collected.push(lines[++i].trim());
      }
      fields.set(key, { value: collected.join(" ").trim(), block: true });
    } else if (rest) {
      const quoted = rest.match(/^"([^"]*)"$/) ?? rest.match(/^'([^']*)'$/);
      fields.set(key, { value: quoted ? quoted[1] : rest, block: false });
    }
  }
  return fields;
}

export type SkillParse =
  | { ok: true; name: string; description: string }
  | { ok: false; error: string };

/** Parse one SKILL.md against the spec; `dirName` is the skill directory. */
export function parseSkillMarkdown(text: string, dirName: string): SkillParse {
  const front = text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
  if (!front) return { ok: false, error: "missing YAML frontmatter" };
  const fields = frontmatterFields(front[1]);
  const declaredName = fields.get("name")?.value.trim() ?? "";
  const name = declaredName || dirName;
  if (!name) return { ok: false, error: "no name field and no directory name" };
  if (name.length > SKILL_NAME_MAX) {
    return { ok: false, error: `name exceeds ${SKILL_NAME_MAX} characters` };
  }
  if (!NAME_PATTERN.test(name)) {
    return { ok: false, error: `name "${name}" must be lowercase letters, numbers, and single hyphens` };
  }
  if (name !== dirName) {
    return { ok: false, error: `name "${name}" does not match directory "${dirName}"` };
  }
  const description = (fields.get("description")?.value ?? "").replace(/\s+/g, " ").trim();
  if (!description) return { ok: false, error: "missing description field" };
  return {
    ok: true,
    name,
    description:
      description.length > SKILL_DESCRIPTION_MAX
        ? `${description.slice(0, SKILL_DESCRIPTION_MAX - 1)}…`
        : description
  };
}

/** Each `.agents/skills/` from `start` up to the filesystem root, closest first. */
export function collectSkillSearchDirs(start: string): string[] {
  const all: string[] = [];
  let dir = start;
  for (;;) {
    all.push(join(dir, ".agents", SKILLS_DIR_NAME));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return all;
}

function scanSkillsDir(skillsDir: string, scope: "project" | "global", out: SkillsFound): void {
  let entries;
  try {
    if (!statSync(skillsDir).isDirectory()) return;
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return; // no skills at this level
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = join(skillsDir, entry.name);
    const path = join(dir, SKILL_FILE_NAME);
    if (!existsSync(path)) continue; // not a skill directory
    try {
      if (statSync(path).size > SKILL_FILE_MAX_BYTES) {
        out.failures.push({ dir, reason: `SKILL.md exceeds ${SKILL_FILE_MAX_BYTES} bytes` });
        continue;
      }
      const parsed = parseSkillMarkdown(readFileSync(path, "utf8"), entry.name);
      if (parsed.ok) {
        out.skills.push({ name: parsed.name, description: parsed.description, path, dir, scope });
      } else {
        out.failures.push({ dir, reason: parsed.error });
      }
    } catch (error) {
      out.failures.push({ dir, reason: error instanceof Error ? error.message : String(error) });
    }
  }
}

/**
 * Every skill advertised for `cwd`: project levels closest first, then the
 * user-global directory. Names are claimed in that order, so a project skill
 * shadows an ancestor's or the global skill of the same name (a shadowed
 * failure — same directory name — is dropped the same way).
 */
export function collectSkills(cwd: string | undefined): SkillsFound {
  const levels: SkillsFound[] = [];
  if (cwd && dirname(cwd) !== cwd) {
    for (const dir of collectSkillSearchDirs(cwd)) {
      const level: SkillsFound = { skills: [], failures: [] };
      scanSkillsDir(dir, "project", level);
      levels.push(level);
    }
  }
  const globalLevel: SkillsFound = { skills: [], failures: [] };
  scanSkillsDir(join(globalAgentsMdDir(), SKILLS_DIR_NAME), "global", globalLevel);
  levels.push(globalLevel);

  const found: SkillsFound = { skills: [], failures: [] };
  const claimed = new Set<string>();
  for (const level of levels) {
    for (const skill of level.skills) {
      if (claimed.has(skill.name)) continue;
      claimed.add(skill.name);
      found.skills.push(skill);
    }
    for (const failure of level.failures) {
      const key = failure.dir.split("/").pop() ?? failure.dir;
      if (claimed.has(key)) continue;
      claimed.add(key);
      found.failures.push(failure);
    }
  }
  return found;
}

export type SkillsStatus = {
  count: number;
  /** Directories that look like skills but failed to parse — badge material. */
  failed: SkillFailure[];
};

export function detectSkills(cwd: string | undefined): SkillsStatus {
  const { skills, failures } = collectSkills(cwd);
  return { count: skills.length, failed: failures };
}

/** The system-prompt section advertising the detected skills; none → undefined. */
export function renderSkills(cwd: string | undefined): string | undefined {
  const { skills } = collectSkills(cwd);
  if (skills.length === 0) return undefined;
  const head =
    "A skill is a folder of instructions and resources for a specific kind of task. " +
    "When a task matches a skill's description, read that skill's SKILL.md at the " +
    "path shown with the read tool and follow it; file paths inside a SKILL.md are " +
    "relative to the skill's folder.";
  const lines: string[] = [];
  let bytes = head.length;
  let omitted = 0;
  for (const skill of skills) {
    const line = `- ${skill.name} — ${skill.description}\n  ${skill.path}`;
    if (bytes + line.length + 2 > SKILLS_RENDER_MAX_BYTES) {
      omitted++;
      continue;
    }
    bytes += line.length + 2;
    lines.push(line);
  }
  const parts = [head, "", lines.join("\n")];
  if (omitted > 0) {
    parts.push(
      "",
      `(${omitted} more skill${omitted === 1 ? "" : "s"} omitted from this list; ` +
        "their folders live under .agents/skills directories)"
    );
  }
  return parts.join("\n");
}

/**
 * The harness extension advertising skills in the system prompt. Installed
 * in the registry once at startup and selected by default (subagents
 * included); it renders on every request preparation, so new or edited
 * skills are live without reconfiguration.
 */
export function createSkillsExtension(): Extension {
  return {
    name: "electrocode.skills",
    sections: [
      {
        key: "skills",
        render: (input: PromptInput) => renderSkills(input.agent?.cwd)
      }
    ]
  };
}
