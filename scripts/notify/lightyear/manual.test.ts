import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest, lightyearNow, type Deps, type HubRequest } from "../tg-app";
import { retryLocked } from "../state";
import { memoryStore } from "../news/testFakes";
import { LightyearFetchError, assembleFetch, toolCalls } from "./collect";
import { requestAlive, requestReply, saveOutcome, syncNow, syncReply, takeRequest, type ManualFiles } from "./manual";
import { ACC_TBSZ, INST_ETF, buy, conversion, goodCalls, streamOf } from "./testFakes";
import type { LyActivity } from "../../../src/lib/lightyearRemote";

// Invented data.

let dir: string;
let files: ManualFiles;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pf-lym-"));
  files = { outcome: join(dir, "outcome.json"), request: join(dir, "request.json") };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("syncNow", () => {
  const iso = (ms: number) => new Date(ms).toISOString();

  it("waits for the run it started, not for an older outcome", async () => {
    let t = 1_000_000;
    saveOutcome(files, { startedAt: iso(t - 5000), ok: true, wrote: false });
    let sleeps = 0;
    const r = await syncNow({
      files,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        if (++sleeps === 3) saveOutcome(files, { startedAt: iso(t - 1000), ok: true, wrote: true });
      },
      runJob: async () => "started",
    });
    expect(r).toEqual({ wrote: true });
    expect(sleeps).toBe(3);
  });

  it("a run already under way is waited out and a new one started: it may have asked before the purchase", async () => {
    let t = 1_000_000;
    let calls = 0;
    const r = await syncNow({
      files,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        // The old run ends: its outcome must not be taken for ours.
        if (calls === 1) saveOutcome(files, { startedAt: iso(990_000), ok: true, wrote: false });
        else saveOutcome(files, { startedAt: iso(t), ok: true, wrote: true });
      },
      runJob: async () => (++calls === 1 ? "running" : "started"),
    });
    expect(calls).toBe(2);
    expect(r).toEqual({ wrote: true });
  });

  it("passes on the run's error, and gives up after a while", async () => {
    let t = 1_000_000;
    const base = { files, now: () => t, runJob: async () => "started" as const };
    await expect(
      syncNow({ ...base, sleep: async (ms) => ((t += ms), saveOutcome(files, { startedAt: iso(t), ok: false, error: "Lightyear: hiányos" })) }),
    ).rejects.toThrow("hiányos");
    t += 1000; // that outcome is an older run now
    await expect(syncNow({ ...base, sleep: async () => void (t += 60_000) })).rejects.toThrow("még fut");
  });
});

describe("the Telegram answer", () => {
  it("a request is used once and dies of age", () => {
    const now = new Date(2026, 11, 7, 15, 0);
    requestReply(files, now);
    expect(takeRequest(files, new Date(now.getTime() + 30_000), {})).toBeDefined();
    expect(takeRequest(files, now, {})).toBeUndefined();
    requestReply(files, now);
    expect(takeRequest(files, new Date(now.getTime() + 60 * 60_000), {})).toBeUndefined();
  });

  it("lists the purchase, counts the rest", () => {
    const order = buy("2026-12-07T10:00:00Z", { details: { side: "BUY", filledQuantity: 8.5 } });
    const text = syncReply({ wrote: true, fresh: [order, conversion("2026-12-07T09:59:59Z")], instruments: { [INST_ETF]: { symbol: "TETF" } } });
    expect(text).toContain("• Vétel: TETF 8,5 db, 108 EUR");
    expect(text).toContain("még 1 tétel");
    expect(syncReply({ wrote: false })).toContain("nincs új tétel");
    expect(syncReply({ error: "baj" })).toContain("nem sikerült: baj");
  });
});

describe("/lightyear and the job", () => {
  let held: LyActivity[];
  let broken: boolean;
  let started: string[];
  let dropped: number;
  let deps: Deps;
  beforeEach(() => {
    // Not the real clock: in January the yearly TBSZ reminder would join the messages.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 10, 12) });
    held = [buy("2026-12-03T12:15:34Z")];
    broken = false;
    started = [];
    dropped = 0;
    const store = memoryStore();
    deps = {
      load: async () => {
        throw new Error("not needed");
      },
      stateFile: join(dir, "state.json"),
      env: { bigMovePct: 2, positionMovePct: 5, wealthStepHuf: 1_000_000, drawdownStepPct: 5 },
      lightyear: () => ({
        fetch: async (w) => {
          if (broken) throw new LightyearFetchError("hiányos letöltés");
          return assembleFetch(toolCalls(streamOf(goodCalls(w, { [ACC_TBSZ]: [held] }))), w);
        },
        store,
        stateFile: join(dir, "ly.json"),
        since: "2026-01-01",
      }),
      lightyearManual: { ...files, dropCache: () => dropped++ },
      runJob: async (job) => (started.push(job), "started"),
    };
  });
  afterEach(() => void vi.useRealTimers());
  const ask = () => handleRequest({ type: "command", command: "lightyear", args: "" } as unknown as HubRequest, deps);
  const job = () => handleRequest({ type: "job", job: "lightyear-sync" } as unknown as HubRequest, deps);

  it("the command starts the job, the job answers once; a scheduled run stays silent", async () => {
    expect((await job()).messages).toEqual([]);
    expect(await ask()).toMatchObject({ status: "started" });
    expect(started).toEqual(["lightyear-sync"]);
    held = [buy("2026-12-05T10:00:00Z", { details: { side: "BUY", filledQuantity: 2 } }), ...held];
    const r = await job();
    expect(r.messages).toHaveLength(1);
    expect(r.messages![0].html).toContain("Vétel: TETF 2 db");
    expect(dropped).toBe(2); // the bot's half-hour copy is stale after each changed file
    expect((await job()).messages).toEqual([]);
  });

  it("asked during a run: that run does not answer, a new one is started and does", async () => {
    requestReply(files, new Date(Date.now() + 1000)); // later than the run's start
    expect((await job()).messages).toEqual([]);
    expect(requestAlive(files, new Date())).toBe(true);
    let calls = 0;
    deps.lightyearManual!.sleep = async () => {};
    deps.runJob = async () => (++calls < 3 ? "running" : "started");
    expect(await ask()).toMatchObject({ status: "started" });
    expect(calls).toBe(3);
    expect((await job()).messages![0].html).toContain("nincs új tétel");
  });

  it("what the run under way brought is told by the next one, which no longer finds it new", async () => {
    await job();
    requestReply(files, new Date(Date.now() + 1000));
    held = [buy("2026-12-05T10:00:00Z", { details: { side: "BUY", filledQuantity: 2 } }), ...held];
    expect((await job()).messages).toEqual([]);
    // Asked again meanwhile: nothing is lost.
    requestReply(files, new Date());
    const r = await job();
    expect(r.messages).toHaveLength(1);
    expect(r.messages![0].html).toContain("Vétel: TETF 2 db");
  });

  it("no promise of a result that has come already", async () => {
    deps.runJob = async () => "running";
    // The run under way began after the request: it answers while the command waits.
    deps.lightyearManual!.sleep = async () => void (await job());
    expect((await ask()).messages).toEqual([]);
  });

  it("a locked file is tried again", () => {
    let tries = 0;
    retryLocked(() => {
      if (++tries < 3) throw Object.assign(new Error("locked"), { code: "EPERM" });
    });
    expect(tries).toBe(3);
    expect(() => retryLocked(() => { throw Object.assign(new Error("other"), { code: "ENOSPC" }); })).toThrow("other");
  });

  it("the tick starts the run a /lightyear is still waiting for, and none without a request", async () => {
    const tick = () => handleRequest({ type: "job", job: "tick" } as unknown as HubRequest, deps);
    await tick();
    expect(started).toEqual([]);
    requestReply(files, new Date());
    await tick();
    expect(started).toEqual(["lightyear-sync"]);
  });

  it("a file that can't be written does not fail the run or lose its answer", async () => {
    await ask();
    deps.lightyearManual = { ...files, outcome: dir, dropCache: () => { throw new Error("EPERM"); } };
    const r = await job();
    expect(r.ok).not.toBe(false);
    expect(r.messages).toHaveLength(1);
  });

  it("a failed run is a failed run, and the one who asked hears of it", async () => {
    await ask();
    broken = true;
    const r = await job();
    expect(r.ok).toBe(false);
    expect(r.messages![0].html).toContain("hiányos letöltés");
  });

  it("a scheduler that does not start it leaves no request behind", async () => {
    deps.runJob = async () => {
      throw new Error("Az ütemező áll");
    };
    expect(await ask()).toMatchObject({ ok: false });
    expect(requestAlive(files, new Date())).toBe(false);
  });

  it("the button's run ends with the job", async () => {
    deps.runJob = async () => (await job(), "started");
    expect(await lightyearNow(deps)).toEqual({ wrote: true });
    broken = true;
    await expect(lightyearNow(deps)).rejects.toThrow("hiányos letöltés");
  });
});
