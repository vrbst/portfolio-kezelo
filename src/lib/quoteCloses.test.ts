import { describe, expect, it } from "vitest";
import { withQuoteCloses } from "./prices";

// Invented sample data.
const at = (m: number, d: number, h: number) => new Date(2026, m - 1, d, h).getTime();
const history = {
  prices: { ETF: [["2026-10-29", 99], ["2026-10-30", 101]] as [string, number][] },
  fx: { EUR: [["2026-10-29", 389], ["2026-10-30", 391]] as [string, number][] },
};

describe("withQuoteCloses", () => {
  it("makes an earlier day's last trade the close of that day", () => {
    const h = withQuoteCloses(
      history,
      { ETF: { price: 100, marketTime: at(10, 30, 21) }, EUR: { price: 390, marketTime: at(10, 30, 22) } },
      "2026-11-01",
    )!;
    expect(h.prices.ETF).toEqual([["2026-10-29", 99], ["2026-10-30", 100]]);
    expect(h.fx.EUR).toEqual([["2026-10-29", 389], ["2026-10-30", 390]]);
    expect(history.prices.ETF[1][1]).toBe(101); // the input is untouched
  });

  it("adds the day when the history lacks it, and holds the quote until today", () => {
    const quotes = { ETF: { price: 100, marketTime: at(10, 30, 21) } };
    const short = { ...history, prices: { ETF: history.prices.ETF.slice(0, 1) } };
    expect(withQuoteCloses(short, quotes, "2026-11-01")!.prices.ETF.at(-1)).toEqual(["2026-10-30", 100]);
    const long = { ...history, prices: { ETF: [...history.prices.ETF, ["2026-10-31", 105] as [string, number]] } };
    expect(withQuoteCloses(long, quotes, "2026-11-01")!.prices.ETF.at(-1)).toEqual(["2026-10-30", 100]);
  });

  it("leaves the history alone for today's trade, an unknown time and a stuck feed", () => {
    for (const marketTime of [at(11, 1, 9), undefined, at(10, 20, 17)])
      expect(withQuoteCloses(history, { ETF: { price: 100, marketTime } }, "2026-11-01")).toBe(history);
  });
});
