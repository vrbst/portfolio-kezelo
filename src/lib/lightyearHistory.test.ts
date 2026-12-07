import { describe, expect, it } from "vitest";
import { compareHistory } from "./lightyearHistory";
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
    expect(compareHistory([pt("2026-05-01", 5)], [["2026-05-01", 0]])).toEqual({ compared: 0, off: [] });
  });
});
