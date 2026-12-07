// Test fakes for the Lightyear sync: the connector's answers (invented amounts)
// as the claude stream carries them.

import { addDaysIso } from "../../../src/lib/day";
import type { LyActivity } from "../../../src/lib/lightyearRemote";
import type { FetchWindow } from "./collect";

export const ACC_MAIN = "aaaaaaaa-0000-4000-8000-000000000001";
export const ACC_TBSZ = "aaaaaaaa-0000-4000-8000-000000000002";
export const INST_ETF = "bbbbbbbb-0000-4000-8000-000000000001";
export const INST_STOCK = "bbbbbbbb-0000-4000-8000-000000000002";

export const ACCOUNTS = { items: [{ id: ACC_MAIN, name: "Főszámla", currency: "HUF" }, { id: ACC_TBSZ, name: "TBSZ", currency: "HUF" }] };

/** A getBalances answer: prices and values come and go with every quote, quantities and cash do not. */
export function balances(over: { quantity?: number; value?: number; cash?: number; second?: number } = {}) {
  const position = (quantity: number, value: number) => ({
    instrumentId: INST_ETF,
    symbol: "TETF",
    name: "Test ETF",
    isin: "IE0000000001",
    type: "ETF",
    currency: "EUR",
    quantity,
    value,
    valueInAccountCurrency: value * 370,
    costBasis: 1000,
  });
  return {
    currency: "HUF",
    fxRates: { EUR: 370, HUF: 1 },
    totals: { value: over.value ?? 5000 },
    cash: [{ currency: "HUF", amount: over.cash ?? 3, unpaidInterest: 0, lifetimeInterest: 0 }],
    savings: [],
    portfolios: [{ type: "PRIMARY", value: 1, positions: [position(over.quantity ?? 10, over.value ?? 5000)] }, ...(over.second ? [{ type: "OTHER", value: 1, positions: [position(over.second, 1)] }] : [])],
  };
}

export const buy = (time: string, over: Partial<LyActivity> = {}): LyActivity => ({
  type: "ORDER",
  state: "COMPLETE",
  time,
  bookedTime: time,
  amount: { amount: -108, currency: "EUR" },
  instrumentId: INST_ETF,
  details: { side: "BUY", orderType: "MARKET", requestedQuantity: 8.5, fees: { EXECUTION_FEE: { amount: 1, currency: "EUR" } } },
  ...over,
});

export const conversion = (time: string): LyActivity => ({
  type: "CONVERSION",
  state: "COMPLETE",
  time,
  bookedTime: time,
  amount: { amount: 107.63, currency: "EUR" },
  details: { fromAmount: { amount: 40000, currency: "HUF" }, toAmount: { amount: 107.63, currency: "EUR" }, fee: { amount: 140, currency: "HUF" } },
});

export interface FakeCall {
  name: string;
  input: Record<string, unknown>;
  result: unknown;
  error?: boolean;
}

/** The stream events (assistant tool_use, user tool_result) of a list of calls. */
export function streamOf(calls: FakeCall[]): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [{ type: "system", subtype: "init" }];
  calls.forEach((c, i) => {
    const id = `toolu_${i}`;
    events.push({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__lightyear__${c.name}`, input: c.input }] } });
    events.push({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: c.error === true, content: [{ type: "text", text: typeof c.result === "string" ? c.result : JSON.stringify(c.result) }] }] },
    });
  });
  return events;
}

/**
 * The calls of a correct run: accounts, balances and activities per account.
 * `pages[accountId]` = the activity pages (each a list); the last has hasMore false.
 */
export function goodCalls(w: FetchWindow, pages: Record<string, LyActivity[][]>, bal: Record<string, ReturnType<typeof balances>> = {}): FakeCall[] {
  const calls: FakeCall[] = [{ name: "listAccounts", input: {}, result: ACCOUNTS }];
  for (const a of ACCOUNTS.items) calls.push({ name: "getBalances", input: { accountId: a.id }, result: bal[a.id] ?? balances() });
  for (const a of ACCOUNTS.items) {
    const list = pages[a.id] ?? [[]];
    list.forEach((items, page) =>
      calls.push({
        name: "listActivity",
        input: { accountId: a.id, from: w.from, to: w.to, size: 50, page },
        result: { instruments: { [INST_ETF]: { symbol: "TETF", name: "Test ETF", isin: "IE0000000001", type: "ETF", currency: "EUR" } }, investmentPlans: {}, items, hasMore: page < list.length - 1 },
      }),
    );
  }
  // The daily values: every asked window, a day per day of it, valued by its day number.
  for (const h of w.history ?? [])
    for (const a of ACCOUNTS.items) {
      const days = [];
      for (let d = h.from; d <= h.to; d = addDaysIso(d, 1)) days.push({ date: d, totals: { value: Number(d.slice(8)) * 100 } });
      calls.push({ name: "getBalanceHistory", input: { accountId: a.id, from: h.from, to: h.to }, result: { days } });
    }
  return calls;
}
