import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "./model";
import { computeAccountSummary } from "./portfolio";
import { parseLightyear } from "./parsers/lightyear";
import {
  activityInstant,
  accountsToCreate,
  activityToTransactions,
  newAccountFor,
  pairRows,
  planFeed,
  suggestAccountMap,
  verifyAccount,
} from "./lightyearMap";
import type { LyAccount, LyActivity, RemoteLightyearFile } from "./lightyearRemote";

// Invented data. The connector's shapes are the real ones; the amounts are made up.
const LY_A = "11111111-0000-4000-8000-000000000001";
const LY_B = "11111111-0000-4000-8000-000000000002";
const INST = "22222222-0000-4000-8000-000000000001";

const instruments = { [INST]: { symbol: "TETF", name: "Test ETF", isin: "IE0000000001", type: "ETF", currency: "EUR" } };

const transfer = (time: string, amount: number): LyActivity => ({ type: "INTERNAL_TRANSFER", state: "COMPLETE", time, bookedTime: time, amount: { amount, currency: "HUF" } });
const conversion = (time: string, from = 40000, fee = 140, to = 107.63): LyActivity => ({
  type: "CONVERSION",
  state: "COMPLETE",
  time,
  amount: { amount: to, currency: "EUR" },
  details: { fromAmount: { amount: from, currency: "HUF" }, toAmount: { amount: to, currency: "EUR" }, rate: 0.0027, fee: { amount: fee, currency: "HUF" } },
});
const buy = (time: string, qty = 8.5, total = 108, fee = 1): LyActivity => ({
  type: "ORDER",
  state: "COMPLETE",
  time,
  bookedTime: time,
  amount: { amount: -total, currency: "EUR" },
  instrumentId: INST,
  details: { side: "BUY", orderType: "MARKET", requestedQuantity: qty, filledQuantity: qty, averagePrice: { amount: 12.5, currency: "EUR" }, valueExcludingFees: { amount: total - fee, currency: "EUR" }, fees: { EXECUTION_FEE: { amount: fee, currency: "EUR" } }, totalCostOrProceeds: { amount: total, currency: "EUR" }, fillTime: time },
});
const sell = (time: string): LyActivity => ({
  type: "ORDER",
  state: "COMPLETE",
  time,
  amount: { amount: 100, currency: "EUR" },
  instrumentId: INST,
  details: { side: "SELL", requestedQuantity: 2, filledQuantity: 2, averagePrice: { amount: 51, currency: "EUR" }, valueExcludingFees: { amount: 102, currency: "EUR" }, fees: { EXECUTION_FEE: { amount: 1, currency: "EUR" }, SEC_FEE: { amount: 1, currency: "EUR" } }, totalCostOrProceeds: { amount: 100, currency: "EUR" } },
});

const account = (id: string, activities: LyActivity[], over: Partial<LyAccount> = {}): LyAccount => ({ id, name: "Teszt", currency: "HUF", cash: [], holdings: [], activities, ...over });
const fileOf = (...accounts: LyAccount[]): RemoteLightyearFile => ({ version: 1, generatedAt: "2026-12-07T08:00:00.000Z", accounts, instruments });
const app = (id: string, over: Partial<Account> = {}): Account => ({ id, name: id, provider: "lightyear", kind: "regular", currency: "HUF", ...over });

/** The same three events as a statement CSV (the CSV's clock is the connector's UTC clock). */
const CSV = `"Date","Reference","Ticker","ISIN","Type","Quantity","CCY","Price/share","Gross Amount","FX Rate","Fee","Net Amt.","Tax Amt."
"01/12/2026 10:00:02","OR-AAAAAAAAAA","TETF","IE0000000001","Buy","8.5","EUR","12.5","108.00","","1.00","107.00",""
"01/12/2026 10:00:01","CN-BBBBBBBBBB","EUR","","Conversion","","EUR","","107.63","362.52900","","107.63",""
"01/12/2026 10:00:01","CN-BBBBBBBBBB","HUF","","Conversion","","HUF","","-40000.00","0.0027","140.00","-39860.00",""
"01/12/2026 09:59:00","IT-CCCCCCCCCC","","","Deposit","","HUF","","40000.00","","","40000.00",""`;

const csvAccount = () => {
  const p = parseLightyear("AccountStatement-LY-TEST1-2026.csv", CSV, []);
  return { account: p.accounts[0], txs: p.transactions, instruments: p.instruments };
};
const apiThree = () => [transfer("2026-12-01T09:59:00Z", 40000), conversion("2026-12-01T10:00:01Z"), buy("2026-12-01T10:00:02Z")];

describe("activityToTransactions", () => {
  const map = (activities: LyActivity[]) => activityToTransactions(fileOf(account(LY_A, activities)), account(LY_A, activities), "acc");
  const row = (activities: LyActivity[], type: string) => map(activities).txs.map((r) => r.tx).filter((t) => t.type === type);

  it("a buy: gross = what was paid incl. fees, net = without, the quantity, the price, the fee", () => {
    const [t] = row([buy("2026-12-01T10:00:02Z")], "buy");
    expect(t).toMatchObject({ currency: "EUR", grossAmount: 108, fee: 1, netAmount: 107, quantity: 8.5, pricePerUnit: 12.5, instrumentKey: "IE0000000001", accountId: "acc" });
  });

  it("a sell: net = what came in, gross = the value without fees, all the fees added", () => {
    const [t] = row([sell("2026-12-02T10:00:00Z")], "sell");
    expect(t).toMatchObject({ grossAmount: 102, netAmount: 100, fee: 2, quantity: 2 });
  });

  it("a conversion is two legs of one reference; the sending leg is negative, the HUF → X leg carries the net rate", () => {
    const legs = row([conversion("2026-12-01T10:00:01Z")], "conversion");
    expect(legs).toHaveLength(2);
    expect(legs[0].reference).toBe(legs[1].reference);
    expect(legs[0].id).not.toBe(legs[1].id);
    expect(legs[0]).toMatchObject({ currency: "HUF", grossAmount: -40000, fee: 140, netAmount: -39860 });
    expect(legs[1]).toMatchObject({ currency: "EUR", grossAmount: 107.63, netAmount: 107.63 });
    expect(legs[1].fxRate).toBeCloseTo(39860 / 107.63, 6);
  });

  it("an internal transfer is a deposit or a withdrawal with an IT- reference", () => {
    const rows = [...row([transfer("2026-12-01T09:00:00Z", 5000)], "deposit"), ...row([transfer("2026-12-01T09:00:00Z", -5000)], "withdrawal")];
    expect(rows).toHaveLength(2);
    for (const t of rows) {
      expect(t.reference).toMatch(/^IT-API-/);
      expect(t.grossAmount).toBe(5000);
    }
  });

  it("a deposit keeps its fee; a bank deposit is NOT an internal transfer", () => {
    const [t] = row([{ type: "DEPOSIT", state: "COMPLETE", time: "2026-12-01T09:00:00Z", amount: { amount: 40000, currency: "HUF" }, details: { fee: { amount: 240, currency: "HUF" } } }], "deposit");
    expect(t).toMatchObject({ grossAmount: 40000, netAmount: 40000, fee: 240 });
    expect(t.reference).toMatch(/^DT-API-/);
  });

  it("dates are the true instants, not shifted", () => {
    const [t] = row([buy("2026-12-01T10:00:02.123456Z")], "buy");
    expect(t.date).toBe("2026-12-01T10:00:02.123Z");
    expect(activityInstant(buy("2026-12-01T10:00:02Z"))).toBe("2026-12-01T10:00:02.000Z");
  });

  it("only completed ones count; an unknown type is said, not guessed", () => {
    const r = map([{ ...buy("2026-12-01T10:00:02Z"), state: "CANCELLED" }, { ...buy("2026-12-01T11:00:00Z"), state: "PENDING" }, { type: "COUPON_PAYMENT", state: "COMPLETE", time: "2026-12-01T12:00:00Z", amount: { amount: 5, currency: "HUF" } }]);
    expect(r.txs).toHaveLength(0);
    expect(r.warnings).toEqual(["A(z) COUPON_PAYMENT típusú tevékenységeket az app még nem ismeri, kimaradtak."]);
  });

  it("a tax withholding is money out counted as tax; a charge is a fee", () => {
    const r = map([
      { type: "TRANSACTION", state: "COMPLETE", time: "2026-12-01T09:00:00Z", amount: { amount: -15, currency: "EUR" } },
      { type: "CHARGE", state: "COMPLETE", time: "2026-12-01T10:00:00Z", amount: { amount: -2, currency: "EUR" } },
    ]);
    expect(r.txs.map((x) => [x.tx.type, x.tx.netAmount, x.tx.taxAmount, x.tx.fee])).toEqual([["fee", -15, 15, undefined], ["fee", -2, undefined, 2]]);
  });

  it("the ids are deterministic and the instrument comes with its papers' data", () => {
    const a = map(apiThree());
    const b = map([...apiThree()].reverse());
    expect(a.txs.map((r) => r.tx.id).sort()).toEqual(b.txs.map((r) => r.tx.id).sort());
    expect(new Set(a.txs.map((r) => r.tx.id)).size).toBe(a.txs.length);
    expect(a.instruments).toEqual([{ key: "IE0000000001", name: "TETF", type: "etf", isin: "IE0000000001", ticker: "TETF", currency: "EUR" }]);
  });
});

describe("the CSV and the connector agree", () => {
  it("the same events give the same holdings, cash and costs, and pair one to one", () => {
    const csv = csvAccount();
    const file = fileOf(account(LY_A, apiThree()));
    const api = activityToTransactions(file, file.accounts[0], csv.account.id);
    const imap = new Map(csv.instruments.map((i) => [i.key, i]));
    const fromCsv = computeAccountSummary(csv.account, csv.txs, imap, new Map(), {});
    const fromApi = computeAccountSummary(csv.account, api.txs.map((r) => r.tx), imap, new Map(), {});
    expect(fromApi.holdings.map((h) => [h.instrumentKey, h.quantity, h.costBasisHuf])).toEqual(fromCsv.holdings.map((h) => [h.instrumentKey, h.quantity, h.costBasisHuf]));
    for (const ccy of Object.keys(fromCsv.cash)) expect(fromApi.cash[ccy]).toBeCloseTo(fromCsv.cash[ccy], 6);
    expect(fromApi.netDepositedHuf).toBe(fromCsv.netDepositedHuf);
    expect(fromApi.feesHuf).toBeCloseTo(fromCsv.feesHuf, 6);

    const pairing = pairRows(csv.txs, api.txs);
    expect(pairing.matched).toHaveLength(4);
    expect(pairing.apiOnly).toEqual([]);
    expect(pairing.csvOnly).toEqual([]);
  });

  it("a row far from the other in time, or of another amount, does not pair", () => {
    const csv = csvAccount();
    const late = fileOf(account(LY_A, [transfer("2026-12-09T09:59:00Z", 40000)]));
    const apiLate = activityToTransactions(late, late.accounts[0], csv.account.id);
    expect(pairRows(csv.txs, apiLate.txs).matched).toHaveLength(0);
    const other = fileOf(account(LY_A, [transfer("2026-12-01T09:59:00Z", 41000)]));
    expect(pairRows(csv.txs, activityToTransactions(other, other.accounts[0], csv.account.id).txs).matched).toHaveLength(0);
  });

  it("equal rows pair one to one, not many to one", () => {
    const csv = csvAccount();
    const twice = fileOf(account(LY_A, [transfer("2026-12-01T09:59:00Z", 40000), transfer("2026-12-01T09:59:30Z", 40000)]));
    const p = pairRows(csv.txs, activityToTransactions(twice, twice.accounts[0], csv.account.id).txs);
    expect(p.matched).toHaveLength(1);
    expect(p.apiOnly).toHaveLength(1);
  });
});

describe("verifyAccount", () => {
  const csv = csvAccount();
  const holdings = [{ instrumentId: INST, quantity: 8.5, isin: "IE0000000001", symbol: "TETF" }];
  const cash = [{ currency: "HUF", amount: 0 }, { currency: "EUR", amount: -0.37 }];
  const verify = (activities: LyActivity[], over: Partial<LyAccount> = {}, txs: Transaction[] = csv.txs) => {
    const file = fileOf(account(LY_A, activities, { holdings, cash, ...over }));
    return verifyAccount(file, file.accounts[0], csv.account, txs, csv.instruments);
  };

  it("green: everything pairs, the quantities and the cash are Lightyear's", () => {
    const c = verify(apiThree());
    expect(c.ok).toBe(true);
    expect(c.counts).toEqual({ matched: 4, fresh: 0, gaps: 0, csvOnly: 0 });
    expect(c.cutoff).toBe("2026-12-01T10:00:02.000Z");
  });

  it("an activity after the cutoff is added to the ledger — and the account then matches Lightyear", () => {
    const more = [...apiThree(), buy("2026-12-03T10:00:00Z", 1.5, 20, 1)];
    expect(verify(more, { holdings: [{ ...holdings[0], quantity: 10 }], cash: [{ currency: "HUF", amount: 0 }, { currency: "EUR", amount: -20.37 }] }).counts.fresh).toBe(1);
    const c = verify(more, { holdings: [{ ...holdings[0], quantity: 10 }], cash: [{ currency: "HUF", amount: 0 }, { currency: "EUR", amount: -20.37 }] });
    expect(c.ok).toBe(true);
    expect(c.fresh).toHaveLength(1);
    // without it the quantity is short: red
    expect(verify(more, { holdings: [{ ...holdings[0], quantity: 10 }] }, csv.txs.slice(0, 0)).ok).toBe(false);
  });

  it("red: a quantity or the cash differs from Lightyear's", () => {
    const q = verify(apiThree(), { holdings: [{ ...holdings[0], quantity: 9 }] });
    expect(q.ok).toBe(false);
    expect(q.items[0].detail).toContain("TETF");
    expect(verify(apiThree(), { cash: [{ currency: "HUF", amount: 500 }, ...cash.slice(1)] }).items[1].ok).toBe(false);
  });

  it("red: a gap — an old activity the CSV lacks (the cutoff is after it)", () => {
    const c = verify([...apiThree(), transfer("2026-11-20T09:00:00Z", 1000)]);
    expect(c.ok).toBe(false);
    expect(c.counts.gaps).toBe(1);
    expect(c.items[2].ok).toBe(false);
  });

  it("red: a CSV row the connector does not know", () => {
    const orphan: Transaction = { ...csv.txs[0], id: "x", type: "deposit", reference: "DT-X", date: "2026-12-01T10:30:00.000Z", grossAmount: 777, netAmount: 777, currency: "HUF", instrumentKey: undefined, quantity: undefined };
    const c = verify(apiThree(), {}, [...csv.txs, orphan]);
    expect(c.ok).toBe(false);
    expect(c.counts.csvOnly).toBe(1);
  });

  it("a CSV row older than the connector's whole list is outside its window, not an orphan", () => {
    const old: Transaction = { ...csv.txs[0], id: "old", type: "deposit", reference: "DT-OLD", date: "2026-01-05T10:00:00.000Z", grossAmount: 1, netAmount: 1, currency: "HUF", instrumentKey: undefined, quantity: undefined };
    expect(verify(apiThree(), { cash: [{ currency: "HUF", amount: 1 }, ...cash.slice(1)] }, [...csv.txs, old]).counts.csvOnly).toBe(0);
  });

  it("red: an activity of a type the app does not know", () => {
    const c = verify([...apiThree(), { type: "COUPON_PAYMENT", state: "COMPLETE", time: "2026-12-02T10:00:00Z", amount: { amount: 5, currency: "HUF" } }]);
    expect(c.ok).toBe(false);
    expect(c.items.at(-1)!.label).toBe("Ismeretlen tevékenység");
  });
});

describe("suggestAccountMap", () => {
  const csv = csvAccount();
  const second = app("lightyear-other");
  const txs = [...csv.txs, { ...csv.txs[3], id: "t2", accountId: second.id, reference: "IT-2" }];

  it("pairs by the papers held, and the empty ones by their transfers", () => {
    const file = fileOf(
      account(LY_A, apiThree(), { holdings: [{ instrumentId: INST, quantity: 8.5, isin: "IE0000000001" }] }),
      account(LY_B, [transfer("2026-12-01T09:00:00Z", 5)]),
    );
    const s = suggestAccountMap(file, [csv.account, second], txs, csv.instruments);
    expect(s.map((x) => [x.lyId, x.accountId])).toEqual([[LY_A, csv.account.id], [LY_B, second.id]]);
  });

  it("one to one, a switched-on account stays where it is, a spare Lightyear account gets none", () => {
    const file = fileOf(account(LY_A, apiThree()), account(LY_B, []));
    const fixed = { ...second, lightyearId: LY_B };
    const s = suggestAccountMap(file, [csv.account, fixed], txs, csv.instruments);
    expect(s.find((x) => x.lyId === LY_B)).toMatchObject({ accountId: second.id, reason: "már bekötve" });
    expect(s.find((x) => x.lyId === LY_A)!.accountId).toBe(csv.account.id);
    expect(suggestAccountMap(file, [csv.account], txs, csv.instruments).filter((x) => !x.accountId)).toHaveLength(1);
  });
});

describe("planFeed", () => {
  const csv = csvAccount();
  const on = { ...csv.account, lightyearId: LY_A, lightyearFrom: "2026-12-01T10:00:02.000Z" };
  const file = fileOf(account(LY_A, [...apiThree(), buy("2026-12-03T10:00:00Z", 1.5, 20, 1), { ...buy("2026-12-04T10:00:00Z"), state: "PENDING" }]));

  it("adds the completed activities after the cutoff, nothing before it", () => {
    const r = planFeed(file, [on], []);
    expect(r.transactions.map((t) => [t.type, t.quantity])).toEqual([["buy", 1.5]]);
    expect(r.instruments.map((i) => i.key)).toEqual(["IE0000000001"]);
  });

  it("is idempotent: what the app has is not added again", () => {
    const first = planFeed(file, [on], []);
    expect(planFeed(file, [on], first.transactions.map((t) => t.id)).transactions).toEqual([]);
  });

  it("an account that is not switched on gets nothing", () => {
    expect(planFeed(file, [csv.account], []).transactions).toEqual([]);
    expect(planFeed(file, [{ ...on, lightyearFrom: undefined }], []).transactions).toEqual([]);
    expect(planFeed(file, [{ ...on, lightyearId: "ismeretlen" }], []).transactions).toEqual([]);
  });

  it("a pending activity that completes later is picked up on its own", () => {
    const later = fileOf(account(LY_A, [...apiThree(), { ...buy("2026-12-04T10:00:00Z"), state: "COMPLETE" }]));
    expect(planFeed(later, [on], []).transactions).toHaveLength(1);
  });
});

export type { Instrument };

describe("a new connector account", () => {
  const tbsz = account("ly-new", [], { name: "TBSZ 2027" });
  it("builds a tbsz account of the gyűjtőév from the name, switched on from the start", () => {
    const a = newAccountFor(tbsz);
    expect(a).toMatchObject({ id: "ly-ly-new", kind: "tbsz", tbszYear: 2027, provider: "lightyear", lightyearId: "ly-new" });
    expect(Date.parse(a.lightyearFrom!)).toBe(0);
    expect(newAccountFor(account("x", [], { name: "Főszámla" })).kind).toBe("regular");
  });
  it("creates it only for an account no app account stands for, and not one that was deleted", () => {
    const file = fileOf(account(LY_A, apiThree()), tbsz);
    const mapped = app("A", { lightyearId: LY_A, lightyearFrom: "2026-01-01T00:00:00.000Z" });
    expect(accountsToCreate(file, [mapped], [], [], {}).map((a) => a.lightyearId)).toEqual(["ly-new"]);
    expect(accountsToCreate(file, [mapped], [], [], { "ly-ly-new": "2026-12-01" })).toEqual([]);
    // a free app account is the better match: it is for the owner to decide, nothing is created
    expect(accountsToCreate(file, [mapped, app("B")], [], [], {})).toEqual([]);
  });
});
