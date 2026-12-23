import { describe, expect, it } from "vitest";
import { compareHistory, historyChartData } from "./lightyearHistory";
import type { ValuePoint } from "./series";

const pt = (date: string, value: number) => ({ date, value, invested: 0 }) as ValuePoint;

describe("compareHistory", () => {
  it("lists the days over the tolerance, the biggest first, and skips days only one side has", () => {
    const app = [pt("2026-05-01", 1000), pt("2026-05-02", 1050), pt("2026-05-03", 1200)];
    const ly: [string, number][] = [
      ["2026-04-30", 900],
      ["2026-05-01", 1005],
      ["2026-05-02", 1000],
      ["2026-05-03", 1000],
    ];
    const r = compareHistory(app, ly);
    expect(r.compared).toBe(3);
    expect(r.off.map((d) => d.date)).toEqual(["2026-05-03", "2026-05-02"]);
    expect(r.off[0].pct).toBeCloseTo(0.2);
  });
  it("ignores days the account held nothing", () => {
    expect(compareHistory([pt("2026-05-01", 5)], [["2026-05-01", 0]])).toEqual({ compared: 0, off: [], streak: 0 });
  });
});

describe("historyChartData", () => {
  it("has a point for every Lightyear day, the app value where there is one, and marks the off days", () => {
    const d = historyChartData([pt("2026-05-02", 1200)], [["2026-05-01", 1000], ["2026-05-02", 1000]]);
    expect(d.map((x) => x.app)).toEqual([undefined, 1200]);
    expect(d.map((x) => x.off)).toEqual([false, true]);
    expect(d[1].ts).toBeGreaterThan(d[0].ts);
  });
});

describe("a lasting difference", () => {
  const days = (off: boolean[]) => off.map((_, i) => `2026-09-${String(i + 1).padStart(2, "0")}`);
  const streak = (off: boolean[]) => {
    const d = days(off);
    return compareHistory(d.map((date, i) => ({ date, value: off[i] ? 1030 : 1000 })) as never, d.map((date) => [date, 1000])).streak;
  };
  it("counts the latest days in a row; one good day ends it", () => {
    expect(streak([true, true, true])).toBe(3);
    expect(streak([true, true, false, true])).toBe(1);
    expect(streak([true, true, true, true, true, true, false])).toBe(0);
  });
});
