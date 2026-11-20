// AGENTS.md loading: project files are discovered walking up from the working
// directory to the filesystem root (closest first), and a user-global
// AGENTS.md from ~/.agents applies alongside them. Each source is labelled in
// the combined text so the model knows which level a rule comes from.
//
// The global location is pointed at a fixture via ELECTROCODE_AGENTS_DIR so
// the tests are independent of whatever AGENTS.md the developer actually has.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AGENTS_MD_MAX_BYTES,
  AGENTS_MD_NAME,
  collectAgentsMdFiles,
  createAgentsMdExtension,
  detectAgentsMd,
  renderAgentsMd
} from "../src/main/agents-md.js";

let root: string;
let globalHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), `electrocode-agents-md-${randomUUID()}`));
  globalHome = mkdtempSync(join(tmpdir(), `electrocode-agents-global-${randomUUID()}`));
  process.env.ELECTROCODE_AGENTS_DIR = globalHome;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(globalHome, { recursive: true, force: true });
  delete process.env.ELECTROCODE_AGENTS_DIR;
});

function file(path: string, text: string): string {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
}

/** Write the user-global AGENTS.md (into the fixture dir standing in for ~/.agents). */
function globalFile(text: string): string {
  const full = join(globalHome, AGENTS_MD_NAME);
  writeFileSync(full, text);
  return full;
}

describe("collectAgentsMdFiles (project only)", () => {
  it("finds every AGENTS.md up to the root, closest first", () => {
    const ancestor = file("top/AGENTS.md", "ancestor");
    const project = file("top/proj/AGENTS.md", "project");
    const src = join(root, "top", "proj", "src", "deep");
    mkdirSync(src, { recursive: true });

    const found = collectAgentsMdFiles(src);
    expect(found).toEqual([project, ancestor]);
  });

  it("returns an empty list when nothing exists on the path", () => {
    const dir = join(root, "empty", "dir");
    mkdirSync(dir, { recursive: true });
    expect(collectAgentsMdFiles(dir)).toEqual([]);
  });

  it("ignores AGENTS.md directories (not files)", () => {
    const dir = join(root, "weird");
    mkdirSync(join(dir, "AGENTS.md"), { recursive: true });
    expect(collectAgentsMdFiles(dir)).toEqual([]);
  });
});

describe("renderAgentsMd (project)", () => {
  it("combines the files with scope-labelled headers, project first", () => {
    file("top/AGENTS.md", "ancestor rules");
    file("top/proj/AGENTS.md", "project rules");

    const text = renderAgentsMd(join(root, "top", "proj"));
    expect(text).toBeDefined();
    const projectIdx = text!.indexOf("project rules");
    const ancestorIdx = text!.indexOf("ancestor rules");
    expect(projectIdx).toBeGreaterThan(-1);
    expect(ancestorIdx).toBeGreaterThan(projectIdx);
    expect(text).toContain(`## Project AGENTS.md — ${join(root, "top", "proj", "AGENTS.md")}`);
    expect(text).toContain(`## Project AGENTS.md — ${join(root, "top", "AGENTS.md")}`);
  });

  it("returns undefined without a cwd, or when no file exists", () => {
    expect(renderAgentsMd(undefined)).toBeUndefined();
    expect(renderAgentsMd("")).toBeUndefined();
    const dir = join(root, "nowhere");
    mkdirSync(dir, { recursive: true });
    expect(renderAgentsMd(dir)).toBeUndefined();
  });

  it("skips empty files but keeps non-empty siblings", () => {
    file("a/AGENTS.md", "   \n  ");
    file("a/proj/AGENTS.md", "real");
    const text = renderAgentsMd(join(root, "a", "proj"));
    expect(text).toBe(`## Project AGENTS.md — ${join(root, "a", "proj", "AGENTS.md")}\nreal`);
  });

  it("reports oversized files instead of inlining them", () => {
    const big = file("big/AGENTS.md", "x".repeat(AGENTS_MD_MAX_BYTES + 1));
    const text = renderAgentsMd(join(root, "big"));
    expect(text).toContain(`## Project AGENTS.md — ${big}`);
    expect(text).toContain(`(omitted: file exceeds ${AGENTS_MD_MAX_BYTES} bytes)`);
    expect(text).not.toContain("x".repeat(100));
  });
});

describe("renderAgentsMd (global)", () => {
  it("includes the global AGENTS.md before the project files, clearly labelled", () => {
    const proj = file("proj/AGENTS.md", "project rules");
    const glob = globalFile("global rules");

    const text = renderAgentsMd(join(root, "proj"));
    expect(text).toContain(`## Project AGENTS.md — ${proj}`);
    expect(text).toContain(`## Global AGENTS.md — ${glob}`);
    // global (general) is presented before project (specific)
    expect(text!.indexOf("global rules")).toBeLessThan(text!.indexOf("project rules"));
  });

  it("loads the global AGENTS.md on its own when there is no project one", () => {
    const glob = globalFile("only global");
    const dir = join(root, "empty");
    mkdirSync(dir, { recursive: true });
    expect(renderAgentsMd(dir)).toBe(`## Global AGENTS.md — ${glob}\nonly global`);
  });

  it("loads the global AGENTS.md even without a cwd", () => {
    const glob = globalFile("no cwd");
    expect(renderAgentsMd(undefined)).toBe(`## Global AGENTS.md — ${glob}\nno cwd`);
  });

  it("skips an empty global AGENTS.md", () => {
    globalFile("   \n  ");
    const dir = join(root, "empty");
    mkdirSync(dir, { recursive: true });
    expect(renderAgentsMd(dir)).toBeUndefined();
  });

  it("lists the global file once if it sits on the project path", () => {
    globalFile("here");
    const text = renderAgentsMd(globalHome);
    // It is the global file, so it is listed once — as global, not project.
    expect(text).toContain("## Global AGENTS.md");
    expect(text).not.toContain("## Project AGENTS.md");
  });
});

describe("detectAgentsMd (UI status)", () => {
  it("reports none when neither exists", () => {
    const dir = join(root, "empty");
    mkdirSync(dir, { recursive: true });
    expect(detectAgentsMd(dir)).toEqual({ project: [], global: null });
  });

  it("reports project only", () => {
    const proj = file("proj/AGENTS.md", "p");
    expect(detectAgentsMd(join(root, "proj"))).toEqual({ project: [proj], global: null });
  });

  it("reports global only", () => {
    const glob = globalFile("g");
    const dir = join(root, "empty");
    mkdirSync(dir, { recursive: true });
    expect(detectAgentsMd(dir)).toEqual({ project: [], global: glob });
  });

  it("reports both", () => {
    const proj = file("proj/AGENTS.md", "p");
    const glob = globalFile("g");
    const status = detectAgentsMd(join(root, "proj"));
    expect(status.project).toEqual([proj]);
    expect(status.global).toBe(glob);
  });

  it("reports project files closest first", () => {
    const ancestor = file("top/AGENTS.md", "a");
    const project = file("top/proj/AGENTS.md", "p");
    const status = detectAgentsMd(join(root, "top", "proj"));
    expect(status.project).toEqual([project, ancestor]);
  });
});

describe("createAgentsMdExtension", () => {
  it("exposes the section through the extension's render with the agent cwd", async () => {
    file("proj/AGENTS.md", "be nice to the compiler");
    const extension = createAgentsMdExtension();
    expect(extension.name).toBe("electrocode.agents-md");
    const section = extension.sections![0];
    expect(section.key).toBe("agents-md");

    const rendered = await section.render(
      {
        conversationId: 1,
        agent: { cwd: join(root, "proj") },
        env: undefined,
        shown: {},
        read: {}
      } as never,
      {} as never
    );
    expect(rendered).toContain("be nice to the compiler");
    expect(rendered).toContain("Project AGENTS.md");

    const none = await section.render(
      { conversationId: 1, agent: {}, env: undefined, shown: {}, read: {} } as never,
      {} as never
    );
    expect(none).toBeUndefined();
  });
});
