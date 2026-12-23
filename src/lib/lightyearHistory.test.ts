import { describe, expect, it } from "vitest";
import { compareHistory, historyChartData, lastingDifference } from "./lightyearHistory";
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
  it("ends when the account is emptied on both sides, not when only the app still holds something", () => {
    const d = days(Array(8).fill(true));
    const value = (i: number, v: number) => (i < 5 ? v : 0);
    const ly = d.map((date, i): [string, number] => [date, value(i, 1000)]);
    expect(compareHistory(d.map((date, i) => pt(date, value(i, 1030))), ly).streak).toBe(0);
    // A sale the app does not know: the difference goes on, also long after.
    const missing = compareHistory(d.map((date) => pt(date, 103_000)), ly.map(([date, v]) => [date, v * 100]));
    expect(missing.streak).toBe(8);
    // The count, the list and the chart say the same as the warning, also when Lightyear was empty all along.
    expect(missing.compared).toBe(8);
    expect(missing.off).toHaveLength(8);
    const empty = compareHistory(d.map((date) => pt(date, 103_000)), d.map((date) => [date, 0]));
    expect([empty.compared, empty.off.length, empty.streak]).toEqual([8, 8, 8]);
    expect(historyChartData(d.map((date) => pt(date, 103_000)), d.map((date) => [date, 0])).every((p) => p.off)).toBe(true);
    expect(lastingDifference(missing, "2026-09-09")).toBe(8);
  });
  it("is worth a warning from five days on, and only while it is fresh", () => {
    const c = (n: number) => compareHistory(days(Array(n).fill(true)).map((date) => pt(date, 1030)), days(Array(n).fill(true)).map((date) => [date, 1000]));
    expect(lastingDifference(c(4), "2026-09-05")).toBe(0);
    expect(lastingDifference(c(5), "2026-09-06")).toBe(5);
    expect(lastingDifference(c(5), "2026-09-20")).toBe(0);
  });
});
