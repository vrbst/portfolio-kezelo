import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_CASHFLOW_PATH, parseRemoteCashflow } from "../../../src/lib/cashflowRemote";
import { memoryStore } from "../news/testFakes";
import { paydayOf, runCashflowJob, type CashflowJobDeps } from "./job";
import { toRemoteFile, type PocketPilotExport } from "./pocketpilot";

// Invented data. 2026-11-30 (Monday) is November's payday; October's was 10-30.
const at = (day: number, hour: number, month = 11) => new Date(2026, month - 1, day, hour, 10);

function exportOf(over: Partial<PocketPilotExport> = {}): PocketPilotExport {
  return {
    version: 1,
    generatedAt: "2026-11-30T08:10:00.000Z",
    today: "2026-11-30",
    lastMonth: "2026-11",
    covered: true,
    salaryArrived: true,
    months: [{ month: "2026-11", start: "2026-10-30", end: "2026-11-29" }],
    items: [
      { id: "t1", day: "2026-11-07", month: "2026-11", kind: "expense", category: "Étel", amountMinor: "125000", currency: "HUF", account: "Bank" },
      { id: "t2", day: "2026-11-08", month: "2026-11", kind: "expense", category: "Út", amountMinor: "1000", currency: "EUR", account: "EUR" },
    ],
    ...over,
  };
}

describe("the PocketPilot cash flow job", () => {
  let dir: string;
  let data: PocketPilotExport;
  let store: ReturnType<typeof memoryStore>;
  let deps: CashflowJobDeps;
  const run = vi.fn(async () => data);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-cf-"));
    data = exportOf();
    store = memoryStore();
    run.mockClear();
    deps = {
      run,
      // Saturday has no rate: Friday's counts.
      rates: async () => ({ EUR: [["2026-11-06", 400], ["2026-11-09", 500]] }),
      store,
      stateFile: join(dir, "state.json"),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** As if October had been handed over already. */
  const octoberDone = async () => {
    const real = data;
    data = exportOf({ lastMonth: "2026-10", months: [], items: [] });
    await runCashflowJob(deps, at(10, 9), false);
    data = real;
    store.writes.length = 0;
    run.mockClear();
  };

  it("knows the paydays", () => {
    expect(paydayOf("2026-10")).toBe("2026-10-30");
    expect(paydayOf("2026-11")).toBe("2026-11-30");
  });

  it("does nothing on an ordinary day once the last month is in", async () => {
    await octoberDone();
    expect(await runCashflowJob(deps, at(20, 9), false)).toEqual({});
    expect(run).not.toHaveBeenCalled();
  });

  it("uploads on payday once the salary is there, in forints, and only once", async () => {
    await octoberDone();
    const first = await runCashflowJob(deps, at(30, 9), false);
    expect(first.message).toContain("2026. november");
    expect(first.message).not.toContain("fizetést");
    const file = parseRemoteCashflow(store.files[REMOTE_CASHFLOW_PATH]);
    expect(file.items.map((i) => [i.id, i.huf])).toEqual([
      ["pp:t1", 1250],
      ["pp:t2", 4000],
    ]);
    run.mockClear();
    expect(await runCashflowJob(deps, at(30, 13), false)).toEqual({});
    expect(run).not.toHaveBeenCalled();
  });

  it("waits for the salary in the morning and takes the month at 13:10 anyway", async () => {
    await octoberDone();
    data = exportOf({ salaryArrived: false });
    expect(await runCashflowJob(deps, at(30, 9), false)).toEqual({});
    expect(store.writes).toEqual([]);
    expect((await runCashflowJob(deps, at(30, 13), false)).message).toContain("fizetést még nem látom");
    expect(store.writes).toEqual([REMOTE_CASHFLOW_PATH]);
  });

  it("fails after the morning when the bank data does not reach the month's end, and retries", async () => {
    await octoberDone();
    data = exportOf({ covered: false });
    expect(await runCashflowJob(deps, at(30, 9), false)).toEqual({});
    expect((await runCashflowJob(deps, at(30, 13), false)).error).toContain("banki adata");
    data = exportOf();
    expect((await runCashflowJob(deps, at(1, 9, 12), false)).message).toBeDefined();
  });

  it("corrects silently a week later, once, and uploads only a change", async () => {
    await octoberDone();
    await runCashflowJob(deps, at(30, 9), false);
    store.writes.length = 0;
    run.mockClear();
    expect(await runCashflowJob(deps, at(6, 9, 12), false)).toEqual({});
    expect(run).not.toHaveBeenCalled();
    data = exportOf({ generatedAt: "2026-12-07T08:10:00.000Z" });
    expect(await runCashflowJob(deps, at(7, 9, 12), false)).toEqual({});
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.writes).toEqual([]);
    run.mockClear();
    await runCashflowJob(deps, at(7, 13, 12), false);
    expect(run).not.toHaveBeenCalled();
  });

  it("a manual run takes the month any day; a failed upload leaves it for the next run", async () => {
    data = exportOf({ lastMonth: "2026-10" });
    const write = store.write;
    store.write = async () => {
      throw new Error("HTTP 403");
    };
    await expect(runCashflowJob(deps, at(20, 15), true)).rejects.toThrow("403");
    store.write = write;
    expect((await runCashflowJob(deps, at(20, 15), false)).message).toBeDefined();
  });

  it("needs a rate on or before the day", () => {
    expect(() => toRemoteFile(exportOf(), { EUR: [["2026-11-09", 500]] })).toThrow("árfolyam");
  });
});
