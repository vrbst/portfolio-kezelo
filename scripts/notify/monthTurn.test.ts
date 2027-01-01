import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRemotePrefs } from "../../src/lib/prefs";
import { computeReturns, monthlyPerformance } from "../../src/lib/returns";
import { fixtureHistory, fixturePriceFile, fixtureSnapshot, VWCE, WBIT } from "../../src/test/fixture";
import { buildContext } from "./data";
import { installLocalStorage } from "./env";

afterEach(() => vi.useRealTimers());

describe("a new month before its first trade", () => {
  // Sunday, 1 November 2026: the quotes are Friday evening's, from another
  // source than Friday's stored closes.
  it("has no market result from the gap between the live quotes and the stored closes", () => {
    const at = new Date(2026, 10, 1, 12);
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    const snapshot = fixtureSnapshot();
    installLocalStorage();
    applyRemotePrefs(snapshot.prefs);
    const history = fixtureHistory("2026-10-30");
    const file = fixturePriceFile(history);
    const marketTime = new Date(2026, 9, 30, 21).getTime();
    const quote = (price: number, k: number) => ({ price: price * k, prevClose: price, marketTime });
    const ctx = buildContext({
      snapshot,
      priceFile: file,
      history,
      fxQuotes: { EUR: quote(file.fx.EUR, 0.996) },
      priceQuotes: { [VWCE]: quote(file.prices[VWCE].price, 0.99), [WBIT]: quote(file.prices[WBIT].price, 0.99) },
      at,
      idleCashHuf: 100_000,
      reserveGraceDays: 45,
    });
    const r = computeReturns(snapshot.accounts, ctx.transactions, ctx.instMap, ctx.prices, ctx.fx, ctx.history, at);
    const last = monthlyPerformance(r.twrIndex, ctx.series, null, "2026-11-01").at(-1)!;
    expect(last.month).toBe("2026-11");
    // What is left is the bonds' interest of half a day: never a loss, and small.
    expect(last.profitHuf).toBeGreaterThanOrEqual(0);
    expect(last.profitHuf).toBeLessThan(5_000);
  });
});
