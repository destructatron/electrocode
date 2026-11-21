// Skills discovery, parsing, shadowing, and prompt advertising — fixtures
// on disk, no harness. The global directory is redirected with
// ELECTROCODE_AGENTS_DIR (shared with agents-md.ts).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  collectSkills,
  detectSkills,
  parseSkillMarkdown,
  renderSkills,
  SKILL_DESCRIPTION_MAX
} from "../src/main/skills.js";

let root: string;
let agentsDir: string; // the fake ~/.agents
let project: string;
let prevAgentsDir: string | undefined;

function writeSkill(base: string, name: string, body: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, body);
  return dir;
}

const valid = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\nInstructions here.\n`;

beforeAll(() => {
  prevAgentsDir = process.env.ELECTROCODE_AGENTS_DIR;
  root = mkdtempSync(join(tmpdir(), `electrocode-skills-${randomUUID()}`));
  agentsDir = join(root, "home-agents");
  project = join(root, "work", "repo");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  process.env.ELECTROCODE_AGENTS_DIR = agentsDir;
});

afterAll(() => {
  if (prevAgentsDir === undefined) delete process.env.ELECTROCODE_AGENTS_DIR;
  else process.env.ELECTROCODE_AGENTS_DIR = prevAgentsDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(join(agentsDir, "skills"), { recursive: true, force: true });
  rmSync(join(root, "work"), { recursive: true, force: true });
  mkdirSync(project, { recursive: true });
});

describe("parseSkillMarkdown", () => {
  it("accepts the minimal spec shape", () => {
    const parsed = parseSkillMarkdown(valid("pdf-tools", "Handles PDF files."), "pdf-tools");
    expect(parsed).toEqual({ ok: true, name: "pdf-tools", description: "Handles PDF files." });
  });

  it("accepts quoted values", () => {
    const parsed = parseSkillMarkdown(
      `---\nname: "pdf-tools"\ndescription: 'Extract: text, tables, forms'\n---\n`,
      "pdf-tools"
    );
    expect(parsed.ok && parsed.description).toBe("Extract: text, tables, forms");
  });

  it("folds multi-line descriptions (the common >- style)", () => {
    const parsed = parseSkillMarkdown(
      "---\nname: big\ndescription: >-\n  First line of the description\n  continues here.\n---\n",
      "big"
    );
    expect(parsed.ok && parsed.description).toBe(
      "First line of the description continues here."
    );
  });

  it("ignores nested metadata maps without stealing later fields", () => {
    const parsed = parseSkillMarkdown(
      "---\nname: meta\ndescription: real description\nmetadata:\n  author: someone\n  version: \"1.0\"\n---\n",
      "meta"
    );
    expect(parsed.ok && parsed.description).toBe("real description");
  });

  it("falls back to the directory name when name is missing", () => {
    const parsed = parseSkillMarkdown("---\ndescription: no name field\n---\n", "dir-name");
    expect(parsed.ok && parsed.name).toBe("dir-name");
  });

  it("rejects a name that does not match its directory", () => {
    const parsed = parseSkillMarkdown(valid("other-name", "d"), "dir-name");
    expect(!parsed.ok && parsed.error).toContain("does not match directory");
  });

  it("rejects uppercase, leading/trailing, and consecutive hyphens", () => {
    expect(parseSkillMarkdown(valid("PDF-Tools", "d"), "PDF-Tools").ok).toBe(false);
    expect(parseSkillMarkdown(valid("-pdf", "d"), "-pdf").ok).toBe(false);
    expect(parseSkillMarkdown(valid("pdf--tools", "d"), "pdf--tools").ok).toBe(false);
  });

  it("rejects a missing frontmatter block or description", () => {
    expect(parseSkillMarkdown("# no frontmatter", "x").ok).toBe(false);
    expect(parseSkillMarkdown("---\nname: x\n---\n", "x").ok).toBe(false);
  });

  it("caps the description at the spec maximum", () => {
    const parsed = parseSkillMarkdown(valid("long", "d".repeat(3000)), "long");
    expect(parsed.ok && parsed.description.length).toBe(SKILL_DESCRIPTION_MAX);
  });
});

describe("collectSkills", () => {
  it("finds global skills with no working directory", () => {
    writeSkill(join(agentsDir, "skills"), "alpha", valid("alpha", "first skill"));
    const { skills } = collectSkills(undefined);
    expect(skills.map((s) => s.name)).toEqual(["alpha"]);
    expect(skills[0].scope).toBe("global");
  });

  it("walks up project ancestors and prefers the closest", () => {
    const nested = join(project, "pkg", "deep");
    mkdirSync(nested, { recursive: true });
    writeSkill(join(project, ".agents", "skills"), "shared", valid("shared", "project level"));
    writeSkill(join(nested, ".agents", "skills"), "nested-only", valid("nested-only", "deep level"));
    const { skills } = collectSkills(nested);
    expect(skills.map((s) => s.name).sort()).toEqual(["nested-only", "shared"]);
    const deep = skills.find((s) => s.name === "nested-only")!;
    expect(deep.path).toContain(join("deep", ".agents", "skills"));
  });

  it("a project skill shadows the global one of the same name", () => {
    writeSkill(join(agentsDir, "skills"), "review", valid("review", "global review"));
    writeSkill(join(project, ".agents", "skills"), "review", valid("review", "project review"));
    const { skills } = collectSkills(project);
    expect(skills).toHaveLength(1);
    expect(skills[0].scope).toBe("project");
    expect(skills[0].description).toBe("project review");
  });

  it("reports parse failures without advertising them", () => {
    writeSkill(join(agentsDir, "skills"), "broken", "---\nname: broken\n---\nno description\n");
    writeSkill(join(agentsDir, "skills"), "good", valid("good", "fine"));
    const { skills, failures } = collectSkills(undefined);
    expect(skills.map((s) => s.name)).toEqual(["good"]);
    expect(failures).toHaveLength(1);
    expect(failures[0].reason).toContain("description");
  });

  it("a shadowing skill also hides the broken one of the same name", () => {
    writeSkill(join(agentsDir, "skills"), "review", "not frontmatter at all");
    writeSkill(join(project, ".agents", "skills"), "review", valid("review", "project review"));
    const { skills, failures } = collectSkills(project);
    expect(skills).toHaveLength(1);
    expect(failures).toHaveLength(0);
  });

  it("folders without a SKILL.md are not skills", () => {
    mkdirSync(join(agentsDir, "skills", "empty-skill"), { recursive: true });
    expect(collectSkills(undefined).skills).toHaveLength(0);
  });
});

describe("renderSkills", () => {
  it("is undefined when nothing was detected", () => {
    expect(renderSkills(undefined)).toBeUndefined();
    expect(renderSkills(project)).toBeUndefined();
  });

  it("advertises name, description, path, and how to activate", () => {
    const dir = writeSkill(join(agentsDir, "skills"), "pdf-tools", valid("pdf-tools", "Handles PDFs."));
    const text = renderSkills(undefined)!;
    expect(text).toContain("- pdf-tools — Handles PDFs.");
    expect(text).toContain(join(dir, "SKILL.md"));
    expect(text).toContain("read tool");
    expect(text).toContain("relative to the skill's folder");
  });

  it("caps the list size and notes what was omitted", () => {
    const skillsDir = join(agentsDir, "skills");
    for (let i = 0; i < 40; i++) {
      writeSkill(skillsDir, `bulk-${i}`, valid(`bulk-${i}`, "x".repeat(1024)));
    }
    const text = renderSkills(undefined)!;
    expect(text).toContain("omitted from this list");
    expect(text.length).toBeLessThan(20_000);
  });
});

describe("detectSkills", () => {
  it("summarizes counts and failures for the badge", () => {
    writeSkill(join(agentsDir, "skills"), "one", valid("one", "first"));
    writeSkill(join(agentsDir, "skills"), "bad", "nope");
    const status = detectSkills(undefined);
    expect(status.count).toBe(1);
    expect(status.failed).toHaveLength(1);
    expect(status.failed[0].dir).toContain("bad");
  });
});
