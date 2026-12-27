import { beforeEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import type { PortfolioSummary } from "./portfolio";
import type { GlideConfig } from "./glidePath";
import { planFromGlide, type ForecastPlan } from "./forecastPlan";
import { DEFAULT_SETTINGS, assumptionsFrom, projectForecast, projectFromSettings, saveForecastSettings, type ForecastAssumptions } from "./forecast";

const NOW = new Date(2026, 9, 14, 10);
const RET = { pess: 0, real: 0, opt: 0 };

/** Shares worth `growth` plus one bond at face, maturing on `maturity`. */
const portfolio = (growth: number, face: number, maturity = "2028-01-10") =>
  ({
    totalValueHuf: growth + face,
    netDepositedHuf: growth + face,
    cashValueHuf: 0,
    accounts: [
      {
        account: { id: "a" },
        holdings: [
          { instrumentKey: "VWCE", quantity: 1, marketValueHuf: growth, instrument: { key: "VWCE", type: "etf" } },
          { instrumentKey: "FIX", quantity: face, marketValueHuf: face, instrument: { key: "FIX", type: "gov_bond", maturity } },
        ],
      },
    ],
  }) as unknown as PortfolioSummary;

const plan = (p: Partial<ForecastPlan> = {}): ForecastPlan => ({
  growthWeight: 0.6,
  cashShare: 0,
  rollKeys: ["FIX"],
  endMonth: "2031-04",
  ...p,
});
const assume = (p: Partial<ForecastAssumptions> = {}): ForecastAssumptions => ({
  annualReturn: RET,
  monthlySavingHuf: 0,
  reinvestTarget: "growth",
  reinvestBondRate: 0,
  months: 120,
  plan: plan(),
  ...p,
});

const cfg = {
  id: "g",
  savedAt: "2026-01-01T00:00:00.000Z",
  validFrom: "2026-01-01",
  buckets: [
    { id: "eq", name: "Részvény", finalWeight: 0.6, endDate: "2031-04-23" },
    { id: "bond", name: "Állampapír", finalWeight: 0.4, endDate: "2031-04-23" },
  ],
  instruments: {
    VWCE: { bucketId: "eq" },
    SOLD: { bucketId: "eq" },
    FIX: { bucketId: "bond", onMaturity: "reinvest" },
    "old-dkj": { bucketId: "bond", onMaturity: "reinvest" },
  },
} as unknown as GlideConfig;
const TYPES = new Map([["VWCE", { type: "etf" as const }], ["FIX", { type: "gov_bond" as const }]]);

describe("planFromGlide", () => {
  it("reads the final weights; a matured T-bill still listed does not turn the bond bucket into shares", () => {
    expect(planFromGlide(cfg, TYPES)).toEqual({ growthWeight: 0.6, cashShare: 0, rollKeys: ["FIX", "old-dkj"], endMonth: "2031-04" });
    // Nothing held any more in the bond bucket: still a bond bucket.
    expect(planFromGlide(cfg, new Map([["VWCE", { type: "etf" as const }]]))!.growthWeight).toBe(0.6);
  });

  it("no glide path, or one switched off: no plan", () => {
    expect(planFromGlide(undefined, TYPES)).toBeUndefined();
    expect(planFromGlide({ ...cfg, buckets: [] }, TYPES)).toBeUndefined();
  });
});

describe("the forecast follows the glide path", () => {
  it("a maturing bond stays in bonds instead of moving into shares", () => {
    // 6 M shares at +10%, a 4 M bond maturing in 2028, new bonds at 0%, no rebalancing yet.
    const a = assume({ annualReturn: { pess: 0.1, real: 0.1, opt: 0.1 }, months: 48 });
    const r = projectForecast(portfolio(6e6, 4e6), a, [], NOW);
    expect(r.points[48].real).toBeCloseTo(6e6 * 1.1 ** 4 + 4e6, 0);
    // Without the plan the 4 M would have earned 10% too.
    const old = projectForecast(portfolio(6e6, 4e6), { ...a, plan: undefined }, [], NOW);
    expect(old.points[48].real).toBeGreaterThan(r.points[48].real + 1e6);
  });

  it("new money goes to the part below its final weight", () => {
    // Shares far below 60%: all the saving earns the share return; far above: none of it.
    const run = (growth: number, bond: number) =>
      projectForecast(portfolio(growth, bond, "2040-01-10"), assume({ monthlySavingHuf: 100_000, months: 12, annualReturn: { pess: 0, real: 0.12, opt: 0.12 } }), [], NOW).points[12];
    const low = run(1e6, 9e6);
    expect(low.real - low.contributed).toBeGreaterThan(1e6 * 0.12 + 50_000);
    const high = run(9e6, 1e6);
    expect(high.real - high.contributed).toBeCloseTo(9e6 * 0.12, 0);
  });

  it("after the path's end the weights are restored yearly, so shares do not take over", () => {
    const a = assume({ annualReturn: { pess: 0, real: 0.1, opt: 0.1 }, months: 240, plan: plan({ endMonth: "2026-10" }) });
    const r = projectForecast(portfolio(6e6, 4e6, "2026-11-10"), a, [], NOW);
    // 60% at +10% and 40% at 0% is +6% a year, kept for 20 years.
    expect(r.points[240].real / (10e6 * 1.06 ** 20)).toBeCloseTo(1, 1);
  });

  it("at 0% nothing is created or lost, whatever the plan", () => {
    fc.assert(
      fc.property(
        fc.record({
          growth: fc.integer({ min: 0, max: 20_000_000 }),
          face: fc.integer({ min: 0, max: 20_000_000 }),
          saving: fc.integer({ min: 0, max: 500_000 }),
          w: fc.double({ min: 0, max: 1, noNaN: true }),
          roll: fc.boolean(),
          spend: fc.integer({ min: 0, max: 30_000_000 }),
          end: fc.constantFrom("2026-10", "2027-06", "2031-04"),
        }),
        (x) => {
          const r = projectForecast(
            portfolio(x.growth, x.face),
            assume({ monthlySavingHuf: x.saving, plan: plan({ growthWeight: x.w, rollKeys: x.roll ? ["FIX"] : [], endMonth: x.end }) }),
            [{ id: "e", date: "2027-03-01", amountHuf: x.spend }],
            NOW,
          );
          for (const p of r.points) expect(p.real).toBeCloseTo(p.contributed, 2);
        },
      ),
    );
  });
});

describe("projectFromSettings", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    globalThis.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    } as unknown as Storage;
  });
  const run = () => projectFromSettings(portfolio(6e6, 4e6), [], {}, [], {}, NOW);

  it("uses the stored glide path and the target month", () => {
    store.set("pf-glidepath", JSON.stringify([cfg]));
    saveForecastSettings({ ...DEFAULT_SETTINGS, targetMonth: "2036-10" });
    const r = run();
    expect(r.assumptions.plan?.growthWeight).toBe(0.6);
    expect(r.result.points.at(-1)!.month).toBe("2036-10");
  });

  it("the result is in today's forint: a return equal to inflation is flat", () => {
    saveForecastSettings({ ...DEFAULT_SETTINGS, annualReturn: { pess: 0.05, real: 0.05, opt: 0.05 }, inflationPct: 0.05, mcSigma: 0 });
    const r = projectFromSettings(portfolio(6e6, 0), [], {}, [], {}, NOW).result;
    expect(r.points.at(-1)!.real).toBeCloseTo(6e6, 0);
  });

  it("the monthly saving keeps its buying power", () => {
    const a = assumptionsFrom({ ...DEFAULT_SETTINGS, inflationPct: 0.04, savingGrowth: 0 }, 100_000, undefined, NOW);
    expect(a.savingGrowth).toBeCloseTo(0.04, 10);
  });
});
