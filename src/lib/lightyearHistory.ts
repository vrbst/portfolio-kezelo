// The app's value curve of an account against Lightyear's own end-of-day values:
// where the two differ by more than a percent, the app is probably missing a
// row or a price. Only days both have are compared; nothing is filled in.

import type { ValuePoint } from "./series";

export interface HistoryDiff {
  /** ISO day. */
  date: string;
  app: number;
  lightyear: number;
  /** (app − lightyear) / lightyear. */
  pct: number;
}

export interface HistoryComparison {
  /** Days that both curves have. */
  compared: number;
  /** The days over the tolerance, the biggest difference first. */
  off: HistoryDiff[];
}

export function compareHistory(app: ValuePoint[], lightyear: [string, number][], tolerance = 0.01): HistoryComparison {
  const byDay = new Map(app.map((p) => [p.date, p.value]));
  let compared = 0;
  const off: HistoryDiff[] = [];
  for (const [date, ly] of lightyear) {
    const a = byDay.get(date);
    // A day Lightyear held (almost) nothing has no meaningful percentage.
    if (a === undefined || !(Math.abs(ly) > 1)) continue;
    compared++;
    const pct = (a - ly) / ly;
    if (Math.abs(pct) > tolerance) off.push({ date, app: a, lightyear: ly, pct });
  }
  off.sort((x, y) => Math.abs(y.pct) - Math.abs(x.pct));
  return { compared, off };
}
