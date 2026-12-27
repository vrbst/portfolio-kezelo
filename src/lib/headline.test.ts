import { describe, expect, it } from "vitest";
import { isPending, parseSaved, settle, type Headline, type HeadlineState, type PendingInput } from "./headline";

const h = (total: number): Headline => ({ total, pl: 0, dayChange: null });
const EMPTY: HeadlineState = { shown: null, pending: true, stepped: false, issues: [] };
const T = new Date(2026, 9, 14, 10, 0).getTime();

interface Frame {
  total: number;
  pending: boolean;
  timedOut?: boolean;
  issues?: string[];
  now?: number;
}

function run(start: HeadlineState, frames: Frame[]) {
  let st = start;
  const shown: (number | undefined)[] = [];
  for (const f of frames) {
    st = settle(st, {
      current: h(f.total),
      pending: f.pending,
      timedOut: f.timedOut ?? false,
      issues: f.issues ?? [],
      now: f.now ?? T,
    });
    shown.push(st.shown?.total);
  }
  return { shown, st };
}

describe("settle", () => {
  it("keeps the saved value through the whole start-up, then moves once", () => {
    const saved = parseSaved(JSON.stringify({ at: T - 60_000, shown: h(100) }), T);
    const { shown, st } = run(saved, [
      { total: 90, pending: true }, // committed snapshot
      { total: 98, pending: true }, // new FX on old prices
      { total: 101, pending: true }, // some of the securities
      { total: 140, pending: true }, // the cloud copy's new rows
      { total: 141, pending: false },
    ]);
    expect(shown).toEqual([100, 100, 100, 100, 141]);
    expect(st).toMatchObject({ pending: false, at: T });
  });

  it("without a saved value holds the first one, marked as pending", () => {
    const { shown, st } = run(EMPTY, [
      { total: 90, pending: true },
      { total: 98, pending: true },
    ]);
    expect(shown).toEqual([90, 90]);
    expect(st.pending).toBe(true);
    expect(st.at).toBeUndefined();
  });

  it("a stalled source: one step at the time limit, then it holds again, still pending", () => {
    const { shown, st } = run(EMPTY, [
      { total: 100, pending: false },
      { total: 101, pending: true },
      { total: 102, pending: true, timedOut: true },
      { total: 103, pending: true, timedOut: true },
      { total: 104, pending: true, timedOut: true },
    ]);
    expect(shown).toEqual([100, 100, 102, 102, 102]);
    expect(st.pending).toBe(true);
  });

  it("a change outside a round shows at once but does not make the prices fresher", () => {
    const { shown, st } = run(EMPTY, [
      { total: 100, pending: false },
      { total: 120, pending: false, now: T + 60_000 },
    ]);
    expect(shown).toEqual([100, 120]);
    expect(st.at).toBe(T);
  });

  it("a round that ended with a gap says so and keeps the time of the last complete one", () => {
    const { st } = run(EMPTY, [
      { total: 100, pending: false },
      { total: 100, pending: true },
      { total: 99, pending: false, issues: ["x"], now: T + 60_000 },
    ]);
    expect(st).toMatchObject({ pending: false, issues: ["x"], at: T });
  });
});

describe("isPending", () => {
  const done: PendingInput = {
    pricesLoading: false,
    pricesSettled: true,
    historySettled: true,
    bondRatesSettled: true,
    readiness: "ready",
    hasSync: true,
    feedSettled: true,
  };
  it("is over only when every source has answered", () => {
    expect(isPending(done)).toBe(false);
    for (const p of [
      { pricesLoading: true },
      { pricesSettled: false },
      { historySettled: false },
      { bondRatesSettled: false },
      { readiness: "syncing" as const },
      { feedSettled: false },
    ])
      expect(isPending({ ...done, ...p }), JSON.stringify(p)).toBe(true);
  });
  it("does not wait for the feed without a sync, or when the cloud is out of reach", () => {
    expect(isPending({ ...done, hasSync: false, feedSettled: false })).toBe(false);
    expect(isPending({ ...done, readiness: "offline", feedSettled: false })).toBe(false);
  });
});

describe("parseSaved", () => {
  const day = { abs: 5, note: "ma" };
  it("yesterday's day move is not called today's", () => {
    const raw = (at: number) => JSON.stringify({ at, shown: { ...h(1), dayChange: day } });
    expect(parseSaved(raw(T - 60_000), T).shown?.dayChange?.note).toBe("ma");
    expect(parseSaved(raw(T - 24 * 3600_000), T).shown?.dayChange?.note).toBe("legutóbb");
  });
  it("damaged data counts as nothing saved", () => {
    for (const raw of [null, "{", "null", "{}", '{"at":1,"shown":{"total":"x"}}']) expect(parseSaved(raw, T).shown).toBeNull();
  });
});
