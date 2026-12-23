// The app's value curve of an account against Lightyear's own end-of-day values:
// where the two differ by more than a percent, the app is probably missing a
// row or a price. Only days both have are compared; nothing is filled in.

import { addDaysIso, localDayMs } from "./day";
import type { ValuePoint } from "./series";

export interface HistoryDiff {
  /** ISO day. */
  date: string;
  app: number;
  lightyear: number;
  /** (app − lightyear) / lightyear; Infinity when only the app holds something. */
  pct: number;
}

export interface HistoryComparison {
  /** Days that both curves have. */
  compared: number;
  /** The days over the tolerance, the biggest difference first. */
  off: HistoryDiff[];
  /** How many of the latest days in a row are over the tolerance, or hold something only in the app (0: the last one is fine). */
  streak: number;
  /** The latest day the streak was looked at. */
  last?: string;
}

/**
 * A difference is worth a word only if it has stood this many days: closing
 * prices and rates taken at another time part the curves for a day or a few,
 * a missing row does it for good.
 */
export const LASTING_DAYS = 5;
/** The app may keep a few forints of rounding on an emptied account. */
const EMPTY_HUF = 1000;
/** Without a comparable day this recent the streak is history, not news. */
const RECENT_DAYS = 7;

/** The days a difference has been standing, if it is worth a warning today; else 0. */
export function lastingDifference(c: HistoryComparison, today: string): number {
  return c.streak >= LASTING_DAYS && !!c.last && c.last >= addDaysIso(today, -RECENT_DAYS) ? c.streak : 0;
}

/**
 * (app − lightyear) / lightyear; Infinity when only the app holds something (a
 * sale is missing there), undefined when neither does: nothing to compare.
 */
function difference(app: number, ly: number): number | undefined {
  if (Math.abs(ly) > 1) return (app - ly) / ly;
  return Math.abs(app) > EMPTY_HUF ? Infinity : undefined;
}

export function compareHistory(app: ValuePoint[], lightyear: [string, number][], tolerance = 0.01): HistoryComparison {
  const byDay = new Map(app.map((p) => [p.date, p.value]));
  let compared = 0;
  let streak = 0;
  let last: string | undefined;
  const off: HistoryDiff[] = [];
  for (const [date, ly] of [...lightyear].sort(([x], [y]) => (x < y ? -1 : 1))) {
    const a = byDay.get(date);
    if (a === undefined) continue;
    const pct = difference(a, ly);
    if (pct === undefined) {
      // Empty on both sides: they agree.
      streak = 0;
      continue;
    }
    compared++;
    last = date;
    if (Math.abs(pct) > tolerance) {
      off.push({ date, app: a, lightyear: ly, pct });
      streak++;
    } else streak = 0;
  }
  // (Two infinite ones: the later day first.)
  off.sort((x, y) => (Math.abs(x.pct) === Math.abs(y.pct) ? (x.date < y.date ? 1 : -1) : Math.abs(y.pct) - Math.abs(x.pct)));
  return { compared, off, streak, ...(last ? { last } : {}) };
}

export interface HistoryPoint {
  date: string;
  /** Local-midnight timestamp, for a real time axis. */
  ts: number;
  lightyear: number;
  /** Absent where the app has no point that day. */
  app?: number;
  /** Over the tolerance. */
  off: boolean;
}

/** The days Lightyear has values for, with the app's value beside each (for the chart). */
export function historyChartData(app: ValuePoint[], lightyear: [string, number][], tolerance = 0.01): HistoryPoint[] {
  const byDay = new Map(app.map((p) => [p.date, p.value]));
  return lightyear.map(([date, ly]) => {
    const a = byDay.get(date);
    const off = a !== undefined && Math.abs(difference(a, ly) ?? 0) > tolerance;
    return { date, ts: localDayMs(date), lightyear: ly, ...(a !== undefined ? { app: a } : {}), off };
  });
}
