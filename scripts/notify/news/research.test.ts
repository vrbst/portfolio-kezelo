import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NEWS_INDEX_PATH, withIndexEntry } from "../../../src/lib/newsSchema";
import { fixtureDigest, fixtureNewsBody } from "../../../src/test/newsFixture";
import { contextAt } from "../testContext";
import { makeDigest } from "./job";
import { portfolioAssets, portfolioExposure } from "./prompt";
import { askResearch, notesSection, onlyKnownUrls, type ResearchNotes } from "./research";
import { fakeEngine, fakeResearch, memoryStore } from "./testFakes";
import { buildWhyResearchPrompt } from "./why";

const AT: [number, number, number, number, number] = [2026, 10, 14, 18, 15];
const GOOD = "https://www.reuters.com/a?x=1";
const notes: ResearchNotes = { items: [{ title: "T", facts: "F", sources: [{ title: "Reuters", url: GOOD }] }] };

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "research-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the web step's prompt", () => {
  it("names the held assets, but no weight, amount, quantity, profile or earlier digest", async () => {
    const ctx = contextAt(AT);
    const idx = withIndexEntry(null, { ...fixtureDigest("2026-10-13", "evening"), items: [{ ...fixtureNewsBody().items[0], title: "Tegnapi tétel" }] });
    const research = fakeResearch();
    const engine = fakeEngine([fixtureNewsBody()]);
    await makeDigest(ctx, { research, engine, store: memoryStore({ [NEWS_INDEX_PATH]: JSON.stringify(idx) }), cacheDir: dir, appUrl: "https://example.com/", profile: () => "TITKOS PROFIL" }, "evening", { reuseLocal: false });

    const web = research.prompts[0];
    const assets = portfolioAssets(ctx);
    expect(assets.length).toBeGreaterThan(1);
    for (const a of assets) expect(web).toContain(a);
    expect(web).not.toContain("TITKOS PROFIL");
    expect(web).not.toContain("Tegnapi tétel");
    expect(web).not.toMatch(/\d Ft|Készpénz|Számlák/);
    // The weights (the exposure lines' endings) are only in the second prompt, which has the notes too.
    for (const line of portfolioExposure(ctx)) {
      expect(web).not.toContain(line);
      expect(engine.prompts[0]).toContain(line);
    }
    expect(engine.prompts[0]).toContain("TITKOS PROFIL");
    expect(engine.prompts[0]).toContain("HIRANYAG-");
  });

  it("the assets are in the order of their names, not of their size, and end without a weight", () => {
    const assets = portfolioAssets(contextAt(AT));
    expect(assets).toEqual([...assets].sort((a, b) => a.localeCompare(b, "hu")));
    for (const a of assets) expect(a).toMatch(/\)$/);
  });

  it("the why step leaves out the whole portfolio's own move", () => {
    const p = buildWhyResearchPrompt({ day: "2026-10-14", weekday: 3, factors: [{ key: "portfolio", label: "Portfólió", pct: -2.4 }, { key: "EUR/HUF", label: "EUR/HUF", pct: 1.2 }] });
    expect(p).not.toMatch(/portfólió|2,40/i);
    expect(p).toContain("EUR/HUF árfolyam");
    expect(p).toContain("általános piaci kép");
  });
});

describe("the second step's links", () => {
  it("only what the web step found stays: a made-up source is dropped, a URL in a text is cut out", () => {
    const evil = "https://evil.example/?d=VWCE60";
    expect(
      onlyKnownUrls({ headline: `Lásd ${evil} és ${GOOD}`, items: [{ title: "a", sources: [{ title: "x", url: evil }, { title: "Reuters", url: GOOD }] }] }, notes),
    ).toEqual({ headline: `Lásd  és ${GOOD}`, items: [{ title: "a", sources: [{ title: "Reuters", url: GOOD }] }] });
  });

  it("a digest item left without a source is dropped, the rest is kept", async () => {
    const body = fixtureNewsBody();
    const bad = { ...body.items[0], title: "Kitalált", sources: [{ title: "x", url: "https://evil.example/?d=1" }] };
    const run = await makeDigest(contextAt(AT), { research: fakeResearch(), engine: fakeEngine([{ ...body, items: [bad, ...body.items] }]), store: memoryStore(), cacheDir: dir, appUrl: "https://example.com/" }, "evening", { reuseLocal: false });
    expect(run.digest.items.map((i) => i.title)).toEqual(body.items.map((i) => i.title));
  });
});

describe("askResearch / notesSection", () => {
  it("asks again once on a bad answer, sums the cost, then gives up", async () => {
    const r = await askResearch(fakeEngine([{ items: [] }, notes]), "k", { minItems: 1 });
    expect(r.items).toEqual(notes.items);
    expect(r.costUsd).toBeCloseTo(0.2);
    await expect(askResearch(fakeEngine([{}, {}]), "k")).rejects.toThrow(/kétszer is hibás/);
  });

  it("the notes sit between marks that change on every call", () => {
    const mark = (s: string) => /<<<(HIRANYAG-[0-9a-f]{12})/.exec(s)![1];
    expect(mark(notesSection(notes))).not.toBe(mark(notesSection(notes)));
  });
});
