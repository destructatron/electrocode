// End-to-end UI test: launches the BUILT app with CDP, drives the real React
// UI (clicks, selects, the composer), and asserts what the user sees —
// including the accessibility tree staying consistent with the screen.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { launchApp, killApp, connectRenderer } from "./helpers/cdp.mjs";
import { configuredProviders, savedDefaultModel } from "./helpers/pi.mjs";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The live tests run against the app's saved default model (settings.json),
// so any developer with a configured default model can run them. `configured`
// additionally gates the settings UI test on “at least one provider can
// authenticate” (it needs one to pick a default model).
const saved = savedDefaultModel();
const configured = await configuredProviders();

let child, userData, base, app, errors;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  const launched = await launchApp({
    projectRoot: PROJECT_ROOT,
    // Run the UI against the developer's real saved settings/keys. The model
    // catalog is seeded too: when the saved default model lives on a custom
    // (dynamic) provider, the app restores its model list from the catalog at
    // startup — without it the provider shows 0 models and the default can't
    // be selected. (pi-provider defaults work without it: those models are
    // static in models.json.)
    seed: ["settings.json", "credentials.json", "providers.json", "model-catalog.json"]
  });
  child = launched.child;
  userData = launched.userData;
  base = launched.base;
  if (!launched.targets?.some((t) => t.title === "Electrocode")) {
    throw new Error("app did not open a window in time");
  }
  const page = launched.targets.find((t) => t.type === "page" && t.title === "Electrocode");
  app = connectRenderer(page.webSocketDebuggerUrl);
  await app.opened;
  await app.send("Runtime.enable");
  errors = app.errors;
}, 120_000);

afterAll(async () => {
  // Tests manage their own sessions: remove anything this run created so the
  // profile does not accumulate test sessions (no need to nuke it).
  try {
    const ids = await app.evaluate(
      `window.electrocode.sessions.list().then((l) => l.map((s) => s.id))`
    );
    for (const id of ids ?? []) {
      await app.evaluate(`window.electrocode.sessions.delete(${Number(id)})`);
    }
  } catch {
    /* app already gone */
  }
  await app?.dispose();
  await killApp(child, userData);
});

describe("app boot", () => {
  it("exposes the electron API to the renderer", async () => {
    const keys = await app.evaluate(`Object.keys(window.electrocode ?? {}).sort()`);
    expect(keys).toEqual(expect.arrayContaining(["sessions", "providers", "chat"]));
  });

  it("does not auto-open dev tools", async () => {
    const targets = await (await fetch(`${base}/json`)).json();
    expect(targets.some((t) => String(t.url).startsWith("devtools://"))).toBe(false);
  });

  it("boots without renderer console errors", async () => {
    await sleep(3000);
    expect(errors).toEqual([]);
  });
});

describe.skipIf(!saved)("UI flow with a real model (saved default model)", () => {
  it(
    "applies the saved defaults to a new session, runs a full exchange, and keeps the a11y tree consistent with the screen",
    { timeout: 290_000 },
    async () => {
      const prompt =
        "Write a short story of about 300 words about a small robot learning to cook dinner for its first evening in a human household. Think briefly first, and make sure the story ends with a warm one-sentence moral about curiosity, patience, and asking for help when the recipe is unclear.";
      const expectedModel = `${saved.model.provider}::${saved.model.modelId}`;
      const result = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const wait = async (sel, tries = 80) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === t);

          // New session -> chat view. The saved default model/thinking level
          // are applied by the runtime at creation; the header must show them.
          (await wait('button.primary')).click();
          await wait("header.chat-header");

          const select = await wait('select[aria-label="Model"]');
          let modelValue = "";
          for (let i = 0; i < 60 && !modelValue; i++) {
            modelValue = select.value;
            if (!modelValue) await sleep(500);
          }

          // the message list's accessible name must not change as messages
          // arrive (a changing name is announced by VoiceOver and collides
          // with the live region's announcement of the message itself)
          const listEl = document.querySelector('ul[role="list"]');
          const listLabelBefore = listEl?.getAttribute("aria-label") ?? "";

          // ask for thinking, type and send — with retries, because the local
          // inference server can occasionally fail a run (the UI then shows a
          // run-failure card instead of an answer)
          const thinkSel = document.querySelector('select[aria-label="Thinking level"]');
          const thinking = thinkSel ? thinkSel.value : null;
          const ta = await wait('textarea[aria-label="Message"]');
          const setTa = (v) => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, v);
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          };
          let good = null;
          for (let attempt = 0; attempt < 3 && !good; attempt++) {
            setTa(${JSON.stringify(prompt)});
            await sleep(200);
            pickBtn("Send").click();
            for (let i = 0; i < 180; i++) {
              await sleep(1000);
              const last = [...document.querySelectorAll(".message.assistant")].pop();
              if (last?.querySelector(".bubble")?.textContent?.trim() && !document.querySelector(".live-card")) {
                good = last;
                break;
              }
            }
          }
          await sleep(800);

          const li = good;
          const details = li?.querySelector("details.thinking");
          const thinkingBody = details?.querySelector(".thinking-body")?.textContent ?? "";
          const thinkingSlice = thinkingBody.replace(/\\s+/g, " ").slice(10, 30);
          const collapsedLabel = li?.getAttribute("aria-label") ?? "";
          if (details) details.querySelector("summary").click();
          await sleep(300);
          const expandedLabel = li?.getAttribute("aria-label") ?? "";
          if (details) details.querySelector("summary").click();
          await sleep(300);
          const collapsedAgainLabel = li?.getAttribute("aria-label") ?? "";

          return {
            ok: !!li && !!(li.querySelector(".bubble")?.textContent ?? "").trim(),
            modelValue,
            thinking,
            listLabelBefore,
            listLabelAfter: listEl?.getAttribute("aria-label") ?? "",
            userLabel: document.querySelector(".message.user")?.getAttribute("aria-label") ?? "",
            buttons: [...document.querySelectorAll("header.chat-header button")].map(b => b.textContent.trim()),
            collapsedLabel,
            expandedLabel,
            collapsedAgainLabel,
            thinkingSlice,
            hasDetails: !!details
          };
        })()`,
        { awaitPromise: true, timeout: 280_000 }
      );

      expect(result.ok).toBe(true);

      // the saved defaults were applied to the new session
      expect(result.modelValue).toBe(expectedModel);
      // The thinking control only exists for models that report reasoning
      // support (result.thinking is null otherwise); the level is still
      // applied to the session either way.
      if (saved.thinkingLevel && result.thinking !== null) {
        expect(result.thinking).toBe(saved.thinkingLevel);
      }

      // the message list's accessible name stayed put while messages arrived
      // (a changing name is read out by VoiceOver and collides with the live
      // region announcement of the message itself)
      expect(result.listLabelAfter).toBe(result.listLabelBefore);
      expect(result.listLabelAfter).toBe(
        "Messages (arrow keys to navigate, Home and End for first and last, Enter to toggle full text, R to toggle reasoning)"
      );

      // accessible names match the visible messages
      // (the prompt is deliberately >200 chars, so the user item is summarized)
      expect(result.userLabel.startsWith("You: ")).toBe(true);
      expect(result.userLabel.endsWith("…")).toBe(true);
      expect(result.userLabel.length).toBeLessThanOrEqual(215);
      // providers live in Settings now — the session header keeps its own buttons
      expect(result.buttons).toContain("Folder…");
      expect(result.buttons).toContain("Reset context");
      expect(result.buttons).not.toContain(expect.stringMatching(/\bSpeech\b/i));
      expect(result.buttons).not.toContain(expect.stringMatching(/\bProviders\b/));
      expect(result.collapsedLabel).toMatch(/^Assistant:/);

      // thinking is collapsed in the UI by default -> must not be in the name
      if (result.hasDetails && result.thinkingSlice) {
        expect(result.collapsedLabel).not.toContain(result.thinkingSlice);
        // expand -> visible -> now in the name
        expect(result.expandedLabel).toContain("Thinking:");
        expect(result.expandedLabel).toContain(result.thinkingSlice);
        // collapse again -> gone from the name
        expect(result.collapsedAgainLabel).not.toContain(result.thinkingSlice);
      } else {
        expect(result.expandedLabel).toContain(result.collapsedLabel);
      }

      // Enter on the focused message toggles summary <-> full, in BOTH the
      // accessible name and the on-screen text. Tested on the long user
      // message so it does not depend on how long the model answers.
      const toggle = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const li = [...document.querySelectorAll(".message.user")].pop();
          const list = li.closest("ul");
          const flat = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
          const summary = li.getAttribute("aria-label");
          const beforeBubble = flat(li.querySelector(".bubble"));
          li.focus();
          await sleep(150);
          list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          await sleep(250);
          const full = li.getAttribute("aria-label");
          const afterBubble = flat(li.querySelector(".bubble"));
          list.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          await sleep(250);
          return { summary, full, beforeBubble, afterBubble, back: li.getAttribute("aria-label"), backBubble: flat(li.querySelector(".bubble")) };
        })()`,
        { awaitPromise: true, timeout: 30_000 }
      );

      // the last 30 chars of the prompt: in the full text, cut from the summary
      const tail = prompt.slice(-30);
      expect(toggle.summary.length).toBeLessThan(toggle.full.length);
      expect(toggle.summary.endsWith("…")).toBe(true);
      expect(toggle.full).toContain(tail);
      expect(toggle.summary).not.toContain(tail);
      expect(toggle.back).toBe(toggle.summary);
      // the screen expands with the accessible name
      expect(toggle.beforeBubble).not.toContain(tail);
      expect(toggle.afterBubble).toContain(tail);
      expect(toggle.backBubble).toBe(toggle.beforeBubble);

      // Enter and r work independently on the assistant message: full text
      // (Enter) + reasoning (r) + back to summary (Enter) keeps the reasoning.
      const seq = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const li = [...document.querySelectorAll(".message.assistant")]
            .filter((x) => x.querySelector(".bubble")?.textContent?.trim())
            .pop();
          const list = li.closest("ul");
          const press = async (key) => {
            li.focus();
            await sleep(150);
            list.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
            await sleep(250);
          };
          const state = () => ({
            label: li.getAttribute("aria-label"),
            bubble: (li.querySelector(".bubble")?.textContent ?? "").replace(/\\s+/g, " ").trim(),
            open: li.querySelector("details.thinking")?.open ?? null
          });
          const base = state();
          await press("Enter");
          const afterEnter = state();
          await press("r");
          const afterR = state();
          await press("Enter");
          const afterEnter2 = state();
          await press("r");
          const afterR2 = state();
          const thinkingBody = (li.querySelector(".thinking-body")?.textContent ?? "").replace(/\\s+/g, " ");
          return { base, afterEnter, afterR, afterEnter2, afterR2, thinkingBody };
        })()`,
        { awaitPromise: true, timeout: 60_000 }
      );

      // Enter toggles the text (on screen AND in the name), r toggles the
      // reasoning trace — independently: Enter back to the summary keeps the
      // reasoning visible, and the reasoning comes back off with a second r.
      expect(seq.afterEnter2.bubble).toBe(seq.base.bubble);
      // >460: guarantees the 30-char tail sits outside the 400-char summary
      if (seq.base.bubble.length > 460) {
        const textTail = seq.base.bubble.slice(-30);
        expect(seq.afterEnter.bubble).toContain(textTail); // full text on screen
        expect(seq.base.label).not.toContain(textTail); // summary name
        expect(seq.afterEnter.label).toContain(textTail); // full name
        expect(seq.afterEnter2.label).not.toContain(textTail); // summary name again
      }
      // r toggles the reasoning trace in name AND on screen
      if (seq.afterR.open !== null && seq.thinkingBody.length > 20) {
        const slice = seq.thinkingBody.slice(10, 30);
        expect(seq.base.label).not.toContain(slice);
        expect(seq.afterR.open).toBe(true);
        expect(seq.afterR.label).toContain("Thinking:");
        expect(seq.afterR.label).toContain(slice);
        // Enter back to the summary keeps the reasoning visible
        expect(seq.afterEnter2.open).toBe(true);
        expect(seq.afterEnter2.label).toContain(slice);
        // r again removes it
        expect(seq.afterR2.open).toBe(false);
        expect(seq.afterR2.label).not.toContain(slice);
      }
    }
  );
});

describe("session deletion", () => {
  it(
    "creates a session, deletes it with Backspace, and removes it from storage",
    { timeout: 120_000 },
    async () => {
      // Create a new session through the UI so we have a known, currently
      // open session to delete. The previous test may have left a session
      // open, so wait for the header's session id to CHANGE.
      const created = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const readId = () => {
            const t = document.querySelector("header.chat-header .title")?.textContent ?? "";
            const m = t.match(/session\\s+(\\d+)/);
            return m ? Number(m[1]) : null;
          };
          const before = readId();
          document.querySelector('button.primary').click();
          for (let i = 0; i < 60; i++) {
            await sleep(500);
            const now = readId();
            if (now !== null && now !== before) return now;
          }
          return null;
        })()`,
        { awaitPromise: true, timeout: 40_000 }
      );
      expect(created).toBeTypeOf("number");

      // Focus the row and press Backspace — the session must leave the list,
      // the open chat must close, and the id must be gone from storage.
      const removed = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const list = document.querySelector('ul.sessions');
          const row = [...list.querySelectorAll("li")].find((li) => li.textContent.includes("session ${created}"));
          if (!row) return { err: "row not found" };
          row.focus();
          await sleep(200);
          list.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
          for (let i = 0; i < 60; i++) {
            await sleep(500);
            if (![...document.querySelectorAll("ul.sessions li")].some((li) => li.textContent.includes("session ${created}"))) break;
          }
          return {
            inList: [...document.querySelectorAll("ul.sessions li")].some((li) => li.textContent.includes("session ${created}")),
            headerGone: !document.querySelector("header.chat-header"),
            emptyState: !!document.querySelector(".empty-state")
          };
        })()`,
        { awaitPromise: true, timeout: 60_000 }
      );
      expect(removed.err).toBeUndefined();
      expect(removed.inList).toBe(false);
      // the deleted session was the open one, so the chat closed
      expect(removed.headerGone).toBe(true);

      // storage: the durable database no longer lists it
      const ids = await app.evaluate(
        `window.electrocode.sessions.list().then((l) => l.map((s) => s.id))`
      );
      expect(ids).not.toContain(created);

      // Live region: the deletion was announced at delete time, and it must
      // NOT linger into the next session (regression: it used to re-announce
      // “Session N deleted” right before the new session's “Assistant is
      // working” once its rolling window got a fresh push).
      const announced = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const region = () => document.querySelector('div[aria-live="assertive"][role="status"]')?.textContent ?? "";
          for (let i = 0; i < 20; i++) { if (region().includes("deleted")) break; await sleep(250); }
          const atDelete = region();
          // open a fresh session: the region must reset, no stale announcement
          document.querySelector('button.primary').click();
          for (let i = 0; i < 60; i++) { await sleep(500); if (!region()) break; }
          return { atDelete, afterNewSession: region() };
        })()`,
        { awaitPromise: true, timeout: 60_000 }
      );
      expect(announced.atDelete.toLowerCase()).toContain(`session ${created} deleted`);
      expect(announced.afterNewSession).toBe("");
    }
  );
});

describe("markdown rendering", () => {
  it("renders headings, lists, and links in message bubbles", { timeout: 90_000 }, async () => {
    // Create a session and send a fully markdown user message. No model is
    // needed: the user entry renders whether the run succeeds or fails.
    const sent = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const wait = async (sel, tries = 120) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === t);
          document.querySelector('button.primary').click();
          await wait("header.chat-header");
          const ta = await wait('textarea[aria-label="Message"]');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, ${JSON.stringify("# Deploy checklist\n- Read the docs\n- Run the tests\n\nSee [pi.dev](https://pi.dev)")});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          await sleep(200);
          pickBtn("Send").click();
          const bubble = await wait('.message.user .bubble');
          if (!bubble) return { err: "no user bubble" };
          const a = bubble.querySelector("a");
          const hrefBefore = window.location.href;
          // React's handler must intercept the activation: dispatchEvent returns
          // false once preventDefault has run.
          const intercepted = a
            ? !a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
            : false;
          await sleep(300);
          return {
            h1: bubble.querySelector("h1")?.textContent ?? "",
            listItems: [...bubble.querySelectorAll("ul li")].map((li) => li.textContent.trim()),
            link: { text: a?.textContent ?? "", href: a?.getAttribute("href") ?? "", hasTarget: a?.hasAttribute("target") ?? false },
            bridge: typeof window.electrocode?.shell?.openExternal === "function",
            intercepted,
            stayedPut: window.location.href === hrefBefore,
            text: (bubble.textContent ?? "").replace(/\\s+/g, " ").trim(),
            label: bubble.closest("li")?.getAttribute("aria-label") ?? ""
          };
        })()`,
      { awaitPromise: true, timeout: 80_000 }
    );

    expect(sent.err).toBeUndefined();
    expect(sent.h1).toBe("Deploy checklist");
    expect(sent.listItems).toEqual(["Read the docs", "Run the tests"]);
    expect(sent.link.text).toBe("pi.dev");
    expect(sent.link.href).toBe("https://pi.dev");
    // A link belongs in the user's browser, not in an Electron tab: no target
    // (that would open a window here), and the click is intercepted and handed
    // to shell.openExternal instead of navigating the app away.
    expect(sent.link.hasTarget).toBe(false);
    expect(sent.bridge).toBe(true);
    expect(sent.intercepted).toBe(true);
    expect(sent.stayedPut).toBe(true);
    // the accessible name mirrors the RENDERED text: no markdown syntax,
    // link text instead of link syntax
    expect(sent.label).toBe("You: Deploy checklist Read the docs Run the tests See pi.dev");
    expect(sent.label).not.toMatch(/\]\(|^# |^- /);
    expect(sent.text).toContain("Read the docs");
  });
});

// Home/End on the focused message jumps to the first/last message. The list
// itself holds no roving state — the handler reads document.activeElement —
// so the test drives real DOM focus + keydown, the way a keyboard user does.
describe.skipIf(!saved)("message list navigation", () => {
  it("Home and End move focus to the first and last message", {
    timeout: 120_000
  }, async () => {
    const result = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const wait = async (sel, tries = 120) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === t);
          pickBtn("New session").click();
          await wait("header.chat-header");
          const ta = await wait('textarea[aria-label="Message"]');
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "Reply with the single word ok.");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          await sleep(200);
          pickBtn("Send").click();
          const list = document.querySelector("div.messages ul");
          // Wait for the list to settle, not just to have 2 items: the assistant
          // placeholder appears as soon as the run starts, but the "System prompt
          // updated" divider can commit after it (pi-durable 1.5.0+), so require
          // the item count to stay unchanged across reads before navigating.
          let stable = 0;
          let last = -1;
          for (let i = 0; i < 120 && stable < 4; i++) {
            await sleep(500);
            const n = list.children.length;
            stable = n >= 2 && n === last ? stable + 1 : 0;
            last = n;
          }
          const count = list.children.length;
          const indexOfFocus = () => list.contains(document.activeElement) ? [...list.children].indexOf(document.activeElement) : -1;
          list.lastElementChild.focus();
          await sleep(100);
          const startedAt = indexOfFocus();
          list.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
          await sleep(150);
          const afterHome = indexOfFocus();
          list.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
          await sleep(150);
          const afterEnd = indexOfFocus();
          return { count, startedAt, afterHome, afterEnd, label: list.getAttribute("aria-label") };
        })()`,
      { awaitPromise: true, timeout: 90_000 }
    );
    expect(result.count).toBeGreaterThanOrEqual(2);
    // started on the last item
    expect(result.startedAt).toBe(result.count - 1);
    // Home → first, End → last
    expect(result.afterHome).toBe(0);
    expect(result.afterEnd).toBe(result.count - 1);
    // the list's accessible name advertises the keys
    expect(result.label).toContain("Home and End for first and last");
  });
});

describe("AGENTS.md detection badge", () => {
  it("shows which AGENTS.md scope(s) are in effect, matching the status API", {
    timeout: 90_000
  }, async () => {
    const result = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const wait = async (sel, tries = 120) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find(b => b.textContent.trim() === t);
          pickBtn("New session").click();
          await wait("header.chat-header");
          // query the status with the same cwd the badge's effect uses
          const cwdEl = document.querySelector("header.chat-header .cwd");
          const cwd = cwdEl ? cwdEl.textContent.trim() : null;
          const status = await window.electrocode.agentsMd.status(cwd);
          const el = await wait(".agents-md", 40);
          return {
            label: el?.textContent?.trim() ?? "",
            title: el?.getAttribute("title") ?? "",
            project: status.project,
            global: status.global
          };
        })()`,
      { awaitPromise: true, timeout: 60_000 }
    );
    // The badge must reflect the same detection the status API reports.
    const hasProject = result.project.length > 0;
    const hasGlobal = !!result.global;
    const expected =
      !hasProject && !hasGlobal
        ? "AGENTS.md: none"
        : hasProject && hasGlobal
          ? "AGENTS.md: project + global"
          : hasProject
            ? "AGENTS.md: project"
            : "AGENTS.md: global";
    expect(result.label).toBe(expected);
    expect(result.title).not.toBe("");
  });
});

// Needs a configured provider: the test picks a default model from the
// settings panel, so the developer must be able to authenticate somewhere.
describe.skipIf(configured.length === 0)("settings", () => {
  it("default model + thinking level persist and apply to new sessions", {
    timeout: 180_000
  }, async () => {
    // 1. open the settings panel from the sidebar
    const opened = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const wait = async (sel, tries = 120) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === t);
          pickBtn("Settings").click();
          const modal = await wait('[role="dialog"][aria-label="Settings"]');
          if (!modal) return { err: "settings modal did not open" };
          return { tabs: [...modal.querySelectorAll('[role="tab"]')].map((t) => t.textContent.trim()) };
        })()`,
      { awaitPromise: true, timeout: 60_000 }
    );
    expect(opened.err).toBeUndefined();
    expect(opened.tabs).toEqual(["Defaults", "Providers", "Notifications"]);

    // 2. choose a default model and thinking level
    const picked = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const sel = document.querySelector('select[aria-label="Default model"]');
          if (!sel) return { err: "no default model select" };
          const option = [...sel.querySelectorAll("option")].find((o) => o.value !== "");
          if (!option) return { err: "no configured model to choose" };
          sel.value = option.value;
          sel.dispatchEvent(new Event("change", { bubbles: true }));
          await sleep(400);
          const tsel = document.querySelector('select[aria-label="Default thinking level"]');
          tsel.value = "medium";
          tsel.dispatchEvent(new Event("change", { bubbles: true }));
          await sleep(400);
          return { model: option.value };
        })()`,
      { awaitPromise: true, timeout: 30_000 }
    );
    expect(picked.err).toBeUndefined();

    // 3. close settings, create a session: the defaults must be applied
    const applied = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const wait = async (sel, tries = 120) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === t);
          pickBtn("Close").click();
          await sleep(300);
          const before = await window.electrocode.sessions.list();
          pickBtn("New session").click();
          let created = null;
          for (let i = 0; i < 60 && !created; i++) {
            const after = await window.electrocode.sessions.list();
            created = after.find((s) => !before.some((b) => b.id === s.id) && s.model) || null;
            await sleep(500);
          }
          if (!created) return { err: "new session never got the default model" };
          // the app auto-opens the new session; the header's thinking select
          // shows the default thinking level (present for reasoning models)
          const tsel = await wait('select[aria-label="Thinking level"]', 40);
          const provs = await window.electrocode.providers.list();
          const model = provs.find((p) => p.id === created.model.provider)?.models.find((m) => m.id === created.model.modelId);
          return {
            model: created.model,
            thinking: tsel ? tsel.value : null,
            modelReasoning: model ? Boolean(model.reasoning) : null
          };
        })()`,
      { awaitPromise: true, timeout: 90_000 }
    );
    expect(applied.err).toBeUndefined();
    expect(`${applied.model.provider}::${applied.model.modelId}`).toBe(picked.model);
    if (applied.modelReasoning) expect(applied.thinking).toBe("medium");

    // 4. reload the window: the saved defaults must be restored on startup
    try {
      await app.evaluate(`location.reload()`);
    } catch {
      /* the evaluate's execution context dies mid-reload */
    }
    // The page is mid-reload: an evaluate issued now resolves against the
    // dying context (undefined — the flake this guards against), so wait
    // for a fresh, fully-loaded context before the real one below.
    for (let i = 0; i < 120; i++) {
      try {
        const ready = await app.evaluate(
          `document.readyState === "complete" ? "ready" : "loading"`
        );
        if (ready === "ready") break;
      } catch {
        /* old context gone, new one not up yet */
      }
      await sleep(500);
    }
    const restored = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const pickBtn = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === t);
          let btn = null;
          for (let i = 0; i < 240 && !btn; i++) { btn = pickBtn("Settings"); if (!btn) await sleep(500); }
          if (!btn) return { err: "app did not come back after reload" };
          btn.click();
          for (let i = 0; i < 120; i++) {
            if (document.querySelector('[role="dialog"][aria-label="Settings"]')) break;
            await sleep(500);
          }
          const sel = document.querySelector('select[aria-label="Default model"]');
          const tsel = document.querySelector('select[aria-label="Default thinking level"]');
          if (!sel || !tsel) return { err: "settings selects missing after reload" };
          return { model: sel.value, thinking: tsel.value };
        })()`,
      { awaitPromise: true, timeout: 120_000 }
    );
    expect(restored.err).toBeUndefined();
    expect(restored.model).toBe(picked.model);
    expect(restored.thinking).toBe("medium");
  });
});

// The announcement and notification toggles need no configured provider — they
// only touch settings. The test restores every toggle it flips, so the seeded
// settings survive the run.
describe("notification settings", () => {
  it("toggles persist through the Notifications tab", {
    timeout: 120_000
  }, async () => {
    const result = await app.evaluate(
      `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const pickBtn = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === t);
          pickBtn("Settings").click();
          for (let i = 0; i < 120; i++) {
            if (document.querySelector('[role="dialog"][aria-label="Settings"]')) break;
            await sleep(500);
          }
          const annTab = pickBtn("Notifications");
          if (!annTab) return { err: "Notifications tab missing" };
          annTab.click();
          await sleep(300);
          const boxes = [...document.querySelectorAll('[role="dialog"] input[type="checkbox"]')];
          if (boxes.length === 0) return { err: "no announcement checkboxes" };
          const findBox = (text) => [...document.querySelectorAll('[role="dialog"] label')]
            .find((l) => l.textContent.includes(text))?.querySelector('input[type="checkbox"]');
          const box = findBox("Tool results");
          if (!box) return { err: "Tool results checkbox missing", count: boxes.length };
          const before = box.checked;
          box.click();
          await sleep(600);
          const off = await window.electrocode.settings.get();
          box.click();
          await sleep(600);
          const on = await window.electrocode.settings.get();
          // The system-notification toggle lives on the same tab and persists
          // the same way; flip it off and back so the seeded settings survive.
          const notifyBox = findBox("Notify when an agent turn finishes");
          if (!notifyBox) return { err: "notification checkbox missing", count: boxes.length };
          const notifyBefore = notifyBox.checked;
          notifyBox.click();
          await sleep(600);
          const notifyOff = await window.electrocode.settings.get();
          notifyBox.click();
          await sleep(600);
          const notifyOn = await window.electrocode.settings.get();
          pickBtn("Close").click();
          return {
            before, count: boxes.length,
            off: off.announcements.toolResults, on: on.announcements.toolResults,
            notifyBefore, notifyOff: notifyOff.notifyOnTurnComplete, notifyOn: notifyOn.notifyOnTurnComplete
          };
        })()`,
      { awaitPromise: true, timeout: 60_000 }
    );
    expect(result.err).toBeUndefined();
    // 8 live-region events + the turn-complete system notification toggle.
    expect(result.count).toBe(9);
    expect(result.before).toBe(true);
    expect(result.off).toBe(false);
    expect(result.on).toBe(true);
    expect(result.notifyBefore).toBe(true);
    expect(result.notifyOff).toBe(false);
    expect(result.notifyOn).toBe(true);
  });
});

// A "Refresh model lists" in the settings panel must reach the session's
// model menu without a restart. Regression: useProviders kept per-component
// state, so the settings panel's refresh updated only the panel — a custom
// provider that went from 0 models to N still showed 0 in the open session's
// menu until the app restarted. (The refresh goes through the real button:
// a direct bridge call would bypass the renderer's provider bus, which is
// what this test is about.)
describe("model refresh propagation", () => {
  it("a refreshed custom provider appears in the open session's model menu", {
    timeout: 120_000
  }, async () => {
    const server = createServer((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "alpha", name: "Alpha", context_length: 32000 },
              { id: "beta", name: "Beta", context_length: 32000 }
            ]
          })
        );
      } else {
        res.writeHead(404);
        res.end("nope");
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    try {
      const result = await app.evaluate(
        `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const wait = async (sel, tries = 80) => { for (let i = 0; i < tries; i++) { const el = document.querySelector(sel); if (el) return el; await sleep(500); } return null; };
          const pickBtn = (t) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === t);

          // A custom provider with 0 models until someone refreshes.
          await window.electrocode.providers.customAdd({
            id: "mock-refresh",
            name: "Mock Refresh",
            baseUrl: "http://127.0.0.1:${port}/v1",
            apiKey: "k"
          });

          // Open a session; its model menu is what must stay fresh.
          (await wait("button.primary")).click();
          const select = await wait('select[aria-label="Model"]');
          if (!select) return { err: "model select missing" };
          const groupModels = () => {
            const group = [...document.querySelectorAll('select[aria-label="Model"] optgroup')].find((g) => g.label === "Mock Refresh");
            return group ? [...group.querySelectorAll("option")].map((o) => o.textContent.trim()) : null;
          };
          const before = groupModels();

          // The user's path: Settings -> Refresh model lists.
          pickBtn("Settings").click();
          const modal = await wait('[role="dialog"][aria-label="Settings"]');
          if (!modal) return { err: "settings did not open" };
          // The refresh button lives on the Providers tab (the panel opens
          // on Defaults).
          pickBtn("Providers").click();
          let refreshBtn = null;
          for (let i = 0; i < 20 && !refreshBtn; i++) {
            refreshBtn = pickBtn("Refresh model lists");
            if (!refreshBtn) await sleep(250);
          }
          if (!refreshBtn) return { err: "refresh button missing" };
          refreshBtn.click();

          // Wait for the fetched models to reach the session's menu.
          let after = null;
          for (let i = 0; i < 60; i++) {
            after = groupModels();
            if (after && after.length === 2) break;
            await sleep(500);
          }

          pickBtn("Close").click();
          await wait("header.chat-header");
          const modelSelect = document.querySelector('select[aria-label="Model"]');
          modelSelect.value = "mock-refresh::alpha";
          modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
          let selected = null;
          for (let i = 0; i < 40; i++) {
            selected = document.querySelector('select[aria-label="Model"]').value;
            if (selected === "mock-refresh::alpha") break;
            await sleep(250);
          }

          // The reasoning flag: flip it on from Settings (the custom provider
          // row) — the session header must start offering a thinking level
          // for the selected model.
          pickBtn("Settings").click();
          await wait('[role="dialog"][aria-label="Settings"]');
          pickBtn("Providers").click();
          // Provider settings have inner tabs of their own; the custom rows
          // (and the toggle) live on "Custom endpoints".
          const customTab = () => [...document.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith("Custom endpoints"));
          let tabClicked = false;
          for (let i = 0; i < 20 && !tabClicked; i++) {
            const t = customTab();
            if (t) { t.click(); tabClicked = true; } else await sleep(250);
          }
          if (!tabClicked) return { before, after, selected, err: "custom endpoints tab missing" };
          const row = () => [...document.querySelectorAll(".provider-row")].find((r) => r.querySelector(".provider-name")?.textContent === "Mock Refresh");
          let reasonBtn = null;
          for (let i = 0; i < 20; i++) {
            reasonBtn = row()?.querySelector("button");
            if (reasonBtn && reasonBtn.textContent.trim().startsWith("Reasoning:")) break;
            await sleep(250);
          }
          if (!reasonBtn) return { before, after, selected, err: "reasoning toggle missing" };
          reasonBtn.click();
          let toggled = false;
          for (let i = 0; i < 120 && !toggled; i++) {
            const btn = row()?.querySelector("button");
            if (btn?.textContent.trim() === "Reasoning: on") toggled = true;
            else await sleep(250);
          }
          if (!toggled) return { before, after, selected, err: "reasoning toggle never turned on" };
          pickBtn("Close").click();
          let thinkingSel = null;
          for (let i = 0; i < 40; i++) {
            thinkingSel = document.querySelector('select[aria-label="Thinking level"]');
            if (thinkingSel) break;
            await sleep(250);
          }
          // The app's *current* default, read from the app itself: an earlier
          // test in this file changes it, so a hardcoded expectation (or the
          // developer's real settings.json) would compare against a value this
          // run already moved on from. The intent is "the new session got the
          // app's default", whatever that default happens to be.
          const settings = await window.electrocode.settings.get();
          return {
            before,
            after,
            selected,
            thinkingLevel: thinkingSel?.value ?? null,
            defaultThinking: settings.thinkingLevel ?? "off"
          };
        })()`,
        { awaitPromise: true, timeout: 90_000 }
      );
      expect(result.err).toBeUndefined();
      // The refresh surfaced the models in the open session's menu — no
      // restart in between.
      expect(result.after).toEqual(["Alpha (32k)", "Beta (32k)"]);
      // …and the just-fetched model is actually selectable.
      expect(result.selected).toBe("mock-refresh::alpha");
      // …and the reasoning toggle made the session offer a thinking level,
      // set to the app's current default.
      expect(result.thinkingLevel).toBe(result.defaultThinking);
      await app.evaluate(`window.electrocode.providers.customRemove("mock-refresh")`);
    } finally {
      server.close();
    }
  });
});
