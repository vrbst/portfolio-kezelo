import { describe, expect, it } from "vitest";
import {
  activityKeys,
  buildRemoteLightyear,
  mergeActivities,
  normalizeBalances,
  parseRemoteLightyear,
  sameLightyear,
  type LyActivity,
} from "./lightyearRemote";

// Invented activities.
const order = (time: string, over: Partial<LyActivity> = {}): LyActivity => ({
  type: "ORDER",
  state: "COMPLETE",
  time,
  instrumentId: "i1",
  amount: { amount: -100, currency: "EUR" },
  details: { side: "BUY", requestedQuantity: 2 },
  ...over,
});

describe("activity keys and merging", () => {
  it("state and amount are not part of the identity: a later fetch of the same activity replaces the stored one", () => {
    const pending = order("2026-12-01T10:00:00Z", { state: "PENDING", amount: undefined });
    const done = order("2026-12-01T10:00:00Z");
    expect(activityKeys([pending])).toEqual(activityKeys([done]));
    expect(mergeActivities([pending], [done])).toEqual([done]);
  });

  it("buy and sell at the same instant, or conversions into different currencies, stay apart", () => {
    const sell = order("2026-12-01T10:00:00Z", { details: { side: "SELL", requestedQuantity: 2 } });
    expect(mergeActivities([order("2026-12-01T10:00:00Z")], [sell])).toHaveLength(2);
    const toEur = { type: "CONVERSION", time: "2026-12-01T10:00:00Z", details: { fromAmount: { currency: "HUF" }, toAmount: { currency: "EUR" } } };
    const toUsd = { ...toEur, details: { fromAmount: { currency: "HUF" }, toAmount: { currency: "USD" } } };
    expect(mergeActivities([toEur], [toUsd])).toHaveLength(2);
  });

  it("two entries equal in everything fixed are both kept (#n), and re-merging them changes nothing", () => {
    const a = order("2026-12-01T10:00:00Z");
    const twice = mergeActivities([], [a, { ...a }]);
    expect(twice).toHaveLength(2);
    expect(mergeActivities(twice, [a, { ...a }])).toEqual(twice);
  });

  it("is newest first with a stable order, whatever the order of the input", () => {
    const x = order("2026-12-03T10:00:00Z");
    const y = order("2026-12-01T10:00:00Z");
    const z = order("2026-12-02T10:00:00Z");
    expect(mergeActivities([y, x], [z]).map((a) => a.time)).toEqual([x.time, z.time, y.time]);
    expect(mergeActivities([], [z, y, x])).toEqual(mergeActivities([x], [y, z]));
  });

  it("keeps what the new fetch did not return (an older activity outside the window)", () => {
    const old = order("2026-03-01T10:00:00Z");
    const fresh = order("2026-12-01T10:00:00Z");
    expect(mergeActivities([old], [fresh])).toEqual([fresh, old]);
  });
});

describe("normalizeBalances", () => {
  const position = (quantity: number, extra: object = {}) => ({ instrumentId: "i1", symbol: "T", currency: "EUR", quantity, value: 123, valueInAccountCurrency: 45678, costBasis: 9, ...extra });

  it("keeps cash and quantities, drops everything that moves with the quotes", () => {
    const r = normalizeBalances({
      cash: [{ currency: "USD", amount: 0.01, unpaidInterest: 0 }, { currency: "HUF", amount: 3, unpaidInterest: 0 }],
      portfolios: [{ positions: [position(10)] }],
    });
    expect(r.cash).toEqual([{ currency: "HUF", amount: 3 }, { currency: "USD", amount: 0.01 }]);
    expect(r.holdings).toEqual([{ instrumentId: "i1", symbol: "T", currency: "EUR", quantity: 10 }]);
  });

  it("adds up an instrument held in several portfolios", () => {
    const r = normalizeBalances({ cash: [], portfolios: [{ positions: [position(10)] }, { positions: [position(2.5)] }] });
    expect(r.holdings).toEqual([{ instrumentId: "i1", symbol: "T", currency: "EUR", quantity: 12.5 }]);
  });

  it("refuses an unknown shape instead of guessing", () => {
    expect(() => normalizeBalances(null)).toThrow();
    expect(() => normalizeBalances({ cash: [], portfolios: [{}] })).toThrow();
    expect(() => normalizeBalances({ cash: [{ currency: "HUF" }], portfolios: [] })).toThrow();
    expect(() => normalizeBalances({ cash: [], portfolios: [{ positions: [{ instrumentId: "i1" }] }] })).toThrow();
  });
});

describe("the stored file", () => {
  const account = { id: "a1", name: "TBSZ", currency: "HUF", cash: [{ currency: "HUF", amount: 3 }], holdings: [{ instrumentId: "i1", quantity: 2 }], activities: [order("2026-12-01T10:00:00Z")] };
  const file = buildRemoteLightyear("2026-12-07T08:00:00.000Z", [account], { i1: { symbol: "T" } });

  it("round-trips through JSON", () => {
    expect(parseRemoteLightyear(JSON.stringify(file))).toEqual(file);
  });

  it("is built in a stable order (accounts and instruments by id)", () => {
    const f = buildRemoteLightyear("2026-12-07T08:00:00.000Z", [{ ...account, id: "b" }, account], { z: {}, i1: {} });
    expect(f.accounts.map((a) => a.id)).toEqual(["a1", "b"]);
    expect(Object.keys(f.instruments)).toEqual(["i1", "z"]);
  });

  it("throws on a damaged or newer file", () => {
    expect(() => parseRemoteLightyear("nem json")).toThrow();
    expect(() => parseRemoteLightyear(JSON.stringify({ ...file, version: 2 }))).toThrow("hibás vagy újabb");
    expect(() => parseRemoteLightyear(JSON.stringify({ ...file, accounts: [{ ...account, cash: "x" }] }))).toThrow();
    expect(() => parseRemoteLightyear(JSON.stringify({ ...file, accounts: [{ ...account, activities: [{ type: "ORDER", time: "nem idő" }] }] }))).toThrow();
    expect(() => parseRemoteLightyear(JSON.stringify({ ...file, generatedAt: 5 }))).toThrow();
  });

  it("is the same apart from the run's time — and only then", () => {
    const later = { ...file, generatedAt: "2026-12-07T11:00:00.000Z" };
    expect(sameLightyear(JSON.stringify(file), later)).toBe(true);
    expect(sameLightyear(JSON.stringify(file), { ...later, accounts: [{ ...account, cash: [{ currency: "HUF", amount: 4 }] }] })).toBe(false);
    expect(sameLightyear(null, file)).toBe(false);
    expect(sameLightyear("nem json", file)).toBe(false);
  });
});
