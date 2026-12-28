// The time axis of the Horizont view: which stretch of time each scale shows,
// the zoom between two of them, ticks and reading a value off a curve. Pure.

import { toLocalDay } from "../lib/day";

export const DAY = 86_400_000;

export type Scale = "ma" | "honap" | "ev" | "palya";
export const SCALES: Scale[] = ["ma", "honap", "ev", "palya"];

/** A window on time: its length and where "now" stands in it (0 = left edge, 1 = right). */
export interface View {
  span: number;
  nowAt: number;
}

/** The window of a scale; never shows more past than there is data for. */
export function viewFor(scale: Scale, now: number, firstTs: number, endTs: number): View {
  const future = scale === "ma" ? 14 * DAY : scale === "honap" ? 62 * DAY : scale === "ev" ? 380 * DAY : Math.max(400 * DAY, (endTs - now) * 1.06); // room for the target's mark
  const wanted = scale === "ma" ? 30 * DAY : scale === "honap" ? 92 * DAY : scale === "ev" ? 365 * DAY : future * 0.6;
  // At least a tenth of the window stays past, so "now" never sticks to the edge.
  const past = Math.max(future / 9, Math.min(wanted, now - firstTs));
  return { span: past + future, nowAt: past / (past + future) };
}

/** Between two windows; the length on a log scale, so the zoom speed looks even. */
export function mixView(a: View, b: View, k: number): View {
  if (k <= 0) return a;
  if (k >= 1) return b;
  return { span: Math.exp(Math.log(a.span) * (1 - k) + Math.log(b.span) * k), nowAt: a.nowAt + (b.nowAt - a.nowAt) * k };
}

export const easeInOut = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
export const easeOut = (k: number) => 1 - Math.pow(1 - k, 3);

/** Index of the last item with ts ≤ `ts` (-1: all later). */
export function lastAt(points: { ts: number }[], ts: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].ts <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** `pick` of the curve at `ts`, straight between the points, held flat outside them. */
export function valueAt<T extends { ts: number }>(points: T[], ts: number, pick: (p: T) => number): number {
  if (!points.length) return NaN;
  const i = lastAt(points, ts);
  if (i < 0) return pick(points[0]);
  if (i >= points.length - 1) return pick(points[points.length - 1]);
  const a = points[i];
  const b = points[i + 1];
  const k = (ts - a.ts) / (b.ts - a.ts || 1);
  return pick(a) + (pick(b) - pick(a)) * k;
}

export interface Tick {
  ts: number;
  label: string;
}

const dayFmt = new Intl.DateTimeFormat("hu-HU", { month: "short", day: "numeric" });
const monthFmt = new Intl.DateTimeFormat("hu-HU", { month: "short" });

/** Round dates across the window, at least `minPx` apart (local midnights). */
export function timeTicks(t0: number, t1: number, width: number, minPx = 72): Tick[] {
  const perDay = width / ((t1 - t0) / DAY);
  const out: Tick[] = [];
  const start = new Date(t0);
  for (const step of [7, 14]) {
    if (perDay * step < minPx) continue;
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    // Fixed Mondays, so the ticks do not wander while the window moves.
    const [y, m, dd] = toLocalDay(d).split("-").map(Number);
    const n = Math.round(Date.UTC(y, m - 1, dd) / DAY) + 3;
    d.setDate(d.getDate() + ((step - (n % step)) % step));
    for (; d.getTime() <= t1; d.setDate(d.getDate() + step))
      if (d.getTime() >= t0) out.push({ ts: d.getTime(), label: dayFmt.format(d) });
    return out;
  }
  for (const months of [1, 3, 12, 24, 60, 120]) {
    if (perDay * 30.4 * months < minPx) continue;
    const years = months / 12;
    const y0 = years >= 1 ? Math.floor(start.getFullYear() / years) * years : start.getFullYear();
    for (let d = new Date(y0, 0, 1); d.getTime() <= t1; d = new Date(d.getFullYear(), d.getMonth() + months, 1))
      if (d.getTime() >= t0)
        out.push({ ts: d.getTime(), label: d.getMonth() === 0 ? String(d.getFullYear()) : monthFmt.format(d) });
    return out;
  }
  return out;
}
