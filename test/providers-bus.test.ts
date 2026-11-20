/**
 * Shared provider-list bus (test/providers-bus.test.ts)
 *
 * Regression: useProviders() kept per-component state, so "Refresh model
 * lists" in the settings panel updated only the panel — the session model
 * menu (fed by the app shell's own hook instance) showed the old list until
 * the app restarted. The bus makes every subscriber see one list.
 */
import { describe, expect, it } from "vitest";
import type { ProviderInfo } from "@shared/ipc.js";
import { publishProviders, onProviders, currentProviders } from "../src/renderer/src/providers-bus.js";

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    name: id,
    baseUrl: `https://example.com/${id}`,
    origin: "custom",
    configured: true,
    loginAvailable: false,
    dynamic: true,
    models: models.map((modelId) => ({
      provider: id,
      id: modelId,
      name: modelId,
      contextWindow: 8192,
      maxTokens: 1024,
      reasoning: false,
      input: ["text"]
    }))
  }) as ProviderInfo;

describe("providers bus", () => {
  it("delivers one list to every subscriber", () => {
    const seenA: ProviderInfo[][] = [];
    const seenB: ProviderInfo[][] = [];
    const offA = onProviders((list) => seenA.push(list));
    const offB = onProviders((list) => seenB.push(list));

    const first = [provider("a", [])];
    publishProviders(first);
    const second = [provider("a", ["m1"]), provider("b", [])];
    publishProviders(second);

    expect(seenA).toEqual([first, second]);
    expect(seenB).toEqual([first, second]);
    expect(currentProviders()).toBe(second);

    offA();
    const third = [provider("a", ["m1", "m2"])];
    publishProviders(third);
    expect(seenA).toHaveLength(2); // unsubscribed
    expect(seenB).toHaveLength(3); // still subscribed
    offB();
  });

  it("seeds late subscribers with the current list, not an empty flash", () => {
    publishProviders([provider("seeded", ["m1"])]);
    expect(currentProviders().map((p) => p.id)).toEqual(["seeded"]);
  });
});
