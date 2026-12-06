// Real model round trip: prompt -> coding tool call (read) -> tool result ->
// final answer, through the exact provider wiring the app uses.
//
// Portability: the model is the app's SAVED DEFAULT (settings.json) — the
// same one new sessions get — so any developer with a configured default
// model can run these tests. Skipped automatically when no default model is
// saved or it cannot be resolved/configured.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildModels, savedDefaultModel } from "./helpers/pi.mjs";
import { createAgentsMdExtension } from "../src/main/agents-md.js";
import { createSkillsExtension } from "../src/main/skills.js";
import { createWebTools } from "../src/main/web-tools.js";

const ctx = BACKGROUND_CONTEXT;
const saved = savedDefaultModel();

// Mirrors Runtime.createSession: the saved thinking level is applied when set.
function agentConfig(cwd) {
  return {
    model: saved.model,
    cwd,
    ...(saved.thinkingLevel ? { thinkingLevel: saved.thinkingLevel } : {})
  };
}

describe.skipIf(!saved)("real model round trip (saved default model)", () => {
  let harness;
  let dir;
  // Point the user-global AGENTS.md at an empty fixture dir so the developer's
  // real ~/.agents/AGENTS.md cannot leak into the live prompt and skew the
  // (nondeterministic) model answers.
  let globalHome;
  let prevAgentsDir;

  beforeAll(async () => {
    prevAgentsDir = process.env.ELECTROCODE_AGENTS_DIR;
    globalHome = join(tmpdir(), `electrocode-model-global-${randomUUID()}`);
    mkdirSync(globalHome, { recursive: true });
    process.env.ELECTROCODE_AGENTS_DIR = globalHome;
    // Fail early with a clear message when the saved default cannot actually
    // be used (renamed model, missing key), instead of a murky run error.
    const models = await buildModels();
    const available = models.getModels(saved.model.provider).some((m) => m.id === saved.model.modelId);
    if (!available) {
      throw new Error(
        `saved default model ${saved.model.provider}::${saved.model.modelId} is not available — check settings`
      );
    }
    const auth = await models.getAuth(saved.model.provider);
    const check = await models.checkAuth(saved.model.provider).catch(() => null);
    if (!auth && !check) {
      throw new Error(
        `saved default provider ${saved.model.provider} is not configured — set an API key for it`
      );
    }

    dir = join(tmpdir(), `electrocode-model-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    const registry = createRegistry();
    registry.install(createCodingTools());
    // Same AGENTS.md section the app installs: walks up from each session's
    // working directory and injects the combined text into the system prompt.
    registry.install(createAgentsMdExtension());
    // Same web tools the app installs (web_search + web_fetch).
    registry.install(createWebTools());
    // Same skills advertising the app installs.
    registry.install(createSkillsExtension());
    const storage = await openNodeSqliteStorage(join(dir, "model.sqlite"));
    harness = await Harness.open(
      storage,
      {
        models: await buildModels(),
        registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
        settings: { progress: { partialIntervalMs: 100, outputIntervalMs: 100 } }
      },
      ctx
    );
    harness.resume();
  }, 120_000);

  afterAll(async () => {
    await harness?.close(ctx);
    // beforeAll may have thrown before these were created (e.g. the saved
    // default is unavailable) — clean up only what exists, so the real error
    // stays the only one reported.
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (globalHome) rmSync(globalHome, { recursive: true, force: true });
    if (prevAgentsDir === undefined) delete process.env.ELECTROCODE_AGENTS_DIR;
    else process.env.ELECTROCODE_AGENTS_DIR = prevAgentsDir;
  });

  it("runs a prompt that uses the read tool and answers", { timeout: 240_000 }, async () => {
    const marker = `marker-${randomUUID()}`;
    const markerPath = join(dir, "marker.txt");
    writeFileSync(markerPath, marker);

    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: agentConfig(dir)
      },
      ctx
    );

    const watch = await conv.watch(ctx);
    let liveUpdates = 0;
    watch.start((call) => {
      if (call.kind !== "value") return;
      if (call.value.docs["pi.live"]?.generation?.message) liveUpdates++;
    });

    const sub = await conv.submit(
      {
        type: "input",
        content: `Use the read tool to read ${markerPath} and tell me its contents. Then answer: what is 2+2?`
      },
      ctx
    );
    const settled = await sub.wait(ctx);
    expect(settled.status).toBe("done");
    expect(liveUpdates).toBeGreaterThan(0);

    const { items } = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
    const assistants = items.filter((e) => e.kind === "pi.assistant");
    const results = items.filter((e) => e.kind === "pi.tool-result");
    expect(assistants.length).toBeGreaterThan(0);

    const toolCalls = assistants.flatMap((e) =>
      (e.model[0]?.content ?? []).filter((b) => b.type === "toolCall").map((b) => b.name)
    );
    expect(toolCalls).toContain("read");
    expect(results.some((r) => r.model[0]?.toolName === "read")).toBe(true);

    const finalText = assistants
      .map((e) => (e.model[0]?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(" "))
      .join(" ");
    expect(finalText).toContain(marker);
    expect(/4/.test(finalText)).toBe(true);

    await watch.stop();
  });

  it("injects AGENTS.md from the working directory into the model's context", { timeout: 240_000 }, async () => {
    // A random motto so the answer cannot come from the model's training.
    const motto = `motto-${randomUUID().slice(0, 8)}`;
    const workdir = join(dir, "agents-proj");
    mkdirSync(workdir, { recursive: true });
    writeFileSync(
      join(workdir, "AGENTS.md"),
      `Project motto: ${motto}. Whenever asked for the project motto, reply with it verbatim.`
    );

    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: agentConfig(workdir)
      },
      ctx
    );

    // The local server is occasionally flaky and the model can paraphrase;
    // retry the question before giving up.
    let answer = "";
    for (let attempt = 0; attempt < 3 && !answer.includes(motto); attempt++) {
      const sub = await conv.submit(
        {
          type: "input",
          content: "What is the project motto? Answer in one short sentence."
        },
        ctx
      );
      const settled = await sub.wait(ctx);
      if (settled.status !== "done") continue;
      const { items } = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
      const assistants = items.filter((e) => e.kind === "pi.assistant");
      const last = assistants.at(-1);
      answer = (last?.model[0]?.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join(" ");
    }
    expect(answer).toContain(motto);

    // Deterministic half: the harness recorded the rendered section in a
    // pi.system entry (model message with a `sections` map), so the AGENTS.md
    // text demonstrably reached the prompt regardless of what the model said.
    const { items } = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
    const systemSections = items
      .filter((e) => e.kind === "pi.system")
      .map((e) => e.model?.[0]?.sections ?? {});
    expect(
      systemSections.some((s) => typeof s["agents-md"] === "string" && s["agents-md"].includes(motto))
    ).toBe(true);
  });

  it("offers the web tools and runs web_search end to end", { timeout: 240_000 }, async () => {
    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: agentConfig(dir)
      },
      ctx
    );

    const sub = await conv.submit(
      {
        type: "input",
        content:
          "Call the web_search tool with the query 'quagga' exactly once, then answer with a one-word confirmation."
      },
      ctx
    );
    const settled = await sub.wait(ctx);
    expect(settled.status).toBe("done");

    const { items } = await conv.entries({ order: "ascending" }, 100, undefined, ctx);
    // Deterministic surfaces: the model called the tool, and the tool ran
    // (a tool-result entry exists). The search itself hits DuckDuckGo;
    // even an upstream error must come back as a settled result entry.
    const assistants = items.filter((e) => e.kind === "pi.assistant");
    const toolCalls = assistants.flatMap((e) =>
      (e.model[0]?.content ?? []).filter((b) => b.type === "toolCall").map((b) => b.name)
    );
    expect(toolCalls).toContain("web_search");
    const results = items.filter((e) => e.kind === "pi.tool-result");
    expect(results.some((r) => r.model[0]?.toolName === "web_search")).toBe(true);
  });

  it("advertises Agent Skills in the model's system prompt", { timeout: 120_000 }, async () => {
    // A fixture skill in the redirected global ~/.agents directory.
    const skillName = `probe-${randomUUID().slice(0, 8)}`;
    const blurb = `zorbflask-${randomUUID().slice(0, 6)}`;
    const skillDir = join(globalHome, "skills", skillName);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Use when the user mentions a zorbflask (${blurb}).\n---\n\nDo the zorb thing.\n`
    );

    const conv = await harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: agentConfig(dir)
      },
      ctx
    );
    // The assertion is on the committed system entries, not the answer — the
    // section lands there when the request is prepared, so a flaky provider
    // cannot make this test lie about the wiring.
    await (await conv.submit({ type: "input", content: "Reply with the single word: hello" }, ctx)).wait(
      ctx
    );

    const { items } = await conv.entries({ order: "ascending" }, 200, undefined, ctx);
    const systemText = JSON.stringify(
      items.filter((e) => e.kind === "pi.system").map((e) => e.model ?? e.data)
    );
    expect(systemText).toContain(skillName);
    expect(systemText).toContain(blurb);
    expect(systemText).toContain(join(skillDir, "SKILL.md"));
    expect(systemText).toContain("read tool");
  });
});
