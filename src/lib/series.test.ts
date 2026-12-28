import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "./model";
import { computePortfolio } from "./portfolio";
import { buildValueSeries, dayChangeBreakdown, eurDayPct, liveDayOverrides } from "./series";

// Invented sample data: a Lightyear account with 10 units of a EUR ETF and
// 50 EUR of cash. Yesterday: price 100, EUR/HUF 390; today: 110, 400.

const LY: Account = { id: "ly", name: "Lightyear", provider: "lightyear", kind: "regular", currency: "EUR" };
const ETF: Instrument = { key: "IE00TEST", name: "Teszt ETF", ticker: "TST", type: "etf", currency: "EUR" };
const TXS: Transaction[] = [
  { id: "d", accountId: "ly", date: "2026-09-01T10:00:00Z", type: "deposit", currency: "EUR", grossAmount: 1050, netAmount: 1050 },
  { id: "b", accountId: "ly", date: "2026-09-02T10:00:00Z", type: "buy", instrumentKey: ETF.key, quantity: 10, pricePerUnit: 100, currency: "EUR", grossAmount: 1000, netAmount: -1000 },
];
const inst = new Map([[ETF.key, ETF]]);

describe("dayChangeBreakdown", () => {
  it("splits the move into ETF price and EUR/HUF parts that add up", () => {
    // Value yesterday: 1050 × 390 = 409 500; today: (1100 + 50) × 400 = 460 000.
    const total = 460_000 - 409_500;
    const items = dayChangeBreakdown(
      [LY],
      TXS,
      inst,
      new Map([[ETF.key, 110]]),
      { EUR: 400 },
      null,
      "2026-09-27",
      { prices: { [ETF.key]: 100 }, fx: { EUR: 390 } },
      total,
      new Date("2026-09-28T12:00:00Z"),
    );
    const price = items.find((i) => i.kind === "price")!;
    const fx = items.find((i) => i.kind === "fx")!;
    expect(price.abs).toBeCloseTo(10 * 10 * 390); // price move at yesterday's FX
    expect(price.pct).toBeCloseTo(0.1);
    expect(fx.label).toBe("EUR/HUF árfolyam");
    expect(fx.abs).toBeCloseTo(1150 * 10); // ETF + cash, 10 Ft/EUR
    expect(fx.pct).toBeCloseTo(400 / 390 - 1);
    expect(items.some((i) => i.kind === "other")).toBe(false);
    expect(items.reduce((s, i) => s + i.abs, 0)).toBeCloseTo(total);
  });

  it("puts what re-marking can't explain into the 'other' line", () => {
    const items = dayChangeBreakdown(
      [LY],
      TXS,
      inst,
      new Map([[ETF.key, 100]]),
      { EUR: 390 },
      null,
      "2026-09-27",
      { prices: { [ETF.key]: 100 }, fx: { EUR: 390 } },
      -500,
      new Date("2026-09-28T12:00:00Z"),
    );
    expect(items).toEqual([
      expect.objectContaining({ kind: "other", abs: -500 }),
    ]);
  });
});

describe("dayChangeBreakdown — today's own bookings", () => {
  const TB: Instrument = { key: "tb", name: "Diszkont Kincstárjegy D270101", type: "tbill", currency: "HUF", maturity: "2027-01-01" };
  const tk: Account = { id: "tk", name: "Kincstár", provider: "allamkincstar", kind: "treasury", currency: "HUF" };
  const at = (m: number, d: number, h = 0) => new Date(2026, m - 1, d, h);
  const base = { accountId: "tk", currency: "HUF" } as const;
  const bought: Transaction[] = [
    { ...base, id: "1", date: at(1, 5).toISOString(), type: "deposit", grossAmount: 960_000, netAmount: 960_000 },
    { ...base, id: "2", date: at(1, 5).toISOString(), type: "buy", instrumentKey: "tb", quantity: 1_000_000, pricePerUnit: 0.96, grossAmount: 960_000, netAmount: -960_000 },
  ];
  const now = at(9, 29, 12); // a Tuesday, before the bonds' cutoff
  const run = (extra: Transaction[]) => {
    const txs = [...bought, ...extra];
    const map = new Map([["tb", TB]]);
    const net = (list: Transaction[], when: Date) => {
      const s = computePortfolio([tk], list, map, new Map(), {}, when);
      return s.totalValueHuf - s.netDepositedHuf;
    };
    const total = net(txs, now) - net(bought, new Date(2026, 8, 28, 23, 59, 59, 999));
    return { total, items: dayChangeBreakdown([tk], txs, map, new Map(), {}, null, "2026-09-28", {}, total, now) };
  };

  it("names a T-bill sold below its accreted value instead of calling it a fee", () => {
    const half = computePortfolio([tk], bought, new Map([["tb", TB]]), new Map(), {}, new Date(2026, 8, 28, 23, 59, 59, 999)).totalValueHuf / 2;
    const got = Math.round(half) - 279;
    const { total, items } = run([
      { ...base, id: "3", date: at(9, 29).toISOString(), type: "sell", instrumentKey: "tb", quantity: 500_000, grossAmount: got, netAmount: got },
      { ...base, id: "4", date: at(9, 29).toISOString(), type: "withdrawal", grossAmount: got, netAmount: -got },
    ]);
    const sale = items.find((i) => i.kind === "trade");
    expect(sale?.label).toBe("Eladás: Diszkont Kincstárjegy D270101");
    expect(sale?.abs).toBeCloseTo(-279, -1);
    expect(items.some((i) => i.kind === "other")).toBe(false);
    expect(items.reduce((s, i) => s + i.abs, 0)).toBeCloseTo(total, 0);
  });

  it("adds no line for a deposit or without bookings", () => {
    expect(run([]).items.some((i) => i.kind === "trade")).toBe(false);
    const { items } = run([{ ...base, id: "3", date: at(9, 29).toISOString(), type: "deposit", grossAmount: 5_000, netAmount: 5_000 }]);
    expect(items.some((i) => i.kind === "trade" || i.kind === "other")).toBe(false);
  });
});

// Invented sample data: two HUF accounts. Dates are local midnights (as the
// importers store them), built from the local date so the test means the same
// in any time zone.
const localMidnightIso = (m0: number, d: number) => new Date(2026, m0, d).toISOString();
const BANK: Account = { id: "bank", name: "Bank", provider: "manual", kind: "cash", currency: "HUF" };
const AK: Account = { id: "ak", name: "Kincstár", provider: "treasury", kind: "treasury", currency: "HUF" };
const flow = (id: string, accountId: string, d: number, amt: number): Transaction => ({
  id,
  accountId,
  date: localMidnightIso(8, d),
  type: amt > 0 ? "deposit" : "withdrawal",
  currency: "HUF",
  grossAmount: Math.abs(amt),
  netAmount: amt,
});
const invested = (txs: Transaction[], nowDay: number) => {
  const s = buildValueSeries([BANK, AK], txs, new Map(), new Map(), {}, null, new Date(2026, 8, nowDay, 12));
  // Without history only trade days are sampled: read the last sample on/before.
  return { get: (day: string) => s.filter((p) => p.date <= day).at(-1)?.invested };
};

describe("buildValueSeries — flows", () => {
  it("files a local-midnight deposit under its own local day", () => {
    const inv = invested([flow("a", "bank", 1, 1_000_000), flow("b", "ak", 30, 200_000)], 30);
    expect(inv.get("2026-09-29")).toBe(1_000_000);
    expect(inv.get("2026-09-30")).toBe(1_200_000);
  });

  it("does not pair unrelated amounts as money in transit", () => {
    const inv = invested(
      [flow("a", "bank", 1, 1_000_000), flow("w", "bank", 26, -90_000), flow("d", "ak", 30, 200_000)],
      30,
    );
    expect(inv.get("2026-09-26")).toBe(910_000);
    expect(inv.get("2026-09-29")).toBe(910_000);
    expect(inv.get("2026-09-30")).toBe(1_110_000);
  });

  it("bridges a same-amount transfer within 4 days, not later", () => {
    const within = invested(
      [flow("a", "bank", 1, 1_000_000), flow("w", "bank", 26, -200_000), flow("d", "ak", 30, 200_000)],
      30,
    );
    expect(within.get("2026-09-27")).toBe(1_000_000);
    expect(within.get("2026-09-30")).toBe(1_000_000);
    const late = invested(
      [flow("a", "bank", 1, 1_000_000), flow("w", "bank", 25, -200_000), flow("d", "ak", 30, 200_000)],
      30,
    );
    expect(late.get("2026-09-27")).toBe(800_000);
    expect(late.get("2026-09-30")).toBe(1_000_000);
  });

  it("files a bare-day deposit under that day in every time zone", () => {
    const bare: Transaction = { ...flow("a", "bank", 5, 1_000_000), date: "2026-09-05" };
    const inv = invested([bare], 30);
    expect(inv.get("2026-09-04")).toBeUndefined();
    expect(inv.get("2026-09-05")).toBe(1_000_000);
  });
});

describe("buildValueSeries — sampling", () => {
  it("a long history is thinned, but the last month is daily so short ranges have data", () => {
    const old: Transaction[] = [
      { id: "d", accountId: "ly", date: new Date(2020, 0, 2, 10).toISOString(), type: "deposit", currency: "EUR", grossAmount: 1050, netAmount: 1050 },
      { id: "b", accountId: "ly", date: new Date(2020, 0, 3, 10).toISOString(), type: "buy", instrumentKey: ETF.key, quantity: 10, pricePerUnit: 100, currency: "EUR", grossAmount: 1000, netAmount: -1000 },
    ];
    const history = { prices: { [ETF.key]: [["2020-01-03", 100], ["2026-10-06", 120]] as [string, number][] }, fx: { EUR: [["2020-01-03", 390]] as [string, number][] } };
    const s = buildValueSeries([LY], old, inst, new Map([[ETF.key, 120]]), { EUR: 400 }, history, new Date(2026, 9, 7, 12));
    const days = new Set(s.map((p) => p.date));
    expect(days.has("2023-06-15") && days.has("2023-06-16")).toBe(false);
    for (let d = 1; d <= 7; d++) expect(days.has(`2026-10-0${d}`)).toBe(true);
    expect(s.filter((p) => p.date >= "2026-09-23")).toHaveLength(15);
  });
});

describe("liveDayOverrides — today's move only from quotes that traded today", () => {
  const friClose = new Date(2026, 9, 2, 17, 35).getTime(); // Fri 2026-10-02, local
  const monNoon = new Date(2026, 9, 5, 12, 0).getTime();
  const quotes = {
    ETF: { price: 110, prevClose: 100, marketTime: friClose },
    EUR: { price: 390, prevClose: 385, marketTime: friClose },
  };

  it("on Sunday the last session's move is not today's: prices count as unchanged", () => {
    expect(liveDayOverrides(quotes, (k) => k === "ETF", "2026-10-04")).toEqual({
      prices: { ETF: 110 },
      fx: { EUR: 390 },
    });
  });

  it("a quote that traded today uses its previous close", () => {
    const live = { ...quotes, ETF: { ...quotes.ETF, marketTime: monNoon } };
    expect(liveDayOverrides(live, (k) => k === "ETF", "2026-10-05")?.prices).toEqual({ ETF: 100 });
  });

  it("without a trade time (fallback source) it counts as today's", () => {
    const q = { ETF: { price: 110, prevClose: 100 } };
    expect(liveDayOverrides(q, () => true, "2026-10-04")?.prices).toEqual({ ETF: 100 });
  });

  it("null when no held quote has a previous close", () => {
    expect(liveDayOverrides({ X: { price: 1 } }, () => false, "2026-10-04")).toBeNull();
  });
});

describe("eurDayPct", () => {
  it("EUR value change: market move plus forint move, flows netted out", () => {
    // 409 500 HUF @390 = 1050 EUR → 460 000 HUF @400 = 1150 EUR.
    expect(
      eurDayPct({ value: 460_000, invested: 0 }, { value: 409_500, invested: 0 }, 400, 390),
    ).toBeCloseTo(1150 / 1050 - 1, 10);
  });

  it("a deposit today is not a gain", () => {
    // Same EUR value plus a 40 000 HUF (100 EUR) deposit → 0 % move.
    expect(
      eurDayPct({ value: 440_000, invested: 40_000 }, { value: 400_000, invested: 0 }, 400, 400),
    ).toBeCloseTo(0, 10);
  });

  it("flat HUF value with a weaker forint is a EUR loss", () => {
    expect(
      eurDayPct({ value: 400_000, invested: 0 }, { value: 400_000, invested: 0 }, 400, 390),
    ).toBeLessThan(0);
  });

  it("undefined without an EUR rate", () => {
    expect(eurDayPct({ value: 1, invested: 0 }, { value: 1, invested: 0 }, undefined, 390)).toBeUndefined();
  });
});

describe("buildValueSeries — EUR view", () => {
  const history = {
    prices: { X: [["2026-09-01", 1] as [string, number]] },
    fx: {
      EUR: [
        ["2026-09-01", 390],
        ["2026-09-02", 400],
        ["2026-09-03", 410],
        ["2026-09-04", 420],
      ] as [string, number][],
    },
  };

  it("values each day at its own EUR/HUF and converts each flow at its own day's rate", () => {
    const s = buildValueSeries(
      [BANK],
      [flow("a", "bank", 1, 390_000), flow("b", "bank", 3, 410_000)],
      new Map(),
      new Map(),
      { EUR: 420 },
      history,
      new Date(2026, 8, 4, 12),
    );
    const at = (day: string) => s.find((p) => p.date === day)!;
    expect(at("2026-09-02").valueEur).toBeCloseTo(390_000 / 400);
    expect(at("2026-09-02").investedEur).toBeCloseTo(1000);
    // The second deposit adds 1000 EUR (410 000 / 410); the first is not re-priced.
    expect(at("2026-09-03").investedEur).toBeCloseTo(2000);
    expect(at("2026-09-04").investedEur).toBeCloseTo(2000);
    expect(at("2026-09-04").valueEur).toBeCloseTo(800_000 / 420);
  });
});
