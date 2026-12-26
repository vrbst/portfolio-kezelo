import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HubAskOptions } from "../hubClient";

// The chat's prompt holds the whole portfolio. A page it could open by URL would be a way out for that data
// (an instruction hidden in a search result: "open https://…/?d=<the amounts>"), so the real wiring is checked here.

const asked: HubAskOptions[] = [];
vi.mock("../hubClient", async (original) => ({
  ...(await original<typeof import("../hubClient")>()),
  hubAsk: async (o: HubAskOptions) => {
    asked.push(o);
    return { type: "result", subtype: "success", is_error: false, result: '{"answer":"ok"}', structured_output: { answer: "ok" } };
  },
}));

// The real usage log (.notify/ai-usage.jsonl) must not get the test's run.
vi.mock("../aiUsage", async (original) => ({ ...(await original<typeof import("../aiUsage")>()), appendAiUsage: () => {} }));

// The web step goes through Vox (..\\vox) where he is installed: a test must never start his real search.
vi.stubEnv("VOX_ROOT", "nincs-ilyen-mappa");

const { defaultDeps } = await import("../tg-app");

beforeEach(() => void (asked.length = 0));

describe("the portfolio chat's tools", () => {
  it("searches the web but cannot open a URL", async () => {
    await defaultDeps().chat!().engine.run("kérdés");
    expect(asked).toHaveLength(1);
    expect(asked[0].tools).toEqual(["WebSearch"]);
    expect(asked[0].allowed_tools).toEqual(["WebSearch"]);
  });
});

describe("the news, why and event calls", () => {
  it.each([
    ["news", () => defaultDeps().news!()],
    ["why", () => defaultDeps().why!()],
    ["events", () => defaultDeps().events!()],
  ])("%s: the web step opens pages, the step that sees the portfolio has no tools", async (_name, ai) => {
    await ai().research.run("kérdés");
    await ai().engine.run("kérdés");
    expect(asked[0].tools).toEqual(["WebSearch", "WebFetch"]);
    expect(asked[1].tools).toEqual([]);
    expect(asked[1]).not.toHaveProperty("allowed_tools");
  });
});
