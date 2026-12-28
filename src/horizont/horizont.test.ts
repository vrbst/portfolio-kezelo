import { describe, expect, it } from "vitest";
import { DAY, mixView, timeTicks, valueAt, viewFor } from "./camera";
import { buildMarks, clusterMarks, type Mark } from "./marks";

const NOW = new Date(2026, 9, 14, 10).getTime();
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();

describe("the window of a scale", () => {
  it("shows the target at the forecast's end on the longest scale, on a phone too", () => {
    for (const end of [day(2028, 3, 31), day(2036, 10, 1), day(2056, 10, 1)])
      for (const width of [330, 900]) {
        const v = viewFor("palya", NOW, day(2015, 1, 1), end);
        const xOf = (ts: number) => ((ts - NOW) / v.span + v.nowAt) * width;
        const c = clusterMarks([{ id: "target", ts: end, kind: "target", title: "Célösszeg" }], xOf, width - 8);
        expect(c.map((x) => x.id)).toEqual(["target"]);
        expect(xOf(end)).toBeGreaterThan(width * 0.9);
      }
  });
  it("does not show years without data, but keeps now off the edge", () => {
    const first = NOW - 60 * DAY;
    const v = viewFor("ev", NOW, first, NOW);
    expect(v.span * v.nowAt).toBeCloseTo(60 * DAY, -3);
    expect(viewFor("ev", NOW, NOW - DAY, NOW).nowAt).toBeCloseTo(0.1);
  });
  it("starts and ends a zoom exactly on the two windows", () => {
    const a = viewFor("ma", NOW, 0, NOW);
    const b = viewFor("ev", NOW, 0, NOW);
    expect(mixView(a, b, 0)).toBe(a);
    expect(mixView(a, b, 1)).toBe(b);
    expect(mixView(a, b, 0.5).span).toBeCloseTo(Math.sqrt(a.span * b.span), -2);
  });
});

describe("ticks", () => {
  it("are local midnights inside the window, never closer than asked", () => {
    for (const span of [44, 150, 745, 6000]) {
      const t0 = NOW - (span / 2) * DAY;
      const ticks = timeTicks(t0, t0 + span * DAY, 800);
      expect(ticks.length).toBeGreaterThan(1);
      for (const t of ticks) {
        expect(new Date(t.ts).getHours()).toBe(0);
        expect(t.ts).toBeGreaterThanOrEqual(t0);
      }
      for (let i = 1; i < ticks.length; i++) expect(((ticks[i].ts - ticks[i - 1].ts) / (span * DAY)) * 800).toBeGreaterThan(65);
    }
  });
  it("weekly ones are Mondays, wherever the window starts", () => {
    for (let i = 0; i < 7; i++)
      for (const t of timeTicks(NOW - (30 + i) * DAY, NOW, 700)) expect(new Date(t.ts).getDay()).toBe(1);
  });
});

it("reads straight between two points and holds the ends", () => {
  const pts = [{ ts: 0, v: 10 }, { ts: 10, v: 20 }];
  const at = (ts: number) => valueAt(pts, ts, (p) => p.v);
  expect([at(-5), at(0), at(5), at(10), at(99)]).toEqual([10, 10, 15, 20, 20]);
});

describe("marks", () => {
  it("keep a coupon's local day, mark goal names personal, drop the past", () => {
    const marks = buildMarks({
      goals: [
        { id: "a", name: "Teszt-cél", targetDate: "2027-06-30", targetHuf: 1 },
        { id: "b", name: "Régi", targetDate: "2026-01-01", targetHuf: 1 },
      ],
      // The ISO instant of local midnight, as the importers store it.
      cashflows: [{ date: new Date(2027, 2, 15).toISOString(), kind: "coupon", title: "Fix", amountHuf: 5 }],
      events: [],
      now: NOW,
    });
    expect(marks.map((m) => [m.kind, m.ts, !!m.personal])).toEqual([
      ["coupon", day(2027, 3, 15), false],
      ["goal", day(2027, 6, 30), true],
    ]);
  });
  it("close ones stand together under the most important kind, none is lost", () => {
    const m = (id: string, ts: number, kind: Mark["kind"]): Mark => ({ id, ts, kind, title: id });
    const c = clusterMarks([m("c1", 100, "coupon"), m("g1", 110, "goal"), m("g2", 150, "goal"), m("c2", 400, "coupon"), m("out", 900, "goal")], (ts) => ts, 800);
    // It stands on the day of that most important one, where the line steps.
    expect(c.map((x) => [x.kind, x.ts, x.marks.map((k) => k.id), x.label])).toEqual([
      ["goal", 110, ["g1", "c1"], true],
      ["goal", 150, ["g2"], false],
      ["coupon", 400, ["c2"], false],
    ]);
  });
  it("a group never grows past the gap by moving to a later member", () => {
    const m = (id: string, ts: number, kind: Mark["kind"]): Mark => ({ id, ts, kind, title: id });
    const c = clusterMarks([m("c1", 100, "coupon"), m("g1", 120, "goal"), m("c2", 140, "coupon")], (ts) => ts, 800);
    expect(c.map((x) => x.marks.map((k) => k.id))).toEqual([["g1", "c1"], ["c2"]]);
  });
});
