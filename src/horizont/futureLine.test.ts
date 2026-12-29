import { describe, expect, it } from "vitest";
import { deflateResult, inflationFactor, projectForecast, type ForecastAssumptions, type ForecastPoint } from "../lib/forecast";
import { computePortfolio } from "../lib/portfolio";
import type { Account, Instrument, Transaction } from "../lib/model";
import { DAY, valueAt } from "./camera";
import { futureLine, monthEnd } from "./futureLine";

// Invented numbers. "Now" is four days before a month's end.
const NOW = new Date(2026, 11, 28, 12).getTime();
const START = 10_000_000;
const SPREAD = 300_000; // one month's
const flat = (real: (i: number) => number, n = 24): ForecastPoint[] =>
  Array.from({ length: n + 1 }, (_, i) => {
    const s = SPREAD * Math.sqrt(i);
    const ts = new Date(2026, 11 + i, 1).getTime();
    return { ts, month: "", contributed: 0, real: real(i), pess: real(i) - s, opt: real(i) + s };
  });
const read = (line: ReturnType<typeof futureLine>, ts: number) => {
  const at = (k: "pess" | "real" | "opt") => valueAt(line, ts, (p) => p[k]);
  return { real: at("real"), up: at("opt") - at("real"), down: at("real") - at("pess") };
};

describe("futureLine", () => {
  it("the band has the spread of the days ahead, not of a whole month", () => {
    const line = futureLine(flat(() => START), [], NOW, START);
    expect(line[0]).toEqual({ ts: NOW, real: START, pess: START, opt: START });
    for (const days of [1, 4, 15, 34, 60, 200, 500]) {
      const { up, down } = read(line, NOW + days * DAY);
      const right = SPREAD * Math.sqrt(days / (365.25 / 12));
      expect(up / right, `${days} days`).toBeGreaterThan(0.97);
      expect(up / right, `${days} days`).toBeLessThan(1.03);
      expect(down).toBeCloseTo(up);
    }
  });

  it("a month's point stands at the month's end", () => {
    const line = futureLine(flat((i) => START + i * 100_000), [], NOW, START);
    expect(read(line, monthEnd(new Date(2027, 1, 1).getTime())).real).toBeCloseTo(START + 200_000);
    expect(line[line.length - 1].ts).toBe(monthEnd(new Date(2028, 11, 1).getTime()));
  });

  it("a goal is a step on its day; its coupons stay in until then", () => {
    // January's 700 k coupon is withheld, 600 k more leaves with it on March 12.
    const pay = { ts: new Date(2027, 2, 12).getTime(), month: 3, huf: 1_300_000, kept: [0, 700_000, 700_000] };
    const real = (i: number) => START + i * 700_000 - (i >= 1 ? 700_000 : 0) - (i >= 3 ? 600_000 : 0);
    const line = futureLine(flat(real), [pay], NOW, START);
    const upTo = line.filter((p) => p.ts < pay.ts);
    for (let i = 1; i < upTo.length; i++) expect(upTo[i].real).toBeGreaterThanOrEqual(upTo[i - 1].real);
    expect(read(line, monthEnd(new Date(2027, 1, 1).getTime())).real).toBeCloseTo(START + 1_400_000);
    expect(read(line, pay.ts - 1).real - read(line, pay.ts).real).toBeCloseTo(1_300_000, -2);
    expect(read(line, monthEnd(pay.ts)).real).toBeCloseTo(real(3));
  });

  it("a payment due today, a horizon already behind and no points", () => {
    const today = { ts: new Date(2026, 11, 28).getTime(), month: 0, huf: 500_000, kept: [] };
    const line = futureLine(flat(() => START - 500_000), [today], NOW, START);
    expect(line[0].real).toBe(START);
    expect(line[1].real).toBeCloseTo(START - 500_000, 0);
    expect(futureLine(flat(() => START, 1), [], new Date(2027, 5, 1).getTime(), START)).toEqual([]);
    expect(futureLine([], [], NOW, START)).toEqual([]);
  });
});

it("the engine's payouts put back exactly what it took out", () => {
  const acc = { id: "k", name: "K", provider: "allamkincstar", kind: "treasury", currency: "HUF" } as Account;
  const bond = {
    key: "b", name: "Teszt kötvény", type: "gov_bond", currency: "HUF", maturity: "2031-01-23",
    bond: { issueDate: "2026-01-06", couponRate: 0.08, couponIntervalMonths: 3, firstCouponDate: "2026-04-23", maturity: "2031-01-23" },
  } as Instrument;
  const at = new Date(2026, 0, 6).toISOString();
  const txs = [
    { id: "1", accountId: "k", date: at, type: "deposit", currency: "HUF", grossAmount: START, netAmount: START },
    { id: "2", accountId: "k", date: at, type: "buy", instrumentKey: "b", quantity: START, currency: "HUF", grossAmount: START, netAmount: -START },
  ] as Transaction[];
  const now = new Date(NOW);
  const summary = computePortfolio([acc], txs, new Map([["b", bond]]), new Map(), {}, now);
  const a = { annualReturn: { pess: 0, real: 0, opt: 0 }, monthlySavingHuf: 300_000, savingGrowth: 0, reinvestTarget: "cash", reinvestBondRate: 0, months: 12 } as unknown as ForecastAssumptions;
  const without = projectForecast(summary, a, [], now);
  const goal = projectForecast(summary, a, [{ id: "goal:g", date: "2027-03-12", amountHuf: 900_000, couponCapHuf: 900_000, includeCoupons: true }], now);
  expect(goal.payouts).toHaveLength(1);
  expect(goal.payouts[0]).toMatchObject({ month: 3, huf: 900_000 });
  expect(goal.payouts[0].kept.map(Math.round)).toEqual([0, 200_000, 200_000]);
  const line = (r: typeof goal) => futureLine(r.points, r.payouts, NOW, summary.totalValueHuf);
  const [x, y] = [line(without), line(goal)];
  const day = (m: number, d: number) => new Date(2027, m - 1, d).getTime();
  for (const ts of [day(1, 20), day(2, 10), day(3, 11)]) expect(read(y, ts).real).toBeCloseTo(read(x, ts).real, 0);
  for (const ts of [day(3, 12), day(4, 20), day(9, 1)]) expect(read(x, ts).real - read(y, ts).real).toBeCloseTo(900_000, 0);
  // In today's money too: a coupon kept for years is worth what that month's money is.
  const long = { ...a, months: 72 };
  const far = [{ id: "goal:g", date: "2032-06-10", amountHuf: 900_000, couponCapHuf: 900_000, includeCoupons: true }];
  const [p, q] = [[], far].map((e) => line(deflateResult(projectForecast(summary, long, e, now), 0.1)));
  for (const y0 of [2027, 2029, 2031]) {
    const ts = monthEnd(new Date(y0, 5, 1).getTime());
    expect(read(q, ts).real).toBeCloseTo(read(p, ts).real, 0);
  }
});

it("in the day's own forint the line starts together and ends at the forecast's nominal amount", () => {
  const points = flat((i) => START + i * 100_000);
  const line = futureLine(points, [], NOW, START, 0.04);
  expect(line[0].nominal).toBeCloseTo(START, 0);
  const end = line[line.length - 1];
  expect(end.nominal).toBeCloseTo(points[24].real * inflationFactor(0.04, 24), 0);
  line.slice(1).forEach((p) => expect(p.nominal).toBeGreaterThanOrEqual(p.real));
  // Without inflation there is no second line.
  expect(futureLine(points, [], NOW, START).every((p) => p.nominal === undefined)).toBe(true);
});
