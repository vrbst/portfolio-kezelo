// The forecast as a line through days. The engine works in whole months: point
// i is the portfolio once ALL of month i is behind it (its saving, coupons and
// payments included), but it is stamped with the month's first day. Drawn there,
// the band has a month's spread within days and a payment weighs on the line a
// month early. Here every point stands at its month's end, the band opens with
// the days actually ahead, and a payment is a step on its own day. Pure.

import { inflationFactor, type ForecastPayout, type ForecastPoint } from "../lib/forecast";
import { DAY } from "./camera";
import type { FuturePoint } from "./scene";

/** The band is a curve near today: a point a day this far, months are enough after. */
const DAILY = 70;
const MONTH_DAYS = 365.25 / 12;

/** The last moment of the month `ts` is in. */
export function monthEnd(ts: number): number {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() - 1;
}

interface Node {
  ts: number;
  /** Months of inflation the engine took out of this point. */
  months: number;
  /** The median with every payment still in the portfolio. */
  mid: number;
  /** Half-widths of the band, downwards and upwards. */
  down: number;
  up: number;
}

export function futureLine(points: ForecastPoint[], payouts: ForecastPayout[], now: number, total: number, inflation = 0): FuturePoint[] {
  const paid = payouts.map((p) => ({ ...p, ts: Math.max(p.ts, now + 1) }));
  const kept = (i: number) =>
    payouts.reduce((sum, p) => sum + (i >= p.month ? p.huf : (p.kept[i] ?? 0)), 0);
  const nodes: Node[] = [{ ts: now, months: 0, mid: total, down: 0, up: 0 }];
  points.forEach((p, i) => {
    const ts = monthEnd(p.ts);
    if (ts <= now) return;
    // Point i carries i months of chance (none in the running month: it borrows
    // the next one's); the days ahead are what it should carry.
    const from = i === 0 ? (points[1] ?? p) : p;
    const k = Math.sqrt((ts - now) / DAY / (Math.max(1, i) * MONTH_DAYS));
    nodes.push({ ts, months: i, mid: p.real + kept(i), down: (from.real - from.pess) * k, up: (from.opt - from.real) * k });
  });
  if (nodes.length < 2) return [];

  const end = nodes[nodes.length - 1].ts;
  const times = new Set(nodes.map((n) => n.ts));
  for (let d = 1; d <= DAILY && now + d * DAY < end; d++) times.add(now + d * DAY);
  for (const p of paid)
    if (p.ts < end) {
      if (p.ts - 1 > now) times.add(p.ts - 1);
      times.add(p.ts);
    }

  let at = 0;
  return [...times]
    .sort((a, b) => a - b)
    .map((ts) => {
      while (at < nodes.length - 2 && nodes[at + 1].ts <= ts) at++;
      const [a, b] = [nodes[at], nodes[at + 1]];
      const k = (ts - a.ts) / (b.ts - a.ts);
      // Chance adds up by its square: the band opens fast, then ever slower.
      const spread = (x: number, y: number) => Math.sqrt(Math.max(0, x * x + (y * y - x * x) * k));
      const real = a.mid + (b.mid - a.mid) * k - paid.reduce((s, p) => (p.ts <= ts ? s + p.huf : s), 0);
      return {
        ts,
        real,
        pess: real - spread(a.down, b.down),
        opt: real + spread(a.up, b.up),
        ...(inflation > 0 ? { nominal: real * inflationFactor(inflation, a.months + (b.months - a.months) * k) } : {}),
      };
    });
}
