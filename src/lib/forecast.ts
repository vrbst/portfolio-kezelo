import type { Transaction } from "./model";
import type { PortfolioSummary } from "./portfolio";
import { isInternalTransfer, toHuf, couponAmountHuf, couponAt, hasCouponTerms, redemptionHuf } from "./portfolio";
import { touchPref } from "./prefs";
import { effectiveMonth, effectiveMonthKey } from "./goals";
import { couponId, splitAmongGoals } from "./incomeClaims";
import { bondValuationMs, fixedBondAccrued } from "./bonds";
import { localDayMs } from "./day";
import { loadRefills, quantityAfterSales, refillExpensesWith, type PlannedSale } from "./refillStore";
import type { OutlookFile } from "./outlook";
import {
  effectiveForecastSettings,
  estimateFromSettings,
  type OutlookReturnEstimate,
} from "./outlookReturns";
import { planFromGlide, type ForecastPlan } from "./forecastPlan";
import { latestConfig, loadGlideVersions } from "./glidePath";

// ---------------------------------------------------------------------------
// Forecast engine — a transparent projection of net worth.
//
// What everyone shows (Forecast page, bot, AI) is `projectFromSettings`: the
// Monte Carlo fan in TODAY'S forint. `projectForecast` is the same cashflow
// model with a fixed return, used by the tests as the hand-checkable case.
//
// Three legs, simulated month by month:
//   • growth pot  — ETF/equity/fund + cash-in-securities, compounded at an
//     assumed annual return (three scenarios). Recurring monthly savings land
//     here (DCA into growth assets), optionally raised every year.
//   • bond leg    — the CURRENT bond holdings. Each bond's value moves linearly
//     from its present value ("carry") to its FACE value at maturity, so the
//     remaining accretion yield (e.g. a discount T-bill's discount→par gain)
//     is earned smoothly instead of in one step. A coupon bond's interest
//     builds up daily in its value and drops out when the coupon is paid: the
//     carry already holds the running coupon's accrued part, so a coupon must
//     not count as new money in full. Coupons are booked as income when paid;
//     at maturity the face value is credited to the target pot.
//   • side pot    — proceeds when they are not routed into growth: rolled into
//     new bonds at a fixed rate, or kept as idle cash.
// With a glide path (`plan`, see forecastPlan.ts) the path decides: new money
// goes towards its final weights, and "reinvest" bonds roll into the side pot.
//
// Planned, dated expenses and an optional recurring withdrawal phase are
// subtracted when they fall due (side pot first, then growth). When that
// liquid part goes below zero the plan is not coverable without selling bonds
// early — reported as a shortfall.
//
// The bond schedule and expenses are identical across scenarios; only the
// growth return differs. This is a projection, not a promise.
// ---------------------------------------------------------------------------

const BOND_TYPES = new Set(["gov_bond", "tbill"]);

// Local date helpers (day-granular, local midnight) — mirror portfolio.ts so a
// UTC offset never slips a coupon/maturity across a month boundary.
const parseDayMs = localDayMs;
function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  d.setMonth(d.getMonth() + months);
  return d.getTime();
}
function toLocalDay(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}
function monthKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
/** Whole calendar months from `fromMs`'s month to the YYYY-MM(-DD) `key`. */
export function monthsUntil(key: string, from: Date = new Date()): number {
  const m = key.match(/^(\d{4})-(\d{2})/);
  if (!m) return NaN;
  return (+m[1] - from.getFullYear()) * 12 + (+m[2] - 1 - from.getMonth());
}

// ---------------------------------------------------------------------------
// Recurring-savings detection
// ---------------------------------------------------------------------------

export interface MonthlyInflow {
  /** YYYY-MM. */
  month: string;
  huf: number;
}

export interface RecurringSavings {
  /** Detected typical monthly saving (HUF) — mean of the recent window. */
  monthlyHuf: number;
  /** How many completed months fed the mean (one-offs excluded). */
  monthsUsed: number;
  /** Every past net external inflow by month (ascending). */
  months: MonthlyInflow[];
  /** Months flagged as one-off lump sums (excluded from the mean). */
  oneOffs: MonthlyInflow[];
}

/** How many recent completed months the recurring saving is averaged over. */
const SAVING_WINDOW = 12;

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Infer the recurring monthly saving from history. Net external inflow is
 * bucketed by EFFECTIVE month: money paid in on a month's last working day
 * (payday) is next month's saving, the same rule the savings goals use.
 * Genuinely large one-off movements (e.g. a 25M
 * lump sum, or a big withdrawal for a purchase) are detected as outliers via
 * the median + MAD of the contribution months and left out.
 *
 * The recurring figure is the MEAN of the last {@link SAVING_WINDOW} completed
 * months — months without any deposit count as 0 — so a habit of paying in
 * every other month reads as half the amount, not the full one, and old
 * history doesn't outweigh the current habit. The current (partial) month is
 * never used.
 */
export function detectRecurringSavings(
  txs: Transaction[],
  fx: Record<string, number>,
  now: Date = new Date(),
): RecurringSavings {
  const byMonth = new Map<string, number>();
  for (const t of txs) {
    if (t.internal || isInternalTransfer(t)) continue;
    if (t.type !== "deposit" && t.type !== "withdrawal") continue;
    const huf = toHuf(
      Math.abs(t.netAmount ?? t.grossAmount ?? 0),
      t.currency,
      fx,
    );
    const key = effectiveMonthKey(t.date);
    const signed = t.type === "deposit" ? huf : -huf;
    byMonth.set(key, (byMonth.get(key) ?? 0) + signed);
  }

  const months: MonthlyInflow[] = [...byMonth.entries()]
    .map(([month, huf]) => ({ month, huf }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const curKey = effectiveMonthKey(now);
  const done = months.filter((m) => m.month < curKey);

  // Outlier threshold from the positive contribution months (whole history).
  const values = done.filter((m) => m.huf > 0).map((m) => m.huf);
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med)));
  // A month is a one-off if it towers over the typical amount: beyond 3 scaled
  // MADs, but at least 3× the median (guards the mad≈0 case of steady sums).
  const upper = med + Math.max(3 * 1.4826 * mad, 2 * med);
  const isOneOff = (huf: number) => Math.abs(huf) > upper;

  const oneOffs = done.filter((m) => isOneOff(m.huf));

  // The window: the last N completed months, but only AFTER the funding phase
  // — the last one-off DEPOSIT month — whose leftover smaller deposits would
  // otherwise read as habit; and never before the first deposit month (a new
  // user isn't diluted with empty months). A one-off withdrawal (money taken
  // out for a purchase) is no funding phase: it is left out, but the months
  // before it still count.
  const lastOneOff = oneOffs.filter((m) => m.huf > 0).at(-1)?.month;
  const firstKey = done[0]?.month;
  const cur = effectiveMonth(now);
  const startOfMonth = new Date(cur.year, cur.month0, 1).getTime();
  const window: string[] = [];
  if (firstKey) {
    for (let i = 1; i <= SAVING_WINDOW; i++) {
      const k = monthKey(addMonths(startOfMonth, -i));
      if (k < firstKey || (lastOneOff && k <= lastOneOff)) break;
      window.push(k);
    }
  }

  const kept = window
    .map((k) => byMonth.get(k) ?? 0)
    .filter((huf) => !isOneOff(huf));
  const mean = kept.length ? kept.reduce((s, v) => s + v, 0) / kept.length : 0;

  return {
    monthlyHuf: Math.max(0, Math.round(mean)),
    monthsUsed: kept.length,
    months,
    oneOffs,
  };
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export type ScenarioKey = "pess" | "real" | "opt";
export const SCENARIOS: ScenarioKey[] = ["pess", "real", "opt"];

export interface PlannedExpense {
  id: string;
  /** YYYY-MM-DD. */
  date: string;
  amountHuf: number;
  note?: string;
  /**
   * A savings goal's claim on bond coupons arriving up to its date: at most
   * this much of them goes to the goal. Those coupons are spent on the goal —
   * they leave the portfolio when they arrive instead of being reinvested —
   * and the date's outflow shrinks by what they covered. Missing = claims no
   * coupons.
   */
  couponCapHuf?: number;
  /** Coupons the goal picked (couponId): its alone, whole, never split. */
  couponIds?: string[];
  /**
   * Claims every coupon no goal picked (SavingsGoal.includeCoupons), shared
   * with the other such goals in proportion to their room.
   */
  includeCoupons?: boolean;
  /**
   * The money comes from selling (part of) a bond on the date (a refill goal's
   * withdrawal): the bond leg shrinks from then on — its later coupons and
   * redemption are on the smaller face — instead of the liquid part paying.
   */
  bondSale?: PlannedSale;
}

/**
 * Where bond coupons + matured principal flow:
 *  • growth — into the growth assets (e.g. VWCE), compounding at the scenario
 *    return. This is the "bent hagyom és VWCE-be teszem" case.
 *  • bond   — rolled into new bonds at a fixed assumed rate.
 *  • cash   — kept as idle cash (no yield), available for planned expenses.
 */
export type ReinvestTarget = "growth" | "bond" | "cash";

/** A recurring monthly withdrawal from a start month on (e.g. retirement). */
export interface WithdrawalPlan {
  enabled: boolean;
  /** YYYY-MM — first month of the withdrawal. */
  start: string;
  /** Monthly amount in today's forint at the start. */
  monthlyHuf: number;
}

/**
 * A fixed monthly cost that ends — an instalment, a lease. Once it is paid off
 * its amount is free to save, so the monthly saving steps up.
 */
export interface Obligation {
  id: string;
  /** Free label (e.g. "Autólízing"); stays on this device's settings, not sent anywhere. */
  name?: string;
  monthlyHuf: number;
  /** "YYYY-MM": the LAST month it is paid. */
  endMonth: string;
}

/** From `fromMonth` on, `monthlyHuf` more is saved every month. */
export interface SavingStep {
  fromMonth: string;
  monthlyHuf: number;
}

const nextMonthKey = (month: string): string => {
  const y = +month.slice(0, 4);
  const m = +month.slice(5, 7);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};

/**
 * The steps the obligations make: the month after the last payment. Ended,
 * empty and malformed ones are left out; the current month's last payment
 * still counts as paid.
 */
export function obligationSteps(list: Obligation[], now: Date = new Date()): SavingStep[] {
  const cur = monthKey(now.getTime());
  return list
    .filter(
      (o) =>
        Number.isFinite(o.monthlyHuf) &&
        o.monthlyHuf > 0 &&
        /^\d{4}-(0[1-9]|1[0-2])$/.test(o.endMonth) &&
        o.endMonth >= cur,
    )
    .map((o) => ({ fromMonth: nextMonthKey(o.endMonth), monthlyHuf: o.monthlyHuf }));
}

export interface ForecastAssumptions {
  /** Annual expected return for growth assets per scenario (fraction, e.g. 0.06). */
  annualReturn: Record<ScenarioKey, number>;
  /** Recurring monthly saving added to growth assets (HUF). */
  monthlySavingHuf: number;
  /** Yearly raise of the monthly saving (fraction), applied every 12 months. */
  savingGrowth?: number;
  /** Amounts that become free to save when an obligation ends (not raised yearly). */
  savingSteps?: SavingStep[];
  /** Where bond coupons + matured principal are reinvested. */
  reinvestTarget: ReinvestTarget;
  /** Annual rate for the "bond" reinvest target (fraction). */
  reinvestBondRate: number;
  /** Horizon length in months. */
  months: number;
  /** Optional withdrawal phase — savings stop when it starts. */
  withdrawal?: WithdrawalPlan;
  /** Yearly indexation of the withdrawal (fraction, usually inflation). */
  withdrawalIndex?: number;
  /** The glide path's rule for new and maturing money; replaces `reinvestTarget`. */
  plan?: ForecastPlan;
}

export interface ForecastPoint {
  /** YYYY-MM. */
  month: string;
  ts: number;
  pess: number;
  real: number;
  opt: number;
  /** Cumulative net external capital (savings in, expenses out) — baseline. */
  contributed: number;
}

export type ForecastEventKind = "maturity" | "expense" | "goal" | "withdrawal";

/** Chart marker colour / legend label per event kind. */
export const EVENT_COLORS: Record<ForecastEventKind, string> = {
  maturity: "#22c55e",
  expense: "#f59e0b",
  goal: "#ec4899",
  withdrawal: "#ef4444",
};

export const EVENT_LABELS: Record<ForecastEventKind, string> = {
  maturity: "Kötvénylejárat",
  expense: "Kiadás",
  goal: "Cél",
  withdrawal: "Kivét indul",
};

/** A notable dated item on the horizon, for chart markers. */
export interface ForecastEvent {
  /** YYYY-MM. */
  month: string;
  kind: ForecastEventKind;
  label: string;
  huf: number;
}

/**
 * Money leaving on a known day. The month points already have it taken out (the
 * goal's coupons even earlier, when they arrive); this says when it really goes.
 */
export interface ForecastPayout {
  /** The day it leaves (local midnight). */
  ts: number;
  /** Index of the first point without it. */
  month: number;
  /** All that leaves, the coupons kept for it included. */
  huf: number;
  /** Per month before `month`: the coupons kept for it so far, missing from that point. */
  kept: number[];
}

export interface ForecastResult {
  points: ForecastPoint[];
  /** The one-off payments within the horizon (goals, expenses, bond sales). */
  payouts: ForecastPayout[];
  /** Value now (t0), all scenarios equal. */
  startValueHuf: number;
  /** Sum of bond coupons within the horizon (HUF). */
  couponHuf: number;
  /** Part of couponHuf spent on savings goals (not reinvested). */
  goalCouponHuf: number;
  /** Sum of bond maturities (face) within the horizon (HUF). */
  maturityHuf: number;
  /** Sum of planned expenses within the horizon (HUF). */
  expenseHuf: number;
  /** Sum of recurring withdrawals within the horizon (HUF). */
  withdrawalHuf: number;
  /** Maturities, expenses and the withdrawal start, ascending. */
  events: ForecastEvent[];
  /**
   * First month (YYYY-MM) the liquid part (growth + side pot) goes negative,
   * per scenario — i.e. the plan needs bonds sold early or can't be covered.
   * Monte Carlo: the month by which 10 / 50 / 90 % of the paths ran dry.
   */
  shortfall: Record<ScenarioKey, string | null>;
  /** Monte Carlo only: share of paths that ever ran out of liquid money. */
  shortfallProb?: number;
  /** Monte Carlo only: per month, every path's total, ascending. */
  dist?: Float64Array[];
}

interface BondLeg {
  key: string;
  carry0: number;
  /** Interest accrued by a day (HUF), part of the value until its coupon pays it. 0 without a coupon schedule. */
  accrued: (ms: number) => number;
  /** The accrued interest inside carry0. */
  accrued0: number;
  maturityMs: number;
  /** What the value without its accrued interest gets to by maturityMs. */
  face: number;
  coupons: { ms: number; huf: number; id: string }[];
  /** The part sold on maturityMs for a withdrawal: its value leaves, nothing is paid in. */
  leaves?: boolean;
}

/** Current bond holdings as carry + future coupon/maturity schedule. */
function bondLegs(summary: PortfolioSummary, now: Date, sales: PlannedSale[] = []): BondLeg[] {
  const nowMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  // The day the holdings are valued for: from the afternoon on (and at weekends)
  // the next settlement day, not today.
  const valuedMs = bondValuationMs(now.getTime());
  const legs: BondLeg[] = [];
  for (const acc of summary.accounts) {
    for (const h of acc.holdings) {
      const inst = h.instrument;
      if (!inst || !BOND_TYPES.has(inst.type)) continue;
      const face = h.quantity;
      const bond = inst.bond;
      const matMs = parseDayMs(bond?.maturity ?? inst.maturity);

      const coupons: { ms: number; huf: number; id: string }[] = [];
      const first = parseDayMs(bond?.firstCouponDate);
      const paysCoupons = inst.type !== "tbill" && Number.isFinite(first) && hasCouponTerms(bond);
      const accruedOn = (quantity: number) => (ms: number) =>
        paysCoupons ? quantity * (fixedBondAccrued(bond, ms) ?? 0) : 0;
      if (Number.isFinite(first) && hasCouponTerms(bond)) {
        const interval =
          bond.couponIntervalMonths && bond.couponIntervalMonths > 0
            ? bond.couponIntervalMonths
            : 12;
        for (let k = 0; k < 600; k++) {
          const cur = couponAt(first, interval, k);
          if (!Number.isFinite(cur)) break;
          if (Number.isFinite(matMs) && cur > matMs) break;
          // Valued past the coupon day already: that coupon is in the cash
          // (booked or presumed). The maturity's own stays in the value.
          if (cur > nowMs && (cur > valuedMs || cur === matMs)) {
            const day = toLocalDay(cur);
            const huf = couponAmountHuf(
              bond,
              quantityAfterSales(inst.key, acc.account?.id ?? "", face, day, sales),
              day,
            );
            if (huf && huf > 0) coupons.push({ ms: cur, huf, id: couponId(inst.key, day) });
          }
        }
      }

      // Planned sales of this holding: each sold part is a leg of its own that
      // earns until the sale day and then leaves the portfolio.
      const carry = h.marketValueHuf ?? 0;
      let soldShare = 0;
      for (const s of sales) {
        if (s.instrumentKey !== inst.key || (s.accountId && s.accountId !== acc.account?.id)) continue;
        if (!(face > 0)) continue;
        const share = Math.min(1 - soldShare, s.quantity / face);
        if (!(share > 0)) continue;
        soldShare += share;
        const saleMs = Math.max(parseDayMs(s.day), nowMs + 1);
        const accrued = accruedOn(face * share);
        const accrued0 = accrued(valuedMs);
        legs.push({
          key: inst.key,
          carry0: carry * share,
          accrued,
          accrued0,
          maturityMs: saleMs,
          face: carry * share - accrued0,
          coupons: [],
          leaves: true,
        });
      }
      const keptFace = Number.isFinite(matMs)
        ? quantityAfterSales(inst.key, acc.account?.id ?? "", face, toLocalDay(matMs), sales)
        : face;
      const accrued = accruedOn(face * (1 - soldShare));
      legs.push({
        key: inst.key,
        carry0: carry * (1 - soldShare),
        accrued,
        accrued0: accrued(valuedMs),
        maturityMs: matMs,
        face: redemptionHuf(bond, keptFace),
        coupons,
      });
    }
  }
  return legs;
}

const monthlyRate = (annual: number) => Math.pow(1 + annual, 1 / 12) - 1;

/** Shared, scenario-independent part of a projection. */
interface ProjectionPrep {
  months: number;
  startOfMonth: number;
  startValue: number;
  growth0: number;
  /** Month i → YYYY-MM and timestamp. */
  keys: string[];
  ts: number[];
  /** Month i → value of the not-yet-matured bonds (accreting to face). */
  bondValue: number[];
  /** Month i → coupons + matured face paid in that month. */
  bondIncome: number[];
  /** Month i → matured face rolled straight into a new bond (plan.rollKeys). */
  bondRoll: number[];
  /** Month i → planned expenses due that month. */
  expense: number[];
  /** Month i → coupons spent on savings goals (left out of bondIncome). */
  goalCoupon: number[];
  /** Month i → recurring saving added (0 at i=0 and in the withdrawal phase). */
  saving: number[];
  /** Month i → recurring withdrawal taken. */
  withdrawal: number[];
  events: ForecastEvent[];
  payouts: ForecastPayout[];
  couponHuf: number;
  goalCouponHuf: number;
  maturityHuf: number;
  expenseHuf: number;
  withdrawalHuf: number;
}

function prepareProjection(
  summary: PortfolioSummary,
  a: ForecastAssumptions,
  expenses: PlannedExpense[],
  now: Date,
): ProjectionPrep {
  const months = a.months;
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const nowDayMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();

  const keys: string[] = [];
  const ts: number[] = [];
  const index = new Map<string, number>();
  for (let i = 0; i <= months; i++) {
    const ms = addMonths(startOfMonth, i);
    ts.push(ms);
    keys.push(monthKey(ms));
    index.set(keys[i], i);
  }
  const zeros = () => new Array<number>(months + 1).fill(0);

  const valuedMs = bondValuationMs(now.getTime());
  const legs = bondLegs(
    summary,
    now,
    expenses.flatMap((e) => (e.bondSale ? [e.bondSale] : [])),
  );
  const bondValue0 = legs.reduce((s, l) => s + l.carry0, 0);
  const startValue = summary.totalValueHuf;
  const growth0 = startValue - bondValue0; // everything that compounds at r

  const bondValue = zeros();
  const bondIncome = zeros();
  const bondRoll = zeros();
  const rolls = new Set(a.plan?.rollKeys ?? []);
  const events: ForecastEvent[] = [];
  const maturityByMonth = new Map<number, number>();
  let couponHuf = 0;
  let maturityHuf = 0;

  // Coupons claimed by savings goals are spent on the goal, not reinvested —
  // the same rule as the goals' own projection (savings.ts): a picked coupon
  // (couponIds) is its picker's alone, whole; one no goal picked is shared by
  // the includeCoupons goals still ahead of it, in proportion to their room
  // (splitAmongGoals). Each goal takes at most its couponCapHuf.
  const claimants = expenses
    .map((e) => ({ e, ms: parseDayMs(e.date) }))
    .filter(({ e, ms }) => (e.couponCapHuf ?? 0) > 0 && Number.isFinite(ms) && ms >= nowDayMs);
  const pickedAll = new Set(expenses.flatMap((e) => e.couponIds ?? []));
  const claimed = new Map<string, number>();
  const withheld = new Map<string, { month: number; huf: number }[]>();
  const room = (e: PlannedExpense) =>
    Math.max(0, (e.couponCapHuf ?? 0) - (claimed.get(e.id) ?? 0));
  const goalCoupon = zeros();
  let goalCouponHuf = 0;
  const coupons = legs.flatMap((l) => l.coupons).sort((x, y) => x.ms - y.ms);
  for (const c of coupons) {
    const i = index.get(monthKey(c.ms));
    if (i == null) continue;
    const ahead = claimants.filter(({ ms }) => c.ms <= ms).map(({ e }) => e);
    let shares: Map<string, number>;
    if (pickedAll.has(c.id)) {
      const picker = ahead.find((e) => e.couponIds?.includes(c.id));
      shares = picker ? new Map([[picker.id, Math.min(c.huf, room(picker))]]) : new Map();
    } else {
      shares = splitAmongGoals(
        c.huf,
        ahead
          .filter((e) => e.includeCoupons)
          .map((e) => ({ goalId: e.id, capHuf: room(e) })),
      );
    }
    let toGoals = 0;
    for (const [id, huf] of shares) {
      if (!(huf > 0)) continue;
      claimed.set(id, (claimed.get(id) ?? 0) + huf);
      withheld.set(id, [...(withheld.get(id) ?? []), { month: i, huf }]);
      toGoals += huf;
    }
    bondIncome[i] += c.huf - toGoals;
    goalCoupon[i] += toGoals;
    goalCouponHuf += toGoals;
    couponHuf += c.huf;
  }
  const payouts: ForecastPayout[] = [];
  for (const leg of legs) {
    const matures =
      Number.isFinite(leg.maturityMs) && leg.maturityMs > nowDayMs;
    const matIdx = matures ? index.get(monthKey(leg.maturityMs)) : undefined;
    if (matIdx != null && leg.leaves) payouts.push({ ts: leg.maturityMs, month: matIdx, huf: leg.face + leg.accrued(leg.maturityMs), kept: [] });
    if (matIdx != null && !leg.leaves) {
      (rolls.has(leg.key) ? bondRoll : bondIncome)[matIdx] += leg.face;
      maturityHuf += leg.face;
      maturityByMonth.set(
        matIdx,
        (maturityByMonth.get(matIdx) ?? 0) + leg.face,
      );
    }
    // Held value per month until the maturity month (then paid out as face).
    const span = matures ? leg.maturityMs - nowDayMs : 0;
    const lastHeld = matIdx != null ? matIdx - 1 : months;
    const clean0 = leg.carry0 - leg.accrued0;
    for (let i = 0; i <= lastHeld; i++) {
      const f =
        span > 0 ? Math.min(1, Math.max(0, (ts[i] - nowDayMs) / span)) : 0;
      // The point has all of month i's coupons in it, so the interest accrued
      // is that of the month's last day (for this month: from now, never less).
      const d = new Date(ts[i]);
      const last = Math.max(valuedMs, new Date(d.getFullYear(), d.getMonth() + 1, 0).getTime());
      bondValue[i] += clean0 + (leg.face - clean0) * f + leg.accrued(last);
    }
  }
  for (const [i, face] of maturityByMonth)
    events.push({
      month: keys[i],
      kind: "maturity",
      label: "Kötvénylejárat",
      huf: face,
    });

  const expense = zeros();
  let expenseHuf = 0;
  for (const e of expenses) {
    const ms = parseDayMs(e.date);
    // Already-past expenses (earlier this month) are in the balance already.
    if (!Number.isFinite(ms) || ms < nowDayMs) continue;
    const i = index.get(monthKey(ms));
    if (i == null) continue;
    // The coupons already spent on the goal cover that much of it. A bond sale
    // is paid by the bond leg itself (see bondLegs), not the liquid part.
    const due = e.bondSale ? 0 : Math.max(0, e.amountHuf - (claimed.get(e.id) ?? 0));
    expense[i] += due;
    const coupons = withheld.get(e.id) ?? [];
    const upTo = (m: number) => coupons.reduce((s, c) => (c.month <= m ? s + c.huf : s), 0);
    const huf = due + upTo(i);
    if (huf > 0) payouts.push({ ts: ms, month: i, huf, kept: coupons.length ? Array.from({ length: i }, (_, m) => upTo(m)) : [] });
    expenseHuf += e.amountHuf;
    const goal = e.id.startsWith("goal:");
    events.push({
      month: keys[i],
      kind: goal ? "goal" : "expense",
      label: e.note || (goal ? "Cél" : "Kiadás"),
      huf: e.bondSale ? e.amountHuf : due,
    });
  }

  // Recurring flows: savings until the withdrawal starts, withdrawals after.
  const saving = zeros();
  const withdrawal = zeros();
  let withdrawalHuf = 0;
  const w = a.withdrawal;
  const wStart =
    w?.enabled && w.monthlyHuf > 0 && /^\d{4}-\d{2}/.test(w.start)
      ? Math.max(1, monthsUntil(w.start, now))
      : Infinity;
  const g = a.savingGrowth ?? 0;
  const wIdx = a.withdrawalIndex ?? 0;
  for (let i = 1; i <= months; i++) {
    if (i < wStart) {
      // Raised every 12 months from now: months 1–12 at the base amount.
      saving[i] =
        a.monthlySavingHuf * Math.pow(1 + g, Math.floor((i - 1) / 12)) +
        (a.savingSteps ?? []).reduce((sum, st) => (keys[i] >= st.fromMonth ? sum + st.monthlyHuf : sum), 0);
    } else {
      // Entered in today's forint, indexed yearly from now on.
      withdrawal[i] =
        w!.monthlyHuf * Math.pow(1 + wIdx, Math.floor((i - 1) / 12));
      withdrawalHuf += withdrawal[i];
    }
  }
  if (Number.isFinite(wStart) && wStart <= months)
    events.push({
      month: keys[wStart],
      kind: "withdrawal",
      label: "Rendszeres kivét indul",
      huf: withdrawal[wStart],
    });

  events.sort((x, y) => x.month.localeCompare(y.month));

  return {
    months,
    startOfMonth,
    startValue,
    growth0,
    keys,
    ts,
    bondValue,
    bondIncome,
    bondRoll,
    expense,
    goalCoupon,
    saving,
    withdrawal,
    events,
    payouts,
    couponHuf,
    goalCouponHuf,
    maturityHuf,
    expenseHuf,
    withdrawalHuf,
  };
}

/**
 * One path through the cashflow model. `step(i)` returns the growth pot's
 * multiplier for month i (i ≥ 1). Writes the month totals into `out` and
 * returns the first month index with a negative liquid part (−1 if none).
 */
function simulatePath(
  p: ProjectionPrep,
  a: ForecastAssumptions,
  step: (i: number) => number,
  out: Float64Array | number[],
): number {
  if (a.plan) return simulatePlannedPath(p, a, a.plan, step, out);
  const toGrowth = a.reinvestTarget === "growth";
  const sideMonthly =
    a.reinvestTarget === "bond" ? monthlyRate(a.reinvestBondRate) : 0; // "cash" sits idle
  let growth = p.growth0;
  let side = 0;
  let shortfall = -1;
  for (let i = 0; i <= p.months; i++) {
    if (i > 0) {
      // A negative pot is money that isn't there (a shortfall): it neither
      // earns nor costs the return — else the deficit "compounded" and the
      // optimistic line fell the lowest. The step is drawn anyway so a Monte
      // Carlo path keeps its random sequence.
      const m = step(i);
      if (growth > 0) growth *= m;
      side *= 1 + sideMonthly;
      growth += p.saving[i];
    }
    // Events run at i=0 too: the buckets hold only future-dated items, so a
    // coupon/maturity/expense still due this month lands in the first point.
    if (p.bondIncome[i]) {
      if (toGrowth) growth += p.bondIncome[i];
      else side += p.bondIncome[i];
    }
    // Spending: side pot first, then growth.
    const spend = p.expense[i] + p.withdrawal[i];
    if (spend) {
      const fromSide = Math.min(Math.max(side, 0), spend);
      side -= fromSide;
      growth -= spend - fromSide;
    }
    if (shortfall < 0 && growth + side < -1) shortfall = i;
    out[i] = growth + side + p.bondValue[i];
  }
  return shortfall;
}

/**
 * The same path under a glide path: this month's money (saving, coupons,
 * maturities) first pays what is due, the rest is split so the growing part
 * gets as close to its final weight as buying alone allows. From the path's
 * end the weights are restored once a year; bonds still running are never
 * sold, only the side pot moves.
 */
function simulatePlannedPath(
  p: ProjectionPrep,
  a: ForecastAssumptions,
  plan: ForecastPlan,
  step: (i: number) => number,
  out: Float64Array | number[],
): number {
  const w = plan.growthWeight;
  const sideMonthly = monthlyRate(a.reinvestBondRate * (1 - plan.cashShare));
  const endIdx = p.keys.findIndex((k) => k >= plan.endMonth);
  let growth = p.growth0;
  let side = 0;
  let shortfall = -1;
  for (let i = 0; i <= p.months; i++) {
    if (i > 0) {
      const m = step(i);
      if (growth > 0) growth *= m; // a shortfall earns nothing, see simulatePath
      side *= 1 + sideMonthly;
    }
    side += p.bondRoll[i];
    let money = p.saving[i] + p.bondIncome[i];
    let due = p.expense[i] + p.withdrawal[i];
    const fromMoney = Math.min(money, due);
    money -= fromMoney;
    due -= fromMoney;
    const fromSide = Math.min(side, due);
    side -= fromSide;
    growth -= due - fromSide;
    if (money > 0) {
      const total = growth + side + p.bondValue[i] + money;
      const toGrowth = Math.min(money, Math.max(0, w * total - growth));
      growth += toGrowth;
      side += money - toGrowth;
    }
    if (endIdx >= 0 && i >= endIdx && (i - endIdx) % 12 === 0 && growth > 0) {
      const gap = w * (growth + side + p.bondValue[i]) - growth;
      const move = gap > 0 ? Math.min(gap, side) : gap;
      growth += move;
      side -= move;
    }
    if (shortfall < 0 && growth + side < -1) shortfall = i;
    out[i] = growth + side + p.bondValue[i];
  }
  return shortfall;
}

function contributedSeries(p: ProjectionPrep, start: number): number[] {
  const out: number[] = [];
  let c = start;
  for (let i = 0; i <= p.months; i++) {
    // Coupons spent on a goal leave the portfolio like the goal's outflow.
    c += p.saving[i] - p.expense[i] - p.goalCoupon[i] - p.withdrawal[i];
    out.push(c);
  }
  return out;
}

function resultShell(p: ProjectionPrep) {
  return {
    startValueHuf: p.startValue,
    couponHuf: p.couponHuf,
    goalCouponHuf: p.goalCouponHuf,
    maturityHuf: p.maturityHuf,
    expenseHuf: p.expenseHuf,
    withdrawalHuf: p.withdrawalHuf,
    events: p.events,
    payouts: p.payouts,
  };
}

/**
 * Run the month-by-month projection. Returns one series with all three
 * scenarios plus the contributed-capital baseline.
 */
export function projectForecast(
  summary: PortfolioSummary,
  assumptions: ForecastAssumptions,
  expenses: PlannedExpense[],
  now: Date = new Date(),
): ForecastResult {
  const p = prepareProjection(summary, assumptions, expenses, now);
  const series = {} as Record<ScenarioKey, number[]>;
  const shortfall = {} as Record<ScenarioKey, string | null>;
  for (const s of SCENARIOS) {
    const r = 1 + monthlyRate(assumptions.annualReturn[s]);
    series[s] = new Array<number>(p.months + 1);
    const at = simulatePath(p, assumptions, () => r, series[s]);
    shortfall[s] = at >= 0 ? p.keys[at] : null;
  }
  const contributed = contributedSeries(p, summary.netDepositedHuf);
  const points: ForecastPoint[] = p.keys.map((month, i) => ({
    month,
    ts: p.ts[i],
    pess: series.pess[i],
    real: series.real[i],
    opt: series.opt[i],
    contributed: contributed[i],
  }));
  return { ...resultShell(p), points, shortfall };
}

// ---------------------------------------------------------------------------
// Monte Carlo engine — same cashflow model, random monthly growth returns
// ---------------------------------------------------------------------------

export interface MonteCarloOptions {
  /** Annual volatility (σ) of the growth assets, fraction (e.g. 0.15). */
  sigma: number;
  runs?: number;
  seed?: number;
}

/** Deterministic PRNG so re-renders show the same fan (seed → same paths). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MC_RUNS = 1000;

/**
 * Lognormal monthly multipliers exp(μ + σₘ·z) whose median compounds to the
 * "reális" return. Every run has its own generator, so a path is the same
 * whatever the horizon: the page and the bot (which looks further ahead) say
 * the same number for the same month.
 */
function randomSteps(a: ForecastAssumptions, opts: MonteCarloOptions, run: number): () => number {
  const rand = mulberry32((opts.seed ?? 1337) + Math.imul(run + 1, 0x9e3779b1));
  const sigmaM = Math.max(0, opts.sigma) / Math.sqrt(12);
  const muM = Math.log(1 + a.annualReturn.real) / 12;
  let spare: number | null = null;
  const normal = () => {
    if (spare != null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u: number;
    do {
      u = rand();
    } while (u <= 1e-12);
    const r = Math.sqrt(-2 * Math.log(u));
    const theta = 2 * Math.PI * rand();
    spare = r * Math.sin(theta);
    return r * Math.cos(theta);
  };
  return () => Math.exp(muM + sigmaM * normal());
}

const quantile = (sorted: Float64Array, x: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(x * (sorted.length - 1))))];

/**
 * The median value at the END of the horizon, nominal — the same number as
 * the last `real` point of projectMonteCarlo, without keeping every month
 * (the saving finder asks for it a dozen times).
 */
export function medianEndValue(
  summary: PortfolioSummary,
  assumptions: ForecastAssumptions,
  expenses: PlannedExpense[],
  opts: MonteCarloOptions,
  now: Date = new Date(),
): number {
  const p = prepareProjection(summary, assumptions, expenses, now);
  const runs = Math.max(50, opts.runs ?? MC_RUNS);
  const path = new Float64Array(p.months + 1);
  const ends = new Float64Array(runs);
  for (let run = 0; run < runs; run++) {
    simulatePath(p, assumptions, randomSteps(assumptions, opts, run), path);
    ends[run] = path[p.months];
  }
  return quantile(ends.sort(), 0.5);
}

/**
 * Monte Carlo projection: the growth pot gets lognormal monthly returns with
 * the "reális" scenario as the TYPICAL (median) yearly growth and `sigma`
 * annual volatility: long-term return expectations are quoted as compound
 * yearly growth, so the middle line grows exactly at the number shown to the
 * user. Bonds/coupons/expenses follow the same deterministic cashflow model
 * as projectForecast. The returned pess/real/opt are the per-month
 * 10th / 50th / 90th percentiles across the simulated paths, so the result
 * plugs straight into the existing chart and milestones table.
 */
export function projectMonteCarlo(
  summary: PortfolioSummary,
  assumptions: ForecastAssumptions,
  expenses: PlannedExpense[],
  opts: MonteCarloOptions,
  now: Date = new Date(),
): ForecastResult {
  const p = prepareProjection(summary, assumptions, expenses, now);
  const months = p.months;
  const runs = Math.max(50, opts.runs ?? MC_RUNS);

  // dist[i] = the simulated total across runs for month i.
  const dist: Float64Array[] = Array.from(
    { length: months + 1 },
    () => new Float64Array(runs),
  );
  const path = new Float64Array(months + 1);
  const firstShort = new Array<number>(runs);
  let short = 0;
  for (let run = 0; run < runs; run++) {
    const at = simulatePath(p, assumptions, randomSteps(assumptions, opts, run), path);
    firstShort[run] = at;
    if (at >= 0) short++;
    for (let i = 0; i <= months; i++) dist[i][run] = path[i];
  }
  for (const d of dist) d.sort();

  const contributed = contributedSeries(p, summary.netDepositedHuf);
  const points: ForecastPoint[] = p.keys.map((month, i) => ({
    month,
    ts: p.ts[i],
    pess: quantile(dist[i], 0.1),
    real: quantile(dist[i], 0.5),
    opt: quantile(dist[i], 0.9),
    contributed: contributed[i],
  }));

  // Band "shortfall" months: the month by which 90 / 50 / 10 % of paths are
  // still liquid — i.e. when the p10 / median / p90 path would run dry.
  const shortIdx = firstShort.filter((x) => x >= 0).sort((x, y) => x - y);
  const byShare = (share: number) => {
    const n = Math.ceil(share * runs);
    return n >= 1 && shortIdx.length >= n ? p.keys[shortIdx[n - 1]] : null;
  };
  return {
    ...resultShell(p),
    points,
    shortfall: { pess: byShare(0.1), real: byShare(0.5), opt: byShare(0.9) },
    shortfallProb: short / runs,
    dist,
  };
}

/** How many of month i's forints one of today's is worth: divides into today's forint, multiplies back. */
export const inflationFactor = (annualInflation: number, months: number): number =>
  Math.pow(1 + annualInflation, months / 12);

/**
 * Convert a nominal projection to "today's forint": every month-i value is
 * divided by (1+inflation)^(i/12), the paid-in capital too — a line in another
 * forint beside the rest could not be compared with it.
 */
export function deflateResult(
  result: ForecastResult,
  annualInflation: number,
): ForecastResult {
  if (!annualInflation) return result;
  const factor = (i: number) => inflationFactor(annualInflation, i);
  const points = result.points.map((p, i) => {
    const f = factor(i);
    return {
      ...p,
      pess: p.pess / f,
      real: p.real / f,
      opt: p.opt / f,
      contributed: p.contributed / f,
    };
  });
  const payouts = result.payouts.map((p) => ({ ...p, huf: p.huf / factor(p.month), kept: p.kept.map((v, i) => v / factor(i)) }));
  const dist = result.dist?.map((d, i) => {
    const f = factor(i);
    return d.map((v) => v / f);
  });
  return { ...result, points, payouts, dist };
}

// ---------------------------------------------------------------------------
// Backtest — "what would the assumed returns have said, from a past point?"
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Target finder
// ---------------------------------------------------------------------------

/** Monte Carlo: share of paths at or above `target` in month `i`. */
export function probAtLeast(
  result: ForecastResult,
  i: number,
  target: number,
): number | null {
  const d = result.dist?.[i];
  if (!d || d.length === 0) return null;
  // d is ascending: find the first index ≥ target.
  let lo = 0;
  let hi = d.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (d[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return (d.length - lo) / d.length;
}

/**
 * The smallest starting monthly saving (HUF) for which `valueAt(saving)`
 * reaches `target`. `valueAt` must grow with the saving (it does: every
 * extra forint compounds). Returns 0 if already reached, null if not even
 * 100M Ft/month would do it.
 */
export function requiredMonthlySaving(
  valueAt: (saving: number) => number,
  target: number,
): number | null {
  if (valueAt(0) >= target) return 0;
  // Search whole thousands: the answer is the smallest k·1000 that reaches
  // the target (rounding a near-miss up could overshoot by a thousand).
  const MAX = 100_000; // thousands = 100M Ft/month, tried too
  let hi = 100; // thousands
  while (valueAt(hi * 1000) < target) {
    if (hi >= MAX) return null;
    hi = Math.min(hi * 2, MAX);
  }
  let lo = 0; // valueAt(lo·1000) < target ≤ valueAt(hi·1000)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (valueAt(mid * 1000) >= target) hi = mid;
    else lo = mid;
  }
  return hi * 1000;
}

// ---------------------------------------------------------------------------
// Milestones (a few landmark years for the table)
// ---------------------------------------------------------------------------

export interface Milestone {
  /** Whole years from now. */
  years: number;
  point: ForecastPoint;
}

export function forecastMilestones(result: ForecastResult): Milestone[] {
  const out: Milestone[] = [];
  for (const years of [1, 3, 5, 10, 15, 20, 30]) {
    const idx = years * 12;
    if (idx < result.points.length)
      out.push({ years, point: result.points[idx] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Persistence (localStorage) — planning inputs, synced across devices via the
// cloud snapshot (see prefs.ts).
// ---------------------------------------------------------------------------

const STORE_KEY = "pf-forecast";

export type ReturnSourceMode = "manual" | "outlook";

export interface ForecastSettings {
  /** null → use the auto-detected recurring saving. */
  monthlySavingOverride: number | null;
  /** Yearly raise of the monthly saving ABOVE inflation (fraction). */
  savingGrowth: number;
  /** Known fixed costs that end: the saving steps up afterwards. */
  obligations: Obligation[];
  annualReturn: Record<ScenarioKey, number>;
  /**
   * Where the growth return and σ come from: typed in by hand (default), or
   * derived from the Kilátások. The derived numbers are never stored here —
   * see effectiveForecastSettings (outlookReturns.ts).
   */
  returnSource: ReturnSourceMode;
  /** Where bond coupons + matured principal go — only without a glide path. */
  reinvestTarget: ReinvestTarget;
  /** Annual rate of the bonds bought later (fraction). */
  reinvestBondRate: number;
  /** Horizon without a (future) `targetMonth`, see forecastHorizon. */
  months: number;
  expenses: PlannedExpense[];
  /** Recurring withdrawal phase (indexed with `inflationPct`). */
  withdrawal: WithdrawalPlan;
  /** Annual volatility of the growth assets (fraction). */
  mcSigma: number;
  /** Annual inflation: today's forint, the saving's and the withdrawal's indexation (fraction). */
  inflationPct: number;
  /** Target amount in today's forint. */
  targetHuf: number | null;
  /** The date the forecast looks at (YYYY-MM), or "" for `months` from now. */
  targetMonth: string;
}

export const DEFAULT_SETTINGS: ForecastSettings = {
  monthlySavingOverride: null,
  savingGrowth: 0,
  obligations: [],
  annualReturn: { pess: 0.03, real: 0.06, opt: 0.09 },
  returnSource: "manual",
  reinvestTarget: "growth",
  reinvestBondRate: 0.06,
  months: 120,
  expenses: [],
  withdrawal: { enabled: false, start: "", monthlyHuf: 0 },
  mcSigma: 0.15,
  inflationPct: 0.035,
  targetHuf: null,
  targetMonth: "",
};

export function loadForecastSettings(): ForecastSettings {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ForecastSettings> & {
      reinvestBonds?: boolean; // legacy boolean → target
    };
    const reinvestTarget: ReinvestTarget =
      parsed.reinvestTarget ??
      (parsed.reinvestBonds === false ? "cash" : "growth");
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      reinvestTarget,
      returnSource: parsed.returnSource === "outlook" ? "outlook" : "manual",
      annualReturn: {
        ...DEFAULT_SETTINGS.annualReturn,
        ...(parsed.annualReturn ?? {}),
      },
      withdrawal: {
        ...DEFAULT_SETTINGS.withdrawal,
        ...(parsed.withdrawal ?? {}),
      },
      expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
      obligations: Array.isArray(parsed.obligations)
        ? parsed.obligations.filter(
            (o): o is Obligation =>
              !!o && typeof o.id === "string" && Number.isFinite(o.monthlyHuf) && typeof o.endMonth === "string",
          )
        : [],
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * The monthly budget ("havi keret"): the Forecast page's manual override,
 * else the detected recurring saving. The one definition every consumer
 * (Forecast, budget bar, Teendők, bot) uses.
 */
export function monthlyBudgetHuf(
  transactions: Transaction[],
  fx: Record<string, number>,
  now: Date = new Date(),
): number {
  return Math.round(
    loadForecastSettings().monthlySavingOverride ??
      detectRecurringSavings(transactions, fx, now).monthlyHuf,
  );
}

/** Longest horizon the projection runs (months). */
export const MAX_HORIZON = 480;

/** Months to the date the forecast looks at; a missing or past date falls back to `months`. */
export function forecastHorizon(s: Pick<ForecastSettings, "targetMonth" | "months">, now: Date = new Date()): number {
  const n = s.targetMonth ? monthsUntil(s.targetMonth, now) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_HORIZON) : s.months;
}

/** The saving keeps its buying power (inflation) and grows by `aboveInflation` on top. */
export const nominalSavingGrowth = (aboveInflation: number, inflationPct: number): number =>
  (1 + inflationPct) * (1 + aboveInflation) - 1;

/** The engine's inputs from the (effective) settings — the one mapping every caller uses. */
export function assumptionsFrom(
  settings: ForecastSettings,
  monthlySavingHuf: number,
  plan: ForecastPlan | undefined,
  now: Date = new Date(),
): ForecastAssumptions {
  return {
    annualReturn: settings.annualReturn,
    monthlySavingHuf,
    savingGrowth: nominalSavingGrowth(settings.savingGrowth, settings.inflationPct),
    savingSteps: obligationSteps(settings.obligations, now),
    reinvestTarget: settings.reinvestTarget,
    reinvestBondRate: settings.reinvestBondRate,
    months: forecastHorizon(settings, now),
    withdrawal: settings.withdrawal,
    withdrawalIndex: settings.inflationPct,
    plan,
  };
}

/** The held instruments (what planFromGlide needs to tell bonds from the rest). */
export function heldInstruments(summary: PortfolioSummary) {
  return new Map(
    summary.accounts.flatMap((a) => a.holdings.flatMap((h) => (h.instrument ? [[h.instrument.key, h.instrument] as const] : []))),
  );
}

export function saveForecastSettings(s: ForecastSettings) {
  try {
    const json = JSON.stringify(s);
    // Only stamp a real change — a no-op save must not claim "newer" in sync.
    if (localStorage.getItem(STORE_KEY) === json) return;
    localStorage.setItem(STORE_KEY, json);
    touchPref("forecast");
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Forecast snapshots — "előrejelzés vs. valóság". Once a month the page stores
// the nominal projection (median, 10–90% band) for the next months; later months
// compare what was expected with the actual value. Synced like the other
// planning prefs, but merged as a union (see prefs.ts) so two devices never
// wipe each other's history.
// ---------------------------------------------------------------------------

const SNAP_KEY = "pf-forecast-snapshots";
/** How many months ahead each snapshot keeps. */
const SNAP_AHEAD = 24;
/** How many snapshots are kept (oldest dropped). */
const SNAP_KEEP = 36;

export interface ForecastSnapshot {
  /** YYYY-MM the snapshot was taken in. */
  month: string;
  createdAt: string;
  startValueHuf: number;
  /** [YYYY-MM, pess, real, opt] for the following months, nominal HUF. */
  points: [string, number, number, number][];
  /**
   * Deleted by the user (a bad snapshot). Kept as a tombstone, with the
   * `createdAt` of the snapshot it deletes, so the union merge of another
   * device does not bring that snapshot back. A snapshot taken after it (the
   * running month recorded again) beats it.
   */
  dropped?: true;
}

/** What `recordForecastSnapshot` checks before saving (see `snapshotReady`). */
export interface SnapshotGate {
  summary: PortfolioSummary;
  pricesSettled: boolean;
}

/** A miss smaller than this share of the expected value is never "out of band". */
const BAND_TOLERANCE = 0.01;

/**
 * Whether the actual value missed a saved forecast's band. The band only
 * spreads the return scenarios, so a month or two ahead it is a fraction of a
 * percent wide: a miss is flagged only past the band AND by at least 1%.
 */
export function outOfBand(actual: number, p: { pess: number; real: number; opt: number }): boolean {
  if (actual >= p.pess && actual <= p.opt) return false;
  return Math.abs(actual - p.real) >= BAND_TOLERANCE * Math.abs(p.real);
}

/** The snapshots to show and compare: without the deleted ones. */
export const usableForecastSnapshots = (list: ForecastSnapshot[]): ForecastSnapshot[] =>
  list.filter((s) => !s.dropped);

/**
 * Whether this month's snapshot may be taken now. A security without a price
 * yet is valued at cost, which would start the whole saved path too low; so
 * wait for the prices — but only until the first price round has finished
 * (`pricesSettled`), so a security with no quote at all cannot block it.
 */
export function snapshotReady(summary: PortfolioSummary, pricesSettled: boolean): boolean {
  if (pricesSettled) return true;
  return !summary.accounts.some((a) =>
    a.holdings.some(
      (h) => h.quantity > 0 && h.currentPrice == null && !(h.instrument && BOND_TYPES.has(h.instrument.type)),
    ),
  );
}

export function loadForecastSnapshots(): ForecastSnapshot[] {
  try {
    const raw = localStorage.getItem(SNAP_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as ForecastSnapshot[]) : [];
  } catch {
    return [];
  }
}

/**
 * Union by month, ascending. Per month: a deletion removes every snapshot
 * taken up to the one it deleted; of the rest the earlier one wins; the
 * (latest) tombstone is kept beside it. Order-independent, so every device ends
 * up with the same list. The cap counts real snapshots only; tombstones older
 * than the oldest kept one go too.
 */
export function mergeForecastSnapshots(
  a: ForecastSnapshot[] | null | undefined,
  b: ForecastSnapshot[] | null | undefined,
): ForecastSnapshot[] {
  const tombs = new Map<string, ForecastSnapshot>();
  const all: ForecastSnapshot[] = [];
  for (const s of [...(a ?? []), ...(b ?? [])]) {
    if (!s || typeof s.month !== "string") continue;
    all.push(s);
    const t = tombs.get(s.month);
    if (s.dropped && (!t || s.createdAt > t.createdAt)) tombs.set(s.month, s);
  }
  const live = new Map<string, ForecastSnapshot>();
  for (const s of all) {
    if (s.dropped) continue;
    const t = tombs.get(s.month);
    if (t && s.createdAt <= t.createdAt) continue;
    const cur = live.get(s.month);
    if (!cur || s.createdAt < cur.createdAt) live.set(s.month, s);
  }
  const sorted = [...live.values()].sort((x, y) => x.month.localeCompare(y.month));
  const kept = sorted.slice(-SNAP_KEEP);
  // Tombstones go only where the cap cut the snapshots too (every device cuts
  // the same ones). Otherwise each stays — also beside a newer snapshot of its
  // month — since another device may still hold the deleted one.
  const from = sorted.length > SNAP_KEEP ? kept[0].month : "";
  const keptTombs = [...tombs.values()].filter((t) => t.month >= from);
  return [...kept, ...keptTombs].sort((x, y) => x.month.localeCompare(y.month));
}

/**
 * Store this month's snapshot from a NOMINAL deterministic result, unless one
 * already exists for the month or the portfolio is not fully valued yet
 * (`gate`, see `snapshotReady`). A deleted one of the month does not block a
 * new one. Returns true when a snapshot was added.
 */
export function recordForecastSnapshot(
  nominal: ForecastResult,
  gate: SnapshotGate,
  now: Date = new Date(),
): boolean {
  if (!snapshotReady(gate.summary, gate.pricesSettled)) return false;
  const month = monthKey(now.getTime());
  const existing = loadForecastSnapshots();
  if (existing.some((s) => s.month === month && !s.dropped)) return false;
  const snap: ForecastSnapshot = {
    month,
    createdAt: now.toISOString(),
    startValueHuf: Math.round(nominal.startValueHuf),
    points: nominal.points
      .slice(1, SNAP_AHEAD + 1)
      .map((p) => [
        p.month,
        Math.round(p.pess),
        Math.round(p.real),
        Math.round(p.opt),
      ]),
  };
  try {
    localStorage.setItem(
      SNAP_KEY,
      JSON.stringify(mergeForecastSnapshots(existing, [snap])),
    );
    touchPref("forecastSnapshots");
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete a month's snapshot (keeps only a tombstone, see `dropped`). False
 * when there was nothing to delete or the change could not be saved.
 */
export function dropForecastSnapshot(month: string): boolean {
  const existing = loadForecastSnapshots();
  const cur = existing.find((s) => s.month === month && !s.dropped);
  if (!cur) return false;
  const tomb: ForecastSnapshot = { month, createdAt: cur.createdAt, startValueHuf: 0, points: [], dropped: true };
  try {
    localStorage.setItem(SNAP_KEY, JSON.stringify(mergeForecastSnapshots(existing, [tomb])));
    touchPref("forecastSnapshots");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The Forecast page's projection outside the page (AI context + AI tools)
// ---------------------------------------------------------------------------

/** The stored refill goals' withdrawals still ahead (see refillExpensesWith). */
export function storedRefillExpenses(
  summary: PortfolioSummary,
  transactions: Transaction[],
): PlannedExpense[] {
  const bonds = new Set(
    summary.accounts.flatMap((a) =>
      a.holdings.filter((h) => h.instrument && BOND_TYPES.has(h.instrument.type)).map((h) => h.instrumentKey),
    ),
  );
  return refillExpensesWith(loadRefills(), transactions, (k) => bonds.has(k));
}

/**
 * The forecast as the Forecast page, the bot and the AI all show it: saved
 * settings, detected (or overridden) monthly saving, the glide path in force,
 * planned expenses plus `extraExpenses` (the savings-goal deadlines), with
 * optional overrides for what-if questions. `result` is in today's forint
 * (pess / real / opt = 10 / 50 / 90 % of the simulated paths). In "Kilátások
 * alapján" mode the growth return and σ come from `outlook` (the returned
 * `settings` are then the effective ones, `estimate` says where from).
 */
export function projectFromSettings(
  summary: PortfolioSummary,
  transactions: Transaction[],
  fx: Record<string, number>,
  extraExpenses: PlannedExpense[] = [],
  over: Partial<ForecastAssumptions> = {},
  now: Date = new Date(),
  outlook?: OutlookFile | null,
): {
  settings: ForecastSettings;
  assumptions: ForecastAssumptions;
  result: ForecastResult;
  estimate: OutlookReturnEstimate | null;
} {
  const saved = loadForecastSettings();
  const stored = { ...saved, months: forecastHorizon(saved, now) };
  const estimate =
    stored.returnSource === "outlook" ? estimateFromSettings(stored, summary, outlook, now) : null;
  const settings = effectiveForecastSettings(stored, estimate);
  const monthly =
    settings.monthlySavingOverride ??
    detectRecurringSavings(transactions, fx, now).monthlyHuf;
  const plan = planFromGlide(latestConfig(loadGlideVersions()), heldInstruments(summary));
  const assumptions = { ...assumptionsFrom(settings, monthly, plan, now), ...over };
  const nominal = projectMonteCarlo(
    summary,
    assumptions,
    [...settings.expenses, ...extraExpenses, ...storedRefillExpenses(summary, transactions)],
    { sigma: settings.mcSigma },
    now,
  );
  return { settings, assumptions, estimate, result: deflateResult(nominal, settings.inflationPct) };
}
