import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_LIGHTYEAR_PATH, parseRemoteLightyear } from "../../../src/lib/lightyearRemote";
import { memoryStore } from "../news/testFakes";
import { assembleFetch, toolCalls, type FetchWindow } from "./collect";
import { runLightyearJob, type LightyearJobDeps } from "./job";
import { ACC_MAIN, ACC_TBSZ, balances, buy, conversion, goodCalls, streamOf } from "./testFakes";
import type { LyActivity } from "../../../src/lib/lightyearRemote";

// Invented data. Local times: the job names its days in Europe/Budapest.
const at = (month: number, day: number, hour = 9) => new Date(2026, month - 1, day, hour, 0);

describe("the Lightyear sync job", () => {
  let dir: string;
  let store: ReturnType<typeof memoryStore>;
  let deps: LightyearJobDeps;
  let windows: FetchWindow[];
  let histories: (FetchWindow["history"])[];
  /** What the connector holds, by account. */
  let held: Record<string, LyActivity[]>;
  let bal: Record<string, ReturnType<typeof balances>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-ly-"));
    store = memoryStore();
    windows = [];
    histories = [];
    held = { [ACC_TBSZ]: [buy("2026-12-03T12:15:34Z"), conversion("2026-12-03T12:15:32Z"), buy("2026-03-02T08:24:07Z")] };
    bal = { [ACC_TBSZ]: balances({ quantity: 10, cash: 6.4 }) };
    deps = {
      // The connector answers the window it is asked for, like the real one.
      fetch: async (w) => {
        windows.push({ from: w.from, to: w.to });
        histories.push(w.history);
        const pages = Object.fromEntries(
          Object.entries(held).map(([id, list]) => [id, [list.filter((a) => a.time.slice(0, 10) >= w.from)]]),
        );
        return assembleFetch(toolCalls(streamOf(goodCalls(w, pages, bal))), w);
      },
      store,
      stateFile: join(dir, "state.json"),
      since: "2026-01-01",
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const file = () => parseRemoteLightyear(store.files[REMOTE_LIGHTYEAR_PATH]);
  const tbsz = () => file().accounts.find((a) => a.id === ACC_TBSZ)!;

  it("the first run asks everything since the start day and uploads the accounts", async () => {
    expect(await runLightyearJob(deps, at(12, 7))).toEqual({ wrote: true });
    expect(windows).toEqual([{ from: "2026-01-01", to: "2026-12-08" }]);
    expect(store.writes).toEqual([REMOTE_LIGHTYEAR_PATH]);
    expect(file().accounts.map((a) => a.name)).toEqual(["Főszámla", "TBSZ"]);
    expect(tbsz().activities).toHaveLength(3);
    expect(tbsz().cash).toEqual([{ currency: "HUF", amount: 6.4 }]);
  });

  it("an unchanged connector uploads nothing, however often it runs — and quotes alone are no change", async () => {
    deps.since = "2026-12-01"; // the daily values are complete after one run
    await runLightyearJob(deps, at(12, 7, 8));
    bal[ACC_TBSZ] = balances({ quantity: 10, cash: 6.4, value: 999_999 });
    expect(await runLightyearJob(deps, at(12, 7, 11))).toEqual({ wrote: false });
    expect(await runLightyearJob(deps, at(12, 7, 14))).toEqual({ wrote: false });
    expect(store.writes).toHaveLength(1);
  });

  it("the next runs ask only the last three weeks, and a new activity is added to the old ones", async () => {
    await runLightyearJob(deps, at(12, 7, 8));
    held[ACC_TBSZ].unshift(buy("2026-12-07T10:00:00Z", { details: { side: "BUY", requestedQuantity: 3 } }));
    bal[ACC_TBSZ] = balances({ quantity: 13, cash: 6.4 });
    const run = await runLightyearJob(deps, at(12, 7, 11));
    expect(run.wrote).toBe(true);
    expect(run.fresh?.map((a) => a.time)).toEqual(["2026-12-07T10:00:00Z"]); // only the new one
    expect(windows.at(-1)).toEqual({ from: "2026-11-16", to: "2026-12-08" });
    expect(tbsz().activities).toHaveLength(4);
    // the March order is outside the window, and still there
    expect(tbsz().activities.at(-1)!.time).toBe("2026-03-02T08:24:07Z");
    expect(tbsz().holdings[0].quantity).toBe(13);
  });

  it("a pending activity that completed later replaces its stored version", async () => {
    held[ACC_TBSZ] = [buy("2026-12-05T10:00:00Z", { state: "PENDING", amount: undefined })];
    await runLightyearJob(deps, at(12, 7, 8));
    expect(tbsz().activities[0].state).toBe("PENDING");
    held[ACC_TBSZ] = [buy("2026-12-05T10:00:00Z")];
    await runLightyearJob(deps, at(12, 7, 11));
    expect(tbsz().activities).toHaveLength(1);
    expect(tbsz().activities[0]).toMatchObject({ state: "COMPLETE", amount: { amount: -108 } });
  });

  it("a full run comes again after a week", async () => {
    await runLightyearJob(deps, at(12, 1, 8));
    await runLightyearJob(deps, at(12, 5, 8));
    expect(windows.map((w) => w.from)).toEqual(["2026-01-01", "2026-11-14"]);
    await runLightyearJob(deps, at(12, 9, 8));
    expect(windows.at(-1)!.from).toBe("2026-01-01");
  });

  /** A connector that lists only these accounts. */
  const listing = (ids: string[]): LightyearJobDeps["fetch"] => async (w) => {
    windows.push(w);
    const calls = goodCalls(w, { [ACC_TBSZ]: [[buy("2026-12-03T12:15:34Z")]] }).filter((c) => c.name === "listAccounts" || ids.includes(c.input.accountId as string));
    calls[0] = { ...calls[0], result: { items: (calls[0].result as { items: { id: string }[] }).items.filter((a) => ids.includes(a.id)) } };
    return assembleFetch(toolCalls(streamOf(calls)), w);
  };

  it("a new account in the answer makes the run ask everything again", async () => {
    deps.fetch = listing([ACC_TBSZ]);
    await runLightyearJob(deps, at(12, 1, 8));
    windows.length = 0;
    deps.fetch = listing([ACC_TBSZ, ACC_MAIN]);
    // an incremental run, in which the second account shows up
    await runLightyearJob(deps, at(12, 2, 8));
    expect(windows.map((w) => w.from)).toEqual(["2026-11-11", "2026-01-01"]);
    expect(file().accounts).toHaveLength(2);
  });

  it("keeps an account the connector no longer lists", async () => {
    await runLightyearJob(deps, at(12, 7, 8));
    deps.fetch = listing([ACC_MAIN]);
    await runLightyearJob(deps, at(12, 7, 11));
    expect(file().accounts).toHaveLength(2);
    expect(tbsz().activities).toHaveLength(3);
  });

  it("does not overwrite a damaged or newer file: the run fails", async () => {
    store.files[REMOTE_LIGHTYEAR_PATH] = JSON.stringify({ version: 2 });
    const run = await runLightyearJob(deps, at(12, 7));
    expect(run.error).toContain("hibás vagy újabb");
    expect(store.writes).toEqual([]);
    expect(windows).toEqual([]);
  });

  it("a failed download fails the run and writes nothing; the next run tries again", async () => {
    const real = deps.fetch;
    deps.fetch = async () => {
      throw new Error("a hub nem érhető el");
    };
    await expect(runLightyearJob(deps, at(12, 7, 8))).rejects.toThrow("a hub nem érhető el");
    expect(store.writes).toEqual([]);
    deps.fetch = real;
    expect((await runLightyearJob(deps, at(12, 7, 11))).wrote).toBe(true);
    // the failed run left no state: this one was still a full one
    expect(windows[0].from).toBe("2026-01-01");
  });

  it("a state file it cannot read counts as no state (a full run)", async () => {
    await runLightyearJob(deps, at(12, 7, 8));
    writeFileSync(deps.stateFile, "nem json");
    await runLightyearJob(deps, at(12, 7, 11));
    expect(windows.at(-1)!.from).toBe("2026-01-01");
  });
  it("fills the daily values in chunks, two months a run", async () => {
    await runLightyearJob(deps, at(12, 7, 8));
    expect(histories[0]).toEqual([
      { from: "2026-01-01", to: "2026-01-30" },
      { from: "2026-01-31", to: "2026-03-01" },
    ]);
    expect(file().history![ACC_TBSZ].at(0)).toEqual(["2026-01-01", 100]);
    expect(file().history![ACC_TBSZ]).toHaveLength(60);
    await runLightyearJob(deps, at(12, 7, 11));
    expect(histories[1]![0].from).toBe("2026-03-02");
    expect(file().history![ACC_TBSZ]).toHaveLength(120);
  });

  it("asks for the daily values only up to yesterday, then a day a day", async () => {
    deps.since = "2026-12-01";
    await runLightyearJob(deps, at(12, 7, 8));
    expect(histories[0]).toEqual([{ from: "2026-12-01", to: "2026-12-06" }]);
    await runLightyearJob(deps, at(12, 7, 11));
    expect(histories[1]).toBeUndefined();
    await runLightyearJob(deps, at(12, 8, 11));
    expect(histories[2]).toEqual([{ from: "2026-12-07", to: "2026-12-07" }]);
  });

  describe("the check against the app", () => {
    // A switched-on account whose feed rows give another cash than the connector reports.
    const app = async () => ({
      accounts: [
        { id: "A1", name: "Teszt TBSZ", provider: "lightyear", lightyearId: ACC_TBSZ, lightyearFrom: "2026-01-01T00:00:00.000Z" },
        { id: "A0", name: "Teszt fő", provider: "lightyear", lightyearId: ACC_MAIN, lightyearFrom: "2026-01-01T00:00:00.000Z" },
      ] as never[],
      transactions: [] as never[],
      instruments: [] as never[],
    });
    it("runs by hand minutes apart are one check: no message until the difference has stood an hour", async () => {
      deps.app = app;
      const run = (minute: number) => runLightyearJob(deps, new Date(2026, 11, 7, 8, minute));
      for (const minute of [0, 1, 30]) expect((await run(minute)).message, String(minute)).toBeUndefined();
      expect((await run(61)).message).toContain("Lightyear-egyeztetés");
    });

    it("no message at the first mismatch, one at the second, none again that day", async () => {
      deps.app = app;
      const first = await runLightyearJob(deps, at(12, 7, 8));
      const second = await runLightyearJob(deps, at(12, 7, 11));
      const third = await runLightyearJob(deps, at(12, 7, 14));
      const next = await runLightyearJob(deps, at(12, 8, 11));
      expect(first.message).toBeUndefined();
      expect(second.message).toContain("Lightyear-egyeztetés");
      expect(third.message).toBeUndefined();
      expect(next.message).toContain("Lightyear-egyeztetés");
    });
    it("a failing check does not fail the run", async () => {
      deps.app = async () => {
        throw new Error("snapshot unavailable");
      };
      const run = await runLightyearJob(deps, at(12, 7, 8));
      expect(run.error).toBeUndefined();
      expect(run.wrote).toBe(true);
    });
  });

  describe("a new connector account and the January reminder", () => {
    const empty = async () => ({ accounts: [] as never[], transactions: [] as never[], instruments: [] as never[] });
    const bothMapped = async () => ({
      accounts: [
        { id: "A1", name: "t", provider: "lightyear", lightyearId: ACC_TBSZ, lightyearFrom: "2026-01-01T00:00:00.000Z" },
        { id: "A0", name: "f", provider: "lightyear", lightyearId: ACC_MAIN, lightyearFrom: "2026-01-01T00:00:00.000Z" },
      ] as never[],
      transactions: [] as never[],
      instruments: [] as never[],
    });
    it("tells once about an account the app has no account for, not again", async () => {
      deps.app = empty;
      const first = await runLightyearJob(deps, at(12, 7, 8));
      expect(first.message).toContain("Új Lightyear-számla");
      expect(first.message).toContain("TBSZ");
      const second = await runLightyearJob(deps, at(12, 7, 11));
      expect(second.message ?? "").not.toContain("Új Lightyear-számla");
    });
    it("tells nothing when every account has its counterpart", async () => {
      deps.app = bothMapped;
      const run = await runLightyearJob(deps, at(12, 7, 8));
      expect(run.message ?? "").not.toContain("Új Lightyear-számla");
    });
    it("reminds once in January about the new TBSZ vintage, not when that year's account is visible", async () => {
      deps.app = bothMapped;
      const jan = await runLightyearJob(deps, at(1, 5, 8));
      expect(jan.message).toContain("Új TBSZ-gyűjtőév (2026)");
      const again = await runLightyearJob(deps, at(1, 6, 8));
      expect(again.message ?? "").not.toContain("TBSZ-gyűjtőév");
      const june = await runLightyearJob(deps, at(6, 5, 8));
      expect(june.message ?? "").not.toContain("TBSZ-gyűjtőév");
    });
  });
});
