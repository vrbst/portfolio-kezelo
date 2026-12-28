import { describe, expect, it } from "vitest";
import { bondMarketValue, bondValuationMs } from "./bonds";
import { projectForecast, type ForecastAssumptions, type PlannedExpense } from "./forecast";
import type { Instrument } from "./model";
import type { PortfolioSummary } from "./portfolio";

// Invented bond: 8% a year in quarterly coupons (2% = 20 000 Ft on a face of
// 1 000 000 Ft), next to 500 000 Ft that earns nothing. With no saving and no
// return, everything the line does is the bond's interest.
const FACE = 1_000_000;
const COUPON = 20_000;
const inst = {
  key: "BOND",
  name: "Minta kötvény",
  type: "gov_bond",
  currency: "HUF",
  bond: {
    couponRate: 0.08,
    couponIntervalMonths: 3,
    issueDate: "2025-10-20",
    firstCouponDate: "2026-01-20",
    maturity: "2028-01-20",
  },
} as unknown as Instrument;

const valueAt = (ms: number) => bondMarketValue(inst, FACE, FACE, ms, ms).value;

/** The portfolio as it stands at `now`, the bond at its real value (accrued included). */
const summaryAt = (now: Date, cash = 500_000) => {
  const marketValueHuf = valueAt(bondValuationMs(now.getTime()));
  return {
    totalValueHuf: marketValueHuf + cash,
    netDepositedHuf: 0,
    accounts: [{ account: { id: "A" }, holdings: [{ quantity: FACE, marketValueHuf, instrument: inst }] }],
  } as unknown as PortfolioSummary;
};

const assume: ForecastAssumptions = {
  annualReturn: { pess: 0, real: 0, opt: 0 },
  monthlySavingHuf: 0,
  reinvestTarget: "cash",
  reinvestBondRate: 0,
  months: 20,
};
const run = (now: Date, expenses: PlannedExpense[] = [], cash?: number) =>
  projectForecast(summaryAt(now, cash), assume, expenses, now);
const at = (r: ReturnType<typeof run>, month: string) => r.points.find((p) => p.month === month)!.real;

describe("forecast – a bond's interest builds up daily", () => {
  const NOW = new Date(2026, 11, 28, 10);

  it("a coupon month rises no more than the others: the coupon was mostly in the value already", () => {
    const r = run(NOW);
    // The bond is held to the end of 2027-12; a month earns a third of a coupon.
    for (let i = 1; i <= 12; i++) {
      const step = r.points[i].real - r.points[i - 1].real;
      expect(step, r.points[i].month).toBeGreaterThan((COUPON / 3) * 0.85);
      expect(step, r.points[i].month).toBeLessThan((COUPON / 3) * 1.15);
    }
  });

  it("a month's point is the bond's own value on its last day plus the coupons paid by then", () => {
    const r = run(NOW);
    expect(at(r, "2026-12")).toBeCloseTo(500_000 + valueAt(new Date(2026, 11, 31).getTime()));
    expect(at(r, "2027-01")).toBeCloseTo(500_000 + COUPON + valueAt(new Date(2027, 0, 31).getTime()));
    expect(at(r, "2027-06")).toBeCloseTo(500_000 + 2 * COUPON + valueAt(new Date(2027, 5, 30).getTime()));
  });

  it("in the end the face and every coupon still ahead, nothing else", () => {
    // 2027-01, -04, -07, -10 and 2028-01.
    expect(run(NOW).points.at(-1)!.real).toBeCloseTo(500_000 + FACE + 5 * COUPON);
  });

  it("the part to be sold earns until the sale too, and leaves at its value of that day", () => {
    const sale: PlannedExpense = {
      id: "goal:R",
      date: "2027-03-10",
      amountHuf: 400_000,
      bondSale: { instrumentKey: "BOND", accountId: "A", day: "2027-03-10", quantity: 400_000 },
    } as PlannedExpense;
    const plain = run(NOW);
    const r = run(NOW, [sale]);
    expect(at(r, "2027-02")).toBeCloseTo(at(plain, "2027-02"));
    const leaves = 0.4 * valueAt(new Date(2027, 2, 10).getTime());
    expect(r.payouts[0].huf).toBeCloseTo(leaves);
    // The rest is an ordinary 600 000 Ft bond from then on.
    expect(at(r, "2027-03")).toBeCloseTo(500_000 + COUPON + 0.6 * valueAt(new Date(2027, 2, 31).getTime()));
  });

  it("on the eve of the coupon day, valued for the day itself, the coupon is not counted again", () => {
    // Tuesday 19 January, after the cutoff: valued on the 20th, so the coupon has
    // left the bond's value and stands in the cash (presumed or already booked).
    const eve = new Date(2027, 0, 19, 18);
    const r = run(eve, [], 500_000 + COUPON);
    expect(at(r, "2027-01")).toBeCloseTo(500_000 + COUPON + valueAt(new Date(2027, 0, 31).getTime()));
  });
});
