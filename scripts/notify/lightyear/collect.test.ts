import { describe, expect, it } from "vitest";
import { LightyearFetchError, assembleFetch, toolCalls, type FetchWindow } from "./collect";
import { ACC_MAIN, ACC_TBSZ, INST_ETF, balances, buy, conversion, goodCalls, streamOf, type FakeCall } from "./testFakes";

const W: FetchWindow = { from: "2026-01-01", to: "2026-12-08" };
const fetched = (calls: FakeCall[], w = W) => assembleFetch(toolCalls(streamOf(calls)), w);
const hole = (calls: FakeCall[]) => {
  expect(() => fetched(calls)).toThrow(LightyearFetchError);
  try {
    fetched(calls);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("toolCalls", () => {
  it("pairs the connector's calls with their parsed results and ignores other tools", () => {
    const events = streamOf([{ name: "listAccounts", input: {}, result: { items: [] } }]);
    events.push(
      { type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "mcp__other__thing", input: {} }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "{}" }] } },
    );
    expect(toolCalls(events)).toEqual([{ name: "listAccounts", input: {}, result: { items: [] }, isError: false }]);
  });

  it("takes a plain-string result too, and keeps non-JSON text as text", () => {
    const events = [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "mcp__lightyear__getBalances", input: { accountId: "a" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "Unauthorized" }] } },
    ];
    expect(toolCalls(events)).toEqual([{ name: "getBalances", input: { accountId: "a" }, result: "Unauthorized", isError: true }]);
  });

  it("drops a call that never got its result", () => {
    const events = [{ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: "mcp__lightyear__listAccounts", input: {} }] } }];
    expect(toolCalls(events)).toEqual([]);
  });
});

describe("assembleFetch", () => {
  const tx = buy("2026-12-03T12:15:34Z");
  const conv = conversion("2026-12-03T12:15:32Z");

  it("builds the accounts from the tool results alone", () => {
    const r = fetched(goodCalls(W, { [ACC_TBSZ]: [[tx, conv]] }, { [ACC_TBSZ]: balances({ quantity: 472.475739287, cash: 6.4 }) }));
    expect(r.accounts.map((a) => a.name)).toEqual(["Főszámla", "TBSZ"]);
    const tbsz = r.accounts.find((a) => a.id === ACC_TBSZ)!;
    expect(tbsz.activities).toEqual([tx, conv]);
    expect(tbsz.holdings).toEqual([{ instrumentId: INST_ETF, symbol: "TETF", name: "Test ETF", isin: "IE0000000001", type: "ETF", currency: "EUR", quantity: 472.475739287 }]);
    expect(tbsz.cash).toEqual([{ currency: "HUF", amount: 6.4 }]);
    expect(r.accounts.find((a) => a.id === ACC_MAIN)!.activities).toEqual([]);
    expect(r.instruments[INST_ETF]).toMatchObject({ symbol: "TETF", isin: "IE0000000001", currency: "EUR" });
  });

  it("follows the pages to the last one", () => {
    const more = buy("2026-11-30T10:00:00Z");
    const r = fetched(goodCalls(W, { [ACC_TBSZ]: [[tx], [more]] }));
    expect(r.accounts.find((a) => a.id === ACC_TBSZ)!.activities).toEqual([tx, more]);
  });

  it("a hole is an error: no account list, no balances, no activity list", () => {
    expect(hole([])).toContain("számlalista");
    expect(hole(goodCalls(W, {}).filter((c) => c.name !== "getBalances" || c.input.accountId !== ACC_TBSZ))).toContain("TBSZ számla egyenlege");
    expect(hole(goodCalls(W, {}).filter((c) => c.name !== "listActivity" || c.input.accountId !== ACC_MAIN))).toContain("Főszámla számla tevékenység-listája");
  });

  it("a hole is an error: the paging stopped, or skipped a page", () => {
    const calls = goodCalls(W, { [ACC_TBSZ]: [[tx], [tx], [tx]] });
    const noLast = calls.filter((c) => !(c.name === "listActivity" && c.input.accountId === ACC_TBSZ && c.input.page === 2));
    expect(hole(noLast)).toContain("nincs végig lapozva");
    const noMiddle = calls.filter((c) => !(c.name === "listActivity" && c.input.accountId === ACC_TBSZ && c.input.page === 1));
    expect(hole(noMiddle)).toContain("1. oldala hiányzik");
  });

  it("a hole is an error: the default 30-day window, a type filter or another end instead of the one asked", () => {
    const withInput = (patch: Record<string, unknown>) =>
      goodCalls(W, {}).map((c) => (c.name === "listActivity" && c.input.accountId === ACC_TBSZ ? { ...c, input: { ...c.input, ...patch } } : c));
    expect(hole(withInput({ from: "2026-11-07" }))).toContain("kezdete 2026-11-07");
    expect(hole(withInput({ from: undefined }))).toContain("kezdete");
    expect(hole(withInput({ types: ["ORDER"] }))).toContain("szűrt");
    expect(hole(withInput({ to: "2026-12-01" }))).toContain("vége 2026-12-01");
    // no `to` at all is the connector's default (today): fine
    expect(() => fetched(withInput({ to: undefined }))).not.toThrow();
  });

  it("a failed call fails the run with its message", () => {
    const calls = goodCalls(W, {});
    calls[1] = { ...calls[1], result: "Unauthorized", error: true };
    expect(hole(calls)).toContain("getBalances hívás hibát adott: Unauthorized");
  });

  it("an answer of an unknown shape is an error, not a guess", () => {
    const calls = goodCalls(W, {});
    expect(hole(calls.map((c) => (c.name === "getBalances" ? { ...c, result: { oops: 1 } } : c)))).toContain("egyenleg-válasza ismeretlen");
    expect(hole(goodCalls(W, { [ACC_TBSZ]: [[{ type: "ORDER" } as never]] }))).toContain("tevékenység ismeretlen alakú");
    expect(hole(calls.map((c) => (c.name === "listAccounts" ? { ...c, result: { items: [{ id: 1 }] } } : c)))).toContain("számlalista egy eleme");
  });
});
