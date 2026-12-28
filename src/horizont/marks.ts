// The dated things standing on the curve: goals, coupons, maturities, TBSZ
// milestones and the forecast's own target. Pure.

import { localDayMs } from "../lib/day";
import type { Cashflow } from "../lib/bonds";
import type { UpcomingEvent } from "../lib/events";
import type { SavingsGoal } from "../lib/savings";

export type MarkKind = "goal" | "coupon" | "maturity" | "tbsz" | "target";

export interface Mark {
  id: string;
  ts: number;
  kind: MarkKind;
  title: string;
  /** The title is personal (a goal's name): blurred in privacy mode. */
  personal?: boolean;
  amountHuf?: number;
}

export function buildMarks(a: {
  goals: Pick<SavingsGoal, "id" | "name" | "targetDate" | "targetHuf">[];
  cashflows: Cashflow[];
  events: UpcomingEvent[];
  target?: { ts: number; huf: number };
  now: number;
}): Mark[] {
  const out: Mark[] = [
    ...a.goals.map((g): Mark => ({ id: `goal:${g.id}`, ts: localDayMs(g.targetDate), kind: "goal", title: g.name, personal: true, amountHuf: g.targetHuf })),
    ...a.cashflows.map((c, i): Mark => ({ id: `${c.kind}:${c.instrumentKey}:${c.date}:${i}`, ts: localDayMs(c.date), kind: c.kind, title: c.title, amountHuf: c.amountHuf })),
    // Bonds come from the cash flows (every coupon, not only the next one).
    ...a.events.filter((e) => e.kind === "tbsz").map((e): Mark => ({ id: `tbsz:${e.accountId}:${e.date}`, ts: localDayMs(e.date), kind: "tbsz", title: e.title })),
  ];
  if (a.target && a.target.huf > 0) out.push({ id: "target", ts: a.target.ts, kind: "target", title: "Célösszeg", amountHuf: a.target.huf });
  return out.filter((m) => Number.isFinite(m.ts) && m.ts >= a.now - 86_400_000).sort((x, y) => x.ts - y.ts);
}

export interface Cluster {
  id: string;
  ts: number;
  /** The most important kind in it: decides the shape. */
  kind: MarkKind;
  marks: Mark[];
  /** Room for a standing label. */
  label: boolean;
}

const RANK: Record<MarkKind, number> = { target: 0, goal: 1, tbsz: 2, maturity: 3, coupon: 4 };

/** Marks closer than `gap` px become one; goals and the target get a label where `labelGap` px are free. */
export function clusterMarks(marks: Mark[], xOf: (ts: number) => number, x1: number, gap = 26, labelGap = 96): Cluster[] {
  const out: Cluster[] = [];
  let start = 0; // where the last cluster's first mark is
  for (const m of marks) {
    const x = xOf(m.ts);
    if (x < 0 || x > x1) continue;
    const last = out[out.length - 1];
    if (last && x - start < gap) {
      last.marks.push(m);
      // The cluster stands at its most important member.
      if (RANK[m.kind] < RANK[last.kind]) {
        last.kind = m.kind;
        last.ts = m.ts;
      }
    } else {
      start = x;
      out.push({ id: m.id, ts: m.ts, kind: m.kind, marks: [m], label: false });
    }
  }
  let free = -Infinity;
  for (const c of out) {
    c.marks.sort((p, q) => RANK[p.kind] - RANK[q.kind]);
    const x = xOf(c.ts);
    if ((c.kind === "goal" || c.kind === "target") && x >= free) {
      c.label = true;
      free = x + labelGap;
    }
  }
  return out;
}
