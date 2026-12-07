import { describe, expect, it } from "vitest";
import { collectFees, feeReport, feeYears } from "./fees";
import { buildRemoteLightyear, type LyActivity } from "./lightyearRemote";

// Invented activities.
const order: LyActivity = {
  type: "ORDER",
  state: "COMPLETE",
  time: "2026-03-10T10:00:00Z",
  amount: { amount: -100, currency: "EUR" },
  instrumentId: "i1",
  details: { side: "BUY", fees: { EXECUTION_FEE: { amount: 1, currency: "EUR" }, HU_FTT_FEE: { amount: 0.5, currency: "EUR" } } },
};
const conv: LyActivity = {
  type: "CONVERSION",
  state: "COMPLETE",
  time: "2026-03-10T09:59:00Z",
  details: { fee: { amount: 140, currency: "HUF" } },
};
const cancelled: LyActivity = { ...order, state: "CANCELLED" };
const old: LyActivity = { ...conv, time: "2025-12-01T10:00:00Z" };

const file = buildRemoteLightyear(
  "2026-12-07T00:00:00Z",
  [{ id: "a", name: "Teszt", currency: "HUF", cash: [], holdings: [], activities: [order, conv, cancelled, old] }],
  { i1: { symbol: "TETF" } },
);

describe("fees", () => {
  it("collects every fee of the completed activities, none of a cancelled one", () => {
    const e = collectFees(file);
    expect(e.map((x) => x.kind).sort()).toEqual(["CONVERSION_FEE", "CONVERSION_FEE", "EXECUTION_FEE", "HU_FTT_FEE"]);
  });
  it("reports a year in forints, by kind and month", () => {
    const r = feeReport(collectFees(file), 2026, (ccy) => (ccy === "EUR" ? 400 : 1));
    expect(r.totalHuf).toBeCloseTo(140 + 1.5 * 400);
    expect(r.byMonth[2]).toBeCloseTo(740);
    expect(r.count).toBe(3);
  });
  it("lists the years newest first", () => {
    expect(feeYears(collectFees(file))).toEqual([2026, 2025]);
  });
});
