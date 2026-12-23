import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_CASHFLOW_PATH, parseRemoteCashflow } from "../../../src/lib/cashflowRemote";
import { isComplete } from "../../../src/lib/cashflow";
import { memoryStore } from "../news/testFakes";
import { runCashflowJob, type CashflowJobDeps } from "./job";
import { toRemoteFile, type PocketPilotExport } from "./pocketpilot";

// Invented data. 2026-11-30 is November's payday; December is the running month.
const at = (day: number, hour: number, month = 11) => new Date(2026, month - 1, day, hour, 15);

function exportOf(over: Partial<PocketPilotExport> = {}): PocketPilotExport {
  return {
    version: 2,
    generatedAt: "2026-11-30T08:15:00.000Z",
    today: "2026-11-30",
    through: "2026-11-30",
    lastMonth: "2026-11",
    covered: true,
    months: [
      { month: "2026-11", start: "2026-10-30", end: "2026-11-29", through: "2026-11-29" },
      { month: "2026-12", start: "2026-11-30", end: "2026-12-30", through: "2026-11-30" },
    ],
    items: [
      { id: "t1", day: "2026-11-07", month: "2026-11", kind: "expense", category: "Étel", amountMinor: "125000", currency: "HUF", account: "Bank" },
      { id: "t2", day: "2026-11-08", month: "2026-11", kind: "expense", category: "Út", amountMinor: "1000", currency: "EUR", account: "EUR" },
      { id: "t3", day: "2026-11-30", month: "2026-12", kind: "expense", category: "Étel", amountMinor: "5000", currency: "HUF", account: "Bank" },
    ],
    broker: [{ id: "t4", day: "2026-11-30", broker: "lightyear", out: true, amountMinor: "10000000", currency: "HUF" }],
    ...over,
  };
}

describe("the PocketPilot cash flow job", () => {
  let dir: string;
  let data: PocketPilotExport;
  let store: ReturnType<typeof memoryStore>;
  let deps: CashflowJobDeps;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-cf-"));
    data = exportOf();
    store = memoryStore();
    deps = {
      run: async () => data,
      // Saturday has no rate: Friday's counts.
      rates: async () => ({ EUR: [["2026-11-06", 400], ["2026-11-09", 500]] }),
      store,
      stateFile: join(dir, "state.json"),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("uploads the months in forints, the running one partial, with the broker rows", async () => {
    await runCashflowJob(deps, at(30, 9));
    const file = parseRemoteCashflow(store.files[REMOTE_CASHFLOW_PATH]);
    expect(file.items.map((i) => [i.id, i.huf])).toEqual([
      ["pp:t1", 1250],
      ["pp:t2", 4000],
      ["pp:t3", 50],
    ]);
    expect(file.months.map((m) => [m.month, m.through, isComplete(m)])).toEqual([
      ["2026-11", "2026-11-29", true],
      ["2026-12", "2026-11-30", false],
    ]);
    expect(file.brokerFlows).toEqual([
      { id: "pp:t4", day: "2026-11-30", broker: "lightyear", out: true, amount: 100_000, currency: "HUF" },
    ]);
  });

  it("passes on the first days chosen in PocketPilot", async () => {
    data = exportOf({ monthStarts: { "2027-01": "2026-12-23" } });
    await runCashflowJob(deps, at(30, 9));
    expect(parseRemoteCashflow(store.files[REMOTE_CASHFLOW_PATH]).monthStarts).toEqual({ "2027-01": "2026-12-23" });
  });

  it("puts only the month's sum of the money put aside in the file, in forints", async () => {
    data = exportOf({
      saved: [
        { day: "2026-11-07", month: "2026-11", currency: "HUF", amountMinor: "100000" },
        { day: "2026-11-09", month: "2026-11", currency: "EUR", amountMinor: "-100" },
      ],
      closing: { month: "2026-11", day: "2026-11-29", balances: [{ currency: "HUF", amountMinor: "48000000" }, { currency: "EUR", amountMinor: "1000" }] },
    });
    await runCashflowJob(deps, at(30, 9));
    const text = store.files[REMOTE_CASHFLOW_PATH];
    expect(parseRemoteCashflow(text).months.map((m) => [m.month, m.saved, m.free])).toEqual([["2026-11", 500, 485_000], ["2026-12", 0, undefined]]);
    expect(JSON.parse(text)).not.toHaveProperty("saved");
    expect(JSON.parse(text)).not.toHaveProperty("closing");
  });

  it("uploads only a change, and announces a closed month once", async () => {
    expect((await runCashflowJob(deps, at(30, 9))).message).toContain("2026. november");
    store.writes.length = 0;
    data = exportOf({ generatedAt: "2026-11-30T12:15:00.000Z" });
    expect(await runCashflowJob(deps, at(30, 13))).toEqual({});
    expect(store.writes).toEqual([]);
    data = exportOf({ broker: [] });
    expect(await runCashflowJob(deps, at(30, 17))).toEqual({});
    expect(store.writes).toEqual([REMOTE_CASHFLOW_PATH]);
  });

  it("says nothing of a month the bank data has not passed yet", async () => {
    data = exportOf({ covered: false, through: "2026-11-29" });
    expect(await runCashflowJob(deps, at(30, 9))).toEqual({});
    expect(store.writes).toEqual([REMOTE_CASHFLOW_PATH]);
    data = exportOf();
    expect((await runCashflowJob(deps, at(30, 13))).message).toBeDefined();
  });

  it("fails on stale bank data, after uploading what there is", async () => {
    data = exportOf({ through: "2026-11-27" });
    expect((await runCashflowJob(deps, at(30, 9))).error).toContain("elavult");
    expect(store.writes).toEqual([REMOTE_CASHFLOW_PATH]);
  });

  it("a failed upload leaves the message for the next run", async () => {
    const write = store.write;
    store.write = async () => {
      throw new Error("HTTP 403");
    };
    await expect(runCashflowJob(deps, at(30, 9))).rejects.toThrow("403");
    store.write = write;
    expect((await runCashflowJob(deps, at(30, 13))).message).toBeDefined();
  });

  it("needs a rate on or before the day", () => {
    expect(() => toRemoteFile(exportOf(), { EUR: [["2026-11-09", 500]] })).toThrow("árfolyam");
  });
});
