// Medium-term savings goals backed by specific instruments (typically discount
// T-bills / DKJ bought for a dated goal). Each goal has a target amount and
// date, a set of assigned instruments whose value counts toward it, and an
// optional switch to let incoming bond coupons (up to the date) count too.
// Shows progress and the monthly saving still needed to reach the goal.
// Synced across devices via the cloud snapshot (see prefs.ts).

import type { Account, Instrument, Transaction } from "./model";
import {
  buildFxHistory,
  computePortfolio,
  consolidatedHoldings,
  futureBondCashflows,
  histFxRate,
  toLocalDay,
  type FxHistory,
  type PortfolioSummary,
  type PriceMap,
} from "./portfolio";

/**
 * HUF a trade actually moved: the gross amount at the trade-day conversion
 * rate, not today's FX on the net. A EUR WBIT buy is 109.65 € × the buy-day
 * rate ≈ 40 003 Ft (what left the account), not 108.65 € × today's rate ≈
 * 39 200. For a sell it is the proceeds. Matches the portfolio cost basis and
 * the DCA-goal progress.
 */
function tradeHufAtCost(
  t: Transaction,
  fxHistory: FxHistory,
  fx: Record<string, number>,
): number {
  const amt = Math.abs(t.grossAmount ?? t.netAmount ?? 0);
  return t.currency === "HUF"
    ? amt
    : amt * histFxRate(fxHistory, t.currency, t.date, fx);
}
import {
  effectiveMonth,
  effectiveMonthLabel,
  GOAL_TOLERANCE,
} from "./goals";
import type { Alert } from "./alerts";
import { formatMoney } from "./format";
import { touchPref } from "./prefs";
import type { PlannedExpense } from "./forecast";
import {
  claimsCoupon,
  couponId,
  couponOwner,
  incomeHuf,
  validCouponIds,
  isBondCoupon,
  splitAmongGoals,
} from "./incomeClaims";
import { addDaysIso, txDay } from "./day";
import { paydayOf } from "./monthStarts";
import type { PlannedSale } from "./refillStore";

export interface SavingsGoal {
  id: string;
  name: string;
  /** Target amount in HUF. */
  targetHuf: number;
  /** Target date (ISO YYYY-MM-DD). */
  targetDate: string;
  /** Instruments whose current value counts toward the goal (e.g. DKJ series). */
  instrumentKeys: string[];
  /** If true, future bond coupons arriving on/before the date count too. */
  includeCoupons: boolean;
  /**
   * If true (only meaningful with assigned instruments), raise a monthly alert
   * until an assigned instrument is bought in the current month — the "did I do
   * this month's purchase?" nudge. Uses the same month-boundary rule as the DCA
   * goals (a buy on the last working day counts toward the next month).
   */
  monthlyReminder?: boolean;
  /**
   * The monthly reminder never suggests an assigned instrument that matures
   * within this many days of today's buy (default
   * {@link DEFAULT_MIN_DAYS_TO_MATURITY}) — nor one maturing after the target
   * date. With none left the advice is to hold cash until the date.
   */
  minDaysToMaturity?: number;
  /**
   * Assigned instruments marked by hand as no longer purchasable (e.g. a DKJ
   * series whose sale has closed). They are never suggested for a buy; with
   * none left the goal holds cash — a reserve set aside for it (e.g. on the
   * treasury cash account) then fulfils the month.
   */
  unbuyableKeys?: string[];
  createdAt: string;
  /**
   * Cash set aside for the goal (entered by hand): it counts toward the goal
   * from its date until the target date, like a buy of the goal's instrument.
   * A matured instrument's payout and coupons in the hold-cash window count
   * on their own (see goalCash) — they are not entered here.
   */
  reserves?: CashReserve[];
  /**
   * Specific future bond coupons earmarked for the goal (see couponId:
   * `<instrumentKey>@<schedule day>`). Each is the goal's alone — it counts in
   * the projection until it arrives, then as the goal's cash — and no other
   * goal can pick it or claim it via includeCoupons. A coupon due by the date
   * of ANOTHER goal with includeCoupons is that goal's: it can't be picked,
   * and an earlier pick of it doesn't count (see validCouponIds).
   */
  couponIds?: string[];
  /**
   * YYYY-MM-DD: the monthly setting aside (cash or the goal's instrument)
   * starts in this effective month. Before it no monthly saving is asked; the
   * gap is spread over the months from this one to the target date. Missing =
   * from now.
   */
  saveFrom?: string;
  /**
   * YYYY-MM-DD: the goal was closed by hand (achieved or given up). A closed
   * goal is kept in the list (dimmed, last) but takes no part in any
   * calculation, reminder or plan — see {@link activeGoals}.
   */
  closedAt?: string;
}

/** The goals still being worked on (not closed). */
export function activeGoals(goals: SavingsGoal[]): SavingsGoal[] {
  return goals.filter((g) => !g.closedAt);
}

/** Cash set aside for a savings goal. */
export interface CashReserve {
  id: string;
  amountHuf: number;
  /** YYYY-MM-DD — it counts from this day. */
  date: string;
  /** The account the cash sits on; missing = a bank account / elsewhere. */
  accountId?: string;
  note?: string;
  /**
   * Buys of the goal's instrument already answered (see reserveConflicts):
   * "used the reserve" (it was lowered) or "separate money". Never re-asked.
   */
  settledBuyIds?: string[];
}

export const DEFAULT_MIN_DAYS_TO_MATURITY = 30;

const DAY_MS = 86_400_000;

/** Maturity day (YYYY-MM-DD) of a bond / T-bill, undefined if it has none. */
export function maturityDay(inst: Instrument | undefined): string | undefined {
  const m = inst?.bond?.maturity ?? inst?.maturity;
  // A stored ISO timestamp (UTC) is read back as the LOCAL day — slicing it
  // would give the day before for a local-midnight maturity.
  const ms = dayMsOf(m);
  return Number.isFinite(ms) ? toLocalDay(ms) : undefined;
}

/**
 * Can the series still be bought at all today? Not once it has matured
 * (automatic) or when the user marked it "nem vehető" by hand.
 */
export function buyState(
  inst: Instrument | undefined,
  today: string,
): "buyable" | "matured" | "manual" {
  const mat = maturityDay(inst);
  if (mat && mat <= today) return "matured";
  if (inst?.notBuyable) return "manual";
  return "buyable";
}

/**
 * Can a buy of `inst` today still serve the goal? Never if the series is
 * marked "nem vehető", or the goal marks it no longer purchasable
 * (unbuyableKeys). Not if it matures within N
 * days of the buy (too short to be worth it, or already gone) or after the
 * target date (it would have to be sold early). No maturity (e.g. an ETF): yes.
 */
export function suitableForGoalBuy(
  inst: Instrument | undefined,
  goal: SavingsGoal,
  today: string,
): boolean {
  if (inst?.notBuyable) return false;
  if (inst && goal.unbuyableKeys?.includes(inst.key)) return false;
  const mat = maturityDay(inst);
  if (!mat) return true;
  return maturityFitsGoal(mat, goal, today);
}

export function maturityFitsGoal(maturity: string, goal: SavingsGoal, buyDay: string): boolean {
  const n = Math.max(0, goal.minDaysToMaturity ?? DEFAULT_MIN_DAYS_TO_MATURITY);
  const earliest = toLocalDay(Date.parse(`${buyDay}T12:00:00`) + n * DAY_MS);
  return maturity > earliest && maturity <= goal.targetDate.slice(0, 10);
}

/**
 * The reminder fields of an edited goal. Only an active reminder (with an
 * instrument) writes the minimum days; otherwise the stored N is kept, so
 * switching the reminder off and on again does not reset it to the default.
 */
export function reminderSettings(
  prev: Pick<SavingsGoal, "minDaysToMaturity"> | undefined,
  hasInstruments: boolean,
  reminder: boolean,
  minDays: string,
): Pick<SavingsGoal, "monthlyReminder" | "minDaysToMaturity"> {
  const on = hasInstruments && reminder;
  return {
    monthlyReminder: on ? true : undefined,
    minDaysToMaturity: on ? (minDays !== "" ? Number(minDays) : undefined) : prev?.minDaysToMaturity,
  };
}

const STORE_KEY = "pf-savings";

export function loadSavingsGoals(): SavingsGoal[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavingsGoal[]) : [];
  } catch {
    return [];
  }
}

/** The stored goals without the closed ones — what every calculation uses. */
export function loadActiveSavingsGoals(): SavingsGoal[] {
  return activeGoals(loadSavingsGoals());
}

export function saveSavingsGoals(goals: SavingsGoal[]) {
  try {
    const json = JSON.stringify(goals);
    if (localStorage.getItem(STORE_KEY) === json) return;
    localStorage.setItem(STORE_KEY, json);
    touchPref("savings");
  } catch {
    /* ignore */
  }
}

export interface SavingsProgress {
  goal: SavingsGoal;
  /**
   * Value the assigned instruments contribute to the goal (HUF): face value for
   * bonds maturing by the target date, target-date value otherwise. NOT today's
   * market mark — a goal-backing DKJ is held to maturity.
   */
  assignedValueHuf: number;
  /**
   * Coupons still to arrive on/before the target date that count: the picked
   * ones (couponIds) + with includeCoupons every coupon no goal picked (HUF).
   */
  couponsHuf: number;
  /** Of couponsHuf, the goal's picked coupons still to arrive. */
  pickedCouponsHuf: number;
  /**
   * Projected value on the target date: assigned instruments accreted to that
   * date (a DKJ grows toward par) plus the counted coupons.
   */
  projectedHuf: number;
  targetHuf: number;
  /** assignedValueHuf / target — how full the jar is today (0..1+). */
  progressPct: number;
  /** projectedHuf / target — expected fill on the target date. */
  projectedPct: number;
  /** Shortfall on the target date (0 if already covered). */
  gapHuf: number;
  /**
   * Months to save in, counted from the start of the current effective month:
   * the current month plus the future pay days up to the date. ≥ 0.
   */
  monthsLeft: number;
  daysLeft: number;
  /**
   * This month's quota: the gap as it stood at the START of the current
   * effective month (this month's buys into the goal left out), spread over
   * monthsLeft. Stable through the month — buying doesn't shrink it to the
   * future months' figure. Money taken out of the goal (sold beyond this
   * month's buys) raises it: the remaining months share that gap too.
   */
  monthlyNeededHuf: number;
  /**
   * The monthly saving of the months AFTER the current one: the gap left once
   * this month's remainder is paid, over the later pay days (so an overpaid
   * month lowers it) — or, before a later saving start (savingStartsOn), the
   * gap spread over the months from it. In the last month = monthlyNeededHuf.
   */
  plannedMonthlyHuf: number;
  /** YYYY-MM-DD: the saving start, while it is in a later month (else undefined). */
  savingStartsOn?: string;
  /**
   * How much of an arrived bond coupon the goal can still take (includeCoupons):
   * its actual shortfall on the target date (= gapHuf) — this month's own buys
   * into the goal shrink it too. See incomeFlow.ts.
   */
  couponRoomHuf: number;
  /**
   * HUF put into the goal this effective month (buys less what was sold back of
   * them, plus cash set aside) — what already counts against this month's
   * quota. Never negative: a withdrawal raises the quota instead (monthFlow).
   */
  thisMonthNetHuf: number;
  /** Cash set aside by hand that counts today (see SavingsGoal.reserves). */
  reservedHuf: number;
  /** Money counted automatically: matured payouts + hold-window coupons. */
  autoCashHuf: number;
  /**
   * Of autoCashHuf, what the goal still needs and holds in accounts, by
   * account (a surplus over the target is free money, so it is left out).
   * reservedCashByAccount takes it as set aside.
   */
  heldCashByAccount?: Record<string, number>;
  /** Adjective of the current effective month, e.g. "szeptemberi". */
  monthAdjective: string;
  /** The projection already covers the target. */
  reached: boolean;
  /**
   * What the assigned instruments, cash and PICKED coupons bring beyond the
   * target on its date (0 if none) — free money once the goal is paid. Coupons
   * counted via includeCoupons never make a surplus: the forecast takes only
   * the shortfall from them (see unneededCouponsHuf).
   */
  surplusHuf: number;
  /** Of the includeCoupons ("every free coupon") money, what the goal no longer needs. */
  unneededCouponsHuf: number;
}

export interface SavingsMonthlyStatus {
  goalId: string;
  name: string;
  /** Human label of the current effective month (e.g. "2026. július"). */
  monthLabel: string;
  /**
   * HUF put into the goal this effective month: buys of the assigned
   * instruments (or the same type) less what was sold back of them, plus cash
   * set aside. Never negative (see SavingsProgress.thisMonthNetHuf).
   */
  boughtHuf: number;
  /**
   * This month's quota — the monthly-needed saving computed from the
   * month-start position (see SavingsProgress.monthlyNeededHuf); 0 once the
   * goal is already covered.
   */
  baseNeededHuf: number;
  /**
   * Bond coupons received THIS effective month, if includeCoupons — money the
   * user is expected to reinvest into the goal's instrument this month.
   */
  couponHuf: number;
  /** Total to buy this month = baseNeeded + couponHuf. */
  neededHuf: number;
  /** Still missing this month (max 0, needed − bought). */
  missingHuf: number;
  /** True once this month's purchases reach the needed amount (or none needed). */
  done: boolean;
  /** Names of the assigned instruments a buy can still go into (for display). */
  instrumentNames: string;
  /**
   * No assigned instrument can take a buy any more (each matures within N days
   * or after the target date): the advice is to hold the money in cash until
   * the target date, so no buy reminder is raised.
   */
  holdCash: boolean;
  /** The goal's N (see SavingsGoal.minDaysToMaturity). */
  minDays: number;
  /**
   * What this month's SAVING still owes the goal: the quota not yet bought.
   * This month's buys cover the goal's coupon share first (that money already
   * arrived — it is not part of the monthly saving), the rest counts against
   * the quota. The monthly plan, the goal card and the reminder all use it;
   * missingHuf = planHuf + the coupon share not yet reinvested.
   */
  planHuf: number;
  /**
   * The instrument this month's buy should go into: of the buyable ones, the
   * one maturing latest by the target date (an undated one if none is dated).
   * Undefined when the money is to be held in cash.
   */
  buyKey?: string;
  /** Account of the goal's latest reserve with one (where the cash is kept). */
  reserveAccountId?: string;
  /**
   * The monthly setting aside starts in a later month (saveFrom) and nothing
   * is asked this month — no coupon to reinvest, nothing bought. Not a to-do,
   * not a "done" one either: the plan and the Alerts page leave it out.
   */
  notStarted: boolean;
  /** The goal's assigned instruments (where held cash waits without a reserve account). */
  assignedKeys: string[];
  /** Why the assigned instruments can't take this month's buy (hold cash). */
  holdReason?: string;
}

/**
 * This month's state of EVERY savings goal (see savingsMonthlyStatus for the
 * reminder subset). The required amount is the goal's monthly-needed saving
 * (gap ÷ months left), recomputed live — not a snapshot. A buy counts if it is
 * an assigned instrument OR the SAME TYPE as an assigned one, so a fresh DKJ
 * series (new ISIN) counts without re-assigning it. The month boundary follows
 * the DCA-goal rule (a buy on the month's last working day counts toward the
 * next month). A goal with no instrument (or none still buyable) holds cash.
 */
export function savingsMonthStates(
  goals: SavingsGoal[],
  accounts: Account[],
  transactions: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  now: Date = new Date(),
  /** Sales not in the ledger yet (see computeSavingsProgress). */
  sales?: PlannedSale[],
): SavingsMonthlyStatus[] {
  const eff = effectiveMonth(now);
  const monthLabel = effectiveMonthLabel(now);
  const progressByGoal = new Map(
    computeSavingsProgress(
      goals,
      accounts,
      transactions,
      instruments,
      prices,
      fx,
      now,
      sales,
    ).map((p) => [p.goal.id, p]),
  );
  // This month's bond coupons, split among the goals that claim them.
  const couponShares = new Map<string, number>();
  const room = new Map(
    [...progressByGoal.values()].map((p) => [p.goal.id, p.couponRoomHuf]),
  );
  const monthCoupons = transactions
    .filter(
      (t) =>
        isBondCoupon(t, instruments) &&
        inEffectiveMonth(t, eff) &&
        // A picked coupon is its goal's cash already — not shared out.
        !couponOwner(goals, t.instrumentKey, toLocalDay(dayMsOf(t.date))),
    )
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const t of monthCoupons) {
    const day = txDay(t.date);
    const shares = splitAmongGoals(
      incomeHuf(t, fx),
      [...progressByGoal.values()]
        // A hold-window coupon counts for the goal on its own — nothing to
        // reinvest or set aside for it.
        .filter((p) => claimsCoupon(p, day) && !inHoldWindow(p.goal, day, instruments))
        .map((p) => ({ goalId: p.goal.id, capHuf: room.get(p.goal.id) ?? 0 })),
    );
    for (const [id, x] of shares) {
      couponShares.set(id, (couponShares.get(id) ?? 0) + x);
      room.set(id, (room.get(id) ?? 0) - x);
    }
  }
  const out: SavingsMonthlyStatus[] = [];
  for (const g of goals) {
    // Buys of the goal's instruments + cash set aside for it this month.
    const p = progressByGoal.get(g.id);
    const boughtHuf = p?.thisMonthNetHuf ?? 0;
    const baseNeededHuf = !p || p.reached ? 0 : Math.max(0, p.monthlyNeededHuf);
    // Coupons received THIS effective month — if the goal earmarks coupons
    // (includeCoupons), the user is expected to reinvest them into the goal's
    // instrument, so they add to what must be bought this month.
    // Only the goal's SHARE of them (see income.ts): none once the goal is
    // past its date or needs nothing more, split with other claiming goals.
    const couponHuf = couponShares.get(g.id) ?? 0;
    const neededHuf = baseNeededHuf + couponHuf;
    const today = toLocalDay(now.getTime());
    const buyable = g.instrumentKeys.filter((k) =>
      suitableForGoalBuy(instruments.get(k), g, today),
    );
    const holdCash = buyable.length === 0;
    const dated = buyable
      .map((k) => ({ k, m: maturityDay(instruments.get(k)) }))
      .filter((x): x is { k: string; m: string } => !!x.m)
      .sort((a, b) => b.m.localeCompare(a.m));
    const buyKey = holdCash ? undefined : (dated[0]?.k ?? buyable[0]);
    const planHuf = Math.max(
      0,
      baseNeededHuf - Math.max(0, boughtHuf - couponHuf),
    );
    // Met once this month's purchases (or, with nothing left to buy, the cash
    // set aside) reach (1 − tolerance) × needed, so rounding / FX drift
    // doesn't leave it a few hundred Ft "short".
    const done =
      neededHuf <= 0 ||
      boughtHuf >= neededHuf * (1 - GOAL_TOLERANCE);
    out.push({
      goalId: g.id,
      name: g.name,
      monthLabel,
      boughtHuf,
      baseNeededHuf,
      couponHuf,
      neededHuf,
      missingHuf: Math.max(0, neededHuf - boughtHuf),
      done,
      instrumentNames: buyable
        .map((k) => instruments.get(k)?.name ?? k)
        .join(", "),
      holdCash,
      minDays: Math.max(0, g.minDaysToMaturity ?? DEFAULT_MIN_DAYS_TO_MATURITY),
      planHuf,
      buyKey,
      reserveAccountId: [...(g.reserves ?? [])]
        .filter((r) => r.accountId && r.amountHuf > 0)
        .sort((a, b) => b.date.localeCompare(a.date))[0]?.accountId,
      notStarted: !!p?.savingStartsOn && neededHuf <= 0 && Math.abs(boughtHuf) < 1,
      assignedKeys: g.instrumentKeys,
      holdReason: holdCash ? holdReasonText(g, instruments, today) : undefined,
    });
  }
  return out;
}

/**
 * The reminder subset of {@link savingsMonthStates}: goals that opted in
 * (monthlyReminder) and have ≥1 assigned instrument.
 */
export function savingsMonthlyStatus(
  goals: SavingsGoal[],
  accounts: Account[],
  transactions: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  now: Date = new Date(),
  /** Sales not in the ledger yet (see computeSavingsProgress). */
  sales?: PlannedSale[],
): SavingsMonthlyStatus[] {
  const on = new Set(
    goals
      .filter((g) => g.monthlyReminder && g.instrumentKeys.length > 0)
      .map((g) => g.id),
  );
  return savingsMonthStates(
    goals,
    accounts,
    transactions,
    instruments,
    prices,
    fx,
    now,
    sales,
  ).filter((s) => on.has(s.goalId));
}

/**
 * Why none of the goal's instruments can take a buy today, per instrument:
 * "DKJ 270305: a céldátum (2026-11-20) után jár le (2027-03-05)".
 */
function holdReasonText(
  goal: SavingsGoal,
  instruments: Map<string, Instrument>,
  today: string,
): string | undefined {
  const n = Math.max(0, goal.minDaysToMaturity ?? DEFAULT_MIN_DAYS_TO_MATURITY);
  const target = goal.targetDate.slice(0, 10);
  const parts = goal.instrumentKeys.map((k) => {
    const inst = instruments.get(k);
    const name = inst?.name ?? k;
    if (goal.unbuyableKeys?.includes(k)) return `${name}: már nem vásárolható`;
    const mat = maturityDay(inst);
    if (mat && mat <= today) return `${name}: már lejárt (${mat})`;
    if (inst?.notBuyable) return `${name}: nem vehetőnek jelölve`;
    if (!mat) return `${name}: nem vehető`;
    if (mat > target) return `${name}: a céldátum (${target}) után jár le (${mat})`;
    return `${name}: ${n} napon belül lejár (${mat})`;
  });
  return parts.length ? parts.join("; ") : undefined;
}

/** Why the goal's money waits in cash (the per-instrument reason if known). */
function holdWhy(s: SavingsMonthlyStatus): string {
  return (
    s.holdReason ??
    `a hozzárendelt eszközök nem vehetők, vagy a vétel után ${s.minDays} napon belül, illetve a céldátum után járnak le`
  );
}

/** The "hold it in cash" advice line for a goal with nothing left to buy. */
export function holdCashAdvice(s: SavingsMonthlyStatus): string {
  const why = holdWhy(s);
  if (s.missingHuf > 0)
    return `${s.monthLabel}: tartsd készpénzben a céldátumig — ${formatMoney(s.missingHuf)} (${why}).`;
  if (s.boughtHuf >= 1)
    return `${s.monthLabel}: e havi rész félretéve (${formatMoney(s.boughtHuf)}) ✓ — a pénz készpénzben várja a céldátumot.`;
  return `${s.monthLabel}: nincs vételi teendő — ${why}, a pénz készpénzben várja a céldátumot.`;
}

/**
 * Alerts for the monthly required amount not yet reached. Met ones show as a
 * green "Rendben" on the Alerts page instead. The month key in the id resets
 * the alert each month.
 */
export function savingsGoalAlerts(
  goals: SavingsGoal[],
  accounts: Account[],
  transactions: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  now: Date = new Date(),
  /** Sales not in the ledger yet (see computeSavingsProgress). */
  sales?: PlannedSale[],
): Alert[] {
  const eff = effectiveMonth(now);
  const curKey = `${eff.year}-${eff.month0}`;
  return savingsMonthlyStatus(
    goals,
    accounts,
    transactions,
    instruments,
    prices,
    fx,
    now,
    sales,
  )
    .filter((s) => !s.done)
    .map((s) => {
      // The same split as the monthly plan: the saving's part + the coupon
      // share not yet reinvested (missing = plan + that).
      const couponLeft = s.missingHuf - s.planHuf;
      const couponNote =
        couponLeft > 1
          ? ` Ebből ${formatMoney(s.planHuf)} a havi megtakarításból (Havi terv), ${formatMoney(couponLeft)} a beérkezett kamat újrabefektetése.`
          : "";
      if (s.holdCash)
        return {
          id: `savings-goal:${s.goalId}:${curKey}`,
          severity: "medium" as const,
          title: `Havi félretétel – ${s.name}`,
          detail: `${s.monthLabel}: ${formatMoney(s.boughtHuf)} / ${formatMoney(s.neededHuf)} — még ${formatMoney(s.missingHuf)}-ot tegyél félre készpénzben, és rögzítsd a célnál félretételként (${holdWhy(s)}).`,
          to: "/goals",
          actionLabel: "Célok",
        };
      return {
        id: `savings-goal:${s.goalId}:${curKey}`,
        severity: "medium" as const,
        title: `Havi vásárlás – ${s.name}`,
        detail: `${s.monthLabel}: ${formatMoney(s.boughtHuf)} / ${formatMoney(s.neededHuf)} — még ${formatMoney(s.missingHuf)} kell a célhoz rendelt eszközből (${s.instrumentNames}).${couponNote}`,
        to: "/goals",
        actionLabel: "Célok",
      };
    });
}

/**
 * How many FUTURE pay days fall on or before the target date.
 *
 * Pay day = the LAST WORKING DAY of a calendar month, or the day chosen in
 * PocketPilot (the same date that, by
 * the app-wide month rule, already counts toward the NEXT month). Counting
 * calendar month boundaries (the 1st) instead over-counts near a month's end:
 * on 31 Aug (August's last working day, i.e. September's pay day, already
 * received) a 1 Nov target has only the 30 Sep and 30 Oct pay days ahead — 2,
 * not the 3 that Sep 1 / Oct 1 / Nov 1 would suggest. Dividing the remaining
 * days by an average month length is just as wrong the other way: 22 July →
 * 2 November is 103 days ≈ 3.4 "months", yet 4 pay days still arrive.
 *
 * The CURRENT effective month's pay day is already in the past (it is what put
 * the money in the account), so it is added separately — see
 * computeSavingsProgress, which counts the current month in.
 */
function paydaysUntil(now: Date, targetMs: number): number {
  return paydayList(now, targetMs).length;
}

/** The future pay days (YYYY-MM-DD) on or before the target — see paydaysUntil. */
export function paydayList(now: Date, targetMs: number): string[] {
  if (!Number.isFinite(targetMs)) return [];
  const nowMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    12,
  ).getTime();
  const days: string[] = [];
  let y = now.getFullYear();
  // From the previous month: a chosen payday may fall early in the next one.
  let m = now.getMonth() - 1;
  // Walk forward month by month; stop at the first pay day past the target.
  for (let guard = 0; guard < 1200; guard++) {
    const pay = paydayOf(y, m).getTime();
    if (pay > targetMs) break;
    if (pay > nowMs) days.push(toLocalDay(pay));
    if (++m > 11) {
      m = 0;
      y++;
    }
  }
  return days;
}

/** Buy/sell of one of the goal's instruments, or the same type as one (so a
 * fresh DKJ series counts without re-assigning it). */
function goalTradeMatcher(
  goal: SavingsGoal,
  instruments: Map<string, Instrument>,
): (t: Transaction) => boolean {
  const keys = new Set(goal.instrumentKeys);
  const types = new Set(
    goal.instrumentKeys
      .map((k) => instruments.get(k)?.type)
      .filter((x): x is Instrument["type"] => !!x),
  );
  return (t) => {
    if ((t.type !== "buy" && t.type !== "sell") || !t.instrumentKey)
      return false;
    const inst = instruments.get(t.instrumentKey);
    return keys.has(t.instrumentKey) || (!!inst && types.has(inst.type));
  };
}

/** The transaction falls in the given effective month (DCA month rule). */
function inEffectiveMonth(
  t: Transaction,
  eff: { year: number; month0: number },
): boolean {
  const d = new Date(t.date);
  if (Number.isNaN(d.getTime())) return false;
  const em = effectiveMonth(d);
  return em.year === eff.year && em.month0 === eff.month0;
}

/** Money put back into a goal this many days after a sale refills the sale: a swap, not a new saving. */
const SWAP_DAYS = 7;

/**
 * What went into a goal in the CURRENT effective month, and what was taken out
 * of the money it already had. Day by day: a sale first undoes the month's
 * earlier buys, and only what it takes beyond them is a withdrawal. A buy first
 * refills the withdrawals of the last SWAP_DAYS days (another series bought, or
 * the price set aside, a few days after the sale), the rest is saving. A
 * withdrawal is not a negative saving: it raises the gap, which the remaining
 * months share (see monthlyNeededHuf). Cash set aside by hand counts like a buy.
 * `assignedOnly` leaves out the same-type series not assigned to the goal: they
 * count as this month's saving, but are not in the goal's value.
 */
function monthFlow(
  goal: SavingsGoal,
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
  now: Date,
  assignedOnly = false,
): { savedHuf: number; withdrawnHuf: number } {
  const byDay = new Map<string, number>();
  const add = (day: string, huf: number) => byDay.set(day, (byDay.get(day) ?? 0) + huf);
  const eff = effectiveMonth(now);
  if (goal.instrumentKeys.length > 0) {
    const fxHistory = buildFxHistory(txs);
    const isTrade = goalTradeMatcher(goal, instruments);
    for (const t of txs) {
      if (!isTrade(t) || !inEffectiveMonth(t, eff)) continue;
      if (assignedOnly && !goal.instrumentKeys.includes(t.instrumentKey!)) continue;
      const huf = tradeHufAtCost(t, fxHistory, fx);
      add(txDay(t.date), t.type === "buy" ? huf : -huf);
    }
  }
  for (const r of reservesThisMonth(goal, now)) add(r.date, r.amountHuf);
  let savedHuf = 0;
  const taken: { day: string; huf: number }[] = [];
  for (const [day, huf] of [...byDay].sort(([x], [y]) => x.localeCompare(y))) {
    let left = huf;
    if (left > 0)
      for (const w of taken) {
        if (addDaysIso(w.day, SWAP_DAYS) < day) continue;
        const back = Math.min(w.huf, left);
        w.huf -= back;
        left -= back;
      }
    savedHuf += left;
    if (savedHuf < 0) {
      taken.push({ day, huf: -savedHuf });
      savedHuf = 0;
    }
  }
  return { savedHuf, withdrawnHuf: taken.reduce((a, w) => a + w.huf, 0) };
}

function parseDateMs(iso: string): number {
  const m = iso.slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], 12).getTime() : NaN;
}

const BOND_TYPES = new Set(["gov_bond", "tbill"]);

/** Local-noon ms for a stored date — bare `YYYY-MM-DD` or a full ISO instant. */
function dayMsOf(s: string | undefined): number {
  if (!s) return NaN;
  if (!s.includes("T")) return parseDateMs(s);
  const d = new Date(s);
  return Number.isNaN(d.getTime())
    ? NaN
    : new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12).getTime();
}

/**
 * Value of the goal's assigned instruments, counted the way the goal actually
 * realises them. A DKJ bought for a dated goal is held to maturity, so today's
 * discounted mark is the wrong number:
 *   - matures on/before the target date → its FACE value; that is the amount
 *     that lands in the account, and it is already locked in,
 *   - matures after the target date → its value ON the target date (a discount
 *     bill has only pulled part-way to par by then).
 * Non-bond instruments keep their target-date market value.
 */
function assignedValue(
  summaryNow: PortfolioSummary,
  summaryAtTarget: PortfolioSummary,
  keys: Set<string>,
  targetMs: number,
): number {
  const atTarget = new Map(
    consolidatedHoldings(summaryAtTarget).map((h) => [h.instrumentKey, h]),
  );
  let sum = 0;
  for (const h of consolidatedHoldings(summaryNow)) {
    if (!keys.has(h.instrumentKey)) continue;
    const inst = h.instrument;
    const matMs = dayMsOf(inst?.bond?.maturity ?? inst?.maturity);
    const maturesByTarget =
      !!inst &&
      BOND_TYPES.has(inst.type) &&
      Number.isFinite(matMs) &&
      Number.isFinite(targetMs) &&
      matMs <= targetMs;
    // Bonds carry their HUF face value as `quantity`.
    sum += maturesByTarget
      ? h.quantity
      : (atTarget.get(h.instrumentKey)?.marketValueHuf ?? h.marketValueHuf);
  }
  return sum;
}

/**
 * Account id → cash set aside on it for goals still ahead: not free cash, so
 * the glide path doesn't suggest investing it and it raises no idle-cash
 * alert. Past a goal's date its reserves no longer hold the cash. With the
 * ledger (`txs`), the credited coupons a goal picked (couponIds) are held
 * on their account too. With `withinDays`, only the goals due within that
 * many days of `day` count — the idle-cash alert uses it: money parked for a
 * far-off goal is still idle (it could sit in a DKJ until then). With the
 * goals' `progress`, the cash they hold without a pick (a matured payout,
 * hold-window coupons) counts too, minus what they no longer need.
 */
export function reservedCashByAccount(
  goals: SavingsGoal[],
  day: string,
  txs: Transaction[] = [],
  fx: Record<string, number> = {},
  withinDays?: number,
  progress?: SavingsProgress[],
): Map<string, number> {
  const out = new Map<string, number>();
  const add = (acc: string, huf: number) => out.set(acc, (out.get(acc) ?? 0) + huf);
  const last =
    withinDays === undefined
      ? undefined
      : toLocalDay(Date.parse(`${day}T12:00:00`) + Math.max(0, withinDays) * DAY_MS);
  const ahead = goals.filter((g) => {
    const target = g.targetDate.slice(0, 10);
    return target >= day && (last === undefined || target <= last);
  });
  for (const g of ahead)
    for (const r of reservesOn(g, day)) if (r.accountId) add(r.accountId, r.amountHuf);
  if (ahead.some((g) => g.couponIds?.length))
    for (const t of txs) {
      if (t.type !== "interest" || t.internal) continue;
      const d = toLocalDay(dayMsOf(t.date));
      const owner = d <= day ? couponOwner(goals, t.instrumentKey, d) : undefined;
      if (owner && ahead.includes(owner)) add(t.accountId, incomeHuf(t, fx));
    }
  // With the goals' progress: the matured payout and hold-window coupons the
  // goal still needs (heldCashByAccount) wait in the account too.
  for (const p of progress ?? [])
    if (ahead.some((g) => g.id === p.goal.id))
      for (const [acc, huf] of Object.entries(p.heldCashByAccount ?? {})) if (huf > 0) add(acc, huf);
  return out;
}

/**
 * An account's cash per currency minus the part set aside (HUF first, then
 * the other currencies at today's rate). Native amounts.
 */
export function freeCashOf(
  cash: Record<string, number>,
  reservedHuf: number,
  fx: Record<string, number>,
): Record<string, number> {
  const out = { ...cash };
  let left = Math.max(0, reservedHuf);
  const ccys = Object.keys(out).sort((a, b) => (a === "HUF" ? -1 : b === "HUF" ? 1 : 0));
  for (const ccy of ccys) {
    if (left <= 0) break;
    const rate = ccy === "HUF" ? 1 : (fx[ccy] ?? 0);
    if (!(rate > 0) || out[ccy] <= 0) continue;
    const take = Math.min(out[ccy] * rate, left);
    out[ccy] -= take / rate;
    left -= take;
  }
  return out;
}

/** The goal's reserves counting on `day`: dated by then and by the target date. */
function reservesOn(goal: SavingsGoal, day: string): CashReserve[] {
  const target = goal.targetDate.slice(0, 10);
  return (goal.reserves ?? []).filter((r) => r.date <= day && r.date <= target && r.amountHuf > 0);
}

const sumHuf = (rs: CashReserve[]) => rs.reduce((a, r) => a + r.amountHuf, 0);

/** Of those, the ones set aside in the effective month of `now`. */
function reservesThisMonth(goal: SavingsGoal, now: Date): CashReserve[] {
  const eff = effectiveMonth(now);
  return reservesOn(goal, toLocalDay(now.getTime())).filter((r) =>
    inEffectiveMonth({ date: `${r.date}T12:00:00` } as Transaction, eff),
  );
}

/** A coupon on `day` falls in the goal's hold-cash window (it counts on its own). */
function inHoldWindow(
  goal: SavingsGoal,
  day: string,
  instruments: Map<string, Instrument>,
): boolean {
  if (!goal.includeCoupons) return false;
  const from = holdCashFrom(goal, instruments);
  return !!from && day >= from && day <= goal.targetDate.slice(0, 10);
}

/**
 * First day of the goal's "hold cash" window: from then on none of its
 * instruments can still be bought for it (each matures within minDays, or
 * after the target date), so money for the goal waits in cash. Undefined when
 * an instrument without a maturity (e.g. an ETF) keeps it buyable for good.
 */
function holdCashFrom(
  goal: SavingsGoal,
  instruments: Map<string, Instrument>,
): string | undefined {
  const created = txDay(goal.createdAt);
  const target = goal.targetDate.slice(0, 10);
  const n = Math.max(0, goal.minDaysToMaturity ?? DEFAULT_MIN_DAYS_TO_MATURITY);
  let last = "";
  for (const k of goal.instrumentKeys) {
    const inst = instruments.get(k);
    // A series marked "nem vehető" by hand (like the goal's unbuyableKeys)
    // keeps its maturity-based window: the flag carries no date, so treating
    // it as "never buyable" would open the window at the goal's creation and
    // hand the goal every coupon since then — the month's set-aside to-do
    // vanished and the goal showed more money than it has.
    const mat = maturityDay(inst);
    if (!mat) return undefined;
    if (mat > target) continue; // never buyable for the goal
    // Buyable while mat > today + n days → not any more from mat − n.
    const stop = toLocalDay(dayMsOf(mat) - n * DAY_MS);
    if (stop > last) last = stop;
  }
  return last > created ? last : created;
}

interface GoalCash {
  cashHuf: number;
  coupons: { day: string; huf: number }[];
  /**
   * The part of cashHuf that sits in an account without being picked (couponIds,
   * which reservedCashByAccount holds on its own): the matured payout and the
   * hold-window coupons, by account.
   */
  heldByAccount: Record<string, number>;
}

/**
 * Money that is already the goal's although it is not in a security:
 *  - the payout of its instruments that matured by the target date (the DKJ
 *    bought for the goal pays its face into the account — still the goal's),
 *  - bond coupons credited inside its hold-cash window (includeCoupons): there
 *    is nothing to reinvest them in, so they wait in cash like the payout,
 *  - the coupons it picked (couponIds), once credited — whole, never split.
 * Without this, the goal "lost" that money the day it arrived: a coupon fell
 * out of the projection, a matured DKJ took the goal to 0 %. Coupons are
 * split among the goals claiming them, like the monthly status does.
 */
function goalCash(
  goals: SavingsGoal[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
): Map<string, GoalCash> {
  const out = new Map<string, GoalCash>(
    goals.map((g) => [g.id, { cashHuf: 0, coupons: [], heldByAccount: {} }]),
  );
  const hold = (id: string, accountId: string, huf: number) => {
    const o = out.get(id)!;
    o.heldByAccount[accountId] = (o.heldByAccount[accountId] ?? 0) + huf;
  };
  for (const g of goals) {
    const keys = new Set(g.instrumentKeys);
    const created = txDay(g.createdAt);
    const target = g.targetDate.slice(0, 10);
    for (const t of txs) {
      if (t.type !== "redemption" || !t.instrumentKey || !keys.has(t.instrumentKey)) continue;
      const day = toLocalDay(dayMsOf(t.date));
      if (day < created || day > target) continue;
      out.get(g.id)!.cashHuf += incomeHuf(t, fx);
      hold(g.id, t.accountId, incomeHuf(t, fx));
    }
  }
  const windows = goals
    .filter((g) => g.includeCoupons)
    .map((g) => ({ g, from: holdCashFrom(g, instruments), to: g.targetDate.slice(0, 10) }))
    .filter((w): w is { g: SavingsGoal; from: string; to: string } => !!w.from);
  const used = new Map<string, number>();
  const coupons = txs
    .filter((t) => isBondCoupon(t, instruments))
    .map((t) => ({ t, day: toLocalDay(dayMsOf(t.date)) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  for (const { t, day } of coupons) {
    const owner = couponOwner(goals, t.instrumentKey, day);
    if (owner) {
      out.get(owner.id)!.cashHuf += incomeHuf(t, fx);
      continue;
    }
    const claim = windows.filter((w) => day >= w.from && day <= w.to);
    if (claim.length === 0) continue;
    const shares = splitAmongGoals(
      incomeHuf(t, fx),
      claim.map((w) => ({
        goalId: w.g.id,
        capHuf: Math.max(0, w.g.targetHuf - (used.get(w.g.id) ?? 0)),
      })),
    );
    for (const [id, huf] of shares) {
      used.set(id, (used.get(id) ?? 0) + huf);
      const o = out.get(id)!;
      o.cashHuf += huf;
      o.coupons.push({ day, huf });
      hold(id, t.accountId, huf);
    }
  }
  return out;
}

/**
 * Progress for each goal: assigned value today, the value projected to the
 * target date (bond accretion + optional coupons), and the monthly saving still
 * needed. Recomputes the portfolio at each distinct target date so a DKJ's
 * pull-to-par by the date is reflected.
 */
export function computeSavingsProgress(
  goals: SavingsGoal[],
  accounts: Account[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  now: Date = new Date(),
  /** Sales not in the ledger yet (refill withdrawals); default: the stored ones. */
  sales?: PlannedSale[],
): SavingsProgress[] {
  const nowMs = now.getTime();
  const summaryNow = computePortfolio(
    accounts,
    txs,
    instruments,
    prices,
    fx,
    now,
  );
  // Already-credited coupons are excluded: that money is now cash (or already
  // reinvested into an assigned instrument), so counting it as a future inflow
  // too would inflate the projection right before every coupon date.
  const coupons = futureBondCashflows(summaryNow, now, txs, sales).filter(
    (c) => c.kind === "coupon",
  );
  const cashByGoal = goalCash(goals, txs, instruments, fx);
  const pickedAll = new Set(goals.flatMap((g) => validCouponIds(goals, g)));
  const idOf = (c: (typeof coupons)[number]) =>
    c.instrumentKey ? couponId(c.instrumentKey, c.date) : "";
  const summaryAtCache = new Map<string, PortfolioSummary>();
  const summaryAt = (dateMs: number): PortfolioSummary => {
    const key = String(dateMs);
    let s = summaryAtCache.get(key);
    if (!s) {
      s = computePortfolio(
        accounts,
        txs,
        instruments,
        prices,
        fx,
        new Date(dateMs),
      );
      summaryAtCache.set(key, s);
    }
    return s;
  };

  return goals.map((goal) => {
    const keys = new Set(goal.instrumentKeys);
    const dateMs = parseDateMs(goal.targetDate);
    const future = Number.isFinite(dateMs) && dateMs > nowMs;
    const targetMs = future ? dateMs : nowMs;

    // Face value for bonds that mature by the target date, target-date value for
    // everything else — see assignedValue. Today's discounted mark never applies:
    // a DKJ held for a dated goal is realised at par, not sold at market.
    // Plus the money already the goal's in cash (a matured instrument's
    // payout, coupons credited in the hold-cash window) — see goalCash.
    const cash = cashByGoal.get(goal.id)!;
    // …and the cash set aside by hand (this month's part counts as this
    // month's saving, like a buy — see assignedStart).
    const reservedHuf = sumHuf(reservesOn(goal, toLocalDay(nowMs)));
    const reservedNowMonth = sumHuf(reservesThisMonth(goal, now));
    const assignedValueHuf =
      assignedValue(summaryNow, future ? summaryAt(dateMs) : summaryNow, keys, targetMs) +
      cash.cashHuf +
      reservedHuf;
    const assignedAtDate = assignedValueHuf;

    // Coupons still ahead by the date: the ones this goal picked, plus — if it
    // earmarks every coupon — those no goal picked.
    const picked = new Set(validCouponIds(goals, goal));
    const byDate = coupons.filter((c) => parseDateMs(c.date) <= (future ? dateMs : nowMs));
    const pickedCouponsHuf = byDate
      .filter((c) => picked.has(idOf(c)))
      .reduce((s, c) => s + c.amountHuf, 0);
    const couponsHuf =
      pickedCouponsHuf +
      (goal.includeCoupons
        ? byDate.filter((c) => !pickedAll.has(idOf(c))).reduce((s, c) => s + c.amountHuf, 0)
        : 0);

    const projectedHuf = assignedAtDate + couponsHuf;
    const targetHuf = goal.targetHuf;
    const gapHuf = Math.max(0, targetHuf - projectedHuf);
    // Beyond the target without the "every free coupon" money (see SavingsProgress.surplusHuf).
    const surplusHuf = Math.max(0, assignedAtDate + pickedCouponsHuf - targetHuf);
    const daysLeft = future ? Math.round((dateMs - nowMs) / 86_400_000) : 0;

    // Quota from the month-start position: replay the portfolio without this
    // effective month's trades into the goal, and spread that gap over the
    // current month + the pay days still ahead.
    const isTrade = goalTradeMatcher(goal, instruments);
    const eff = effectiveMonth(now);
    const startTxs = txs.filter(
      (t) => !(isTrade(t) && inEffectiveMonth(t, eff)),
    );
    let assignedStart = assignedValueHuf - reservedNowMonth;
    if (startTxs.length !== txs.length) {
      const nowStart = computePortfolio(
        accounts,
        startTxs,
        instruments,
        prices,
        fx,
        now,
      );
      const atStart = future
        ? computePortfolio(
            accounts,
            startTxs,
            instruments,
            prices,
            fx,
            new Date(dateMs),
          )
        : nowStart;
      assignedStart =
        assignedValue(nowStart, atStart, keys, targetMs) + cash.cashHuf + reservedHuf - reservedNowMonth;
    }
    // Coupons credited THIS effective month were still ahead at its start —
    // counting them as projected there keeps a just-arrived coupon from also
    // swelling the gap that is spread over the months (the monthly status
    // adds the goal's share of them on top, as money to reinvest). Those in
    // the hold-cash window are already in the goal's cash (assignedStart).
    const holdFrom = goal.includeCoupons ? holdCashFrom(goal, instruments) : undefined;
    const creditedThisMonth = goal.includeCoupons
      ? txs
          .filter(
            (t) =>
              isBondCoupon(t, instruments) &&
              inEffectiveMonth(t, eff) &&
              txDay(t.date) <= goal.targetDate &&
              !(holdFrom && toLocalDay(dayMsOf(t.date)) >= holdFrom) &&
              // A picked coupon is its goal's cash (assignedStart) already.
              !couponOwner(goals, t.instrumentKey, toLocalDay(dayMsOf(t.date))),
          )
          .reduce((s, t) => s + incomeHuf(t, fx), 0)
      : 0;
    // This month's hold-window coupons, still to be distributed: the room for
    // them is the shortfall WITHOUT them (they are counted in the cash above).
    const holdThisMonth = cash.coupons
      .filter((c) => inEffectiveMonth({ date: `${c.day}T12:00:00` } as Transaction, eff))
      .reduce((s, c) => s + c.huf, 0);
    // Money taken out of the goal this month (more sold than bought) is a gap
    // the remaining months have to fill, this one included: valued like the
    // position itself (what is missing now, this month's savings left out).
    const flow = monthFlow(goal, txs, instruments, fx, now);
    const own = monthFlow(goal, txs, instruments, fx, now, true);
    const takenOutHuf =
      own.withdrawnHuf > 0 ? Math.max(0, assignedStart - (assignedValueHuf - own.savedHuf)) : 0;
    const gapAtMonthStart = Math.max(
      0,
      targetHuf - (assignedStart - takenOutHuf + couponsHuf + creditedThisMonth),
    );
    // Room for newly arrived coupons: the actual shortfall, this month's own
    // buys into the goal included (hold-window coupons being distributed
    // don't shrink their own room).
    const couponRoomHuf = gapHuf + holdThisMonth;
    const monthsLeft = future ? paydaysUntil(now, dateMs) + 1 : 0;
    // A later saving start (saveFrom): nothing is asked before its effective
    // month; then the gap is spread over the months from it to the date.
    const fromMs = goal.saveFrom ? parseDateMs(goal.saveFrom) : NaN;
    const fromEff = Number.isFinite(fromMs) ? effectiveMonth(new Date(fromMs)) : undefined;
    const notYet =
      future &&
      !!fromEff &&
      fromEff.year * 12 + fromEff.month0 > eff.year * 12 + eff.month0;
    const monthlyNeededHuf = notYet
      ? 0
      : monthsLeft > 0
        ? gapAtMonthStart / monthsLeft
        : gapHuf;
    const thisMonthNetHuf = flow.savedHuf;
    // The months AFTER this one: what is still missing once this month's own
    // remainder is paid, over the later pay days. An overpaid month (or a part-
    // paid one) is thus reflected in the coming months' figure, while the
    // month's own quota stays stable (monthlyNeededHuf).
    const laterMonths = monthsLeft - 1;
    const plannedMonthlyHuf = notYet
      ? gapHuf / (paydaysUntil(new Date(fromMs), dateMs) + 1)
      : laterMonths > 0
        ? Math.max(0, gapHuf - Math.max(0, monthlyNeededHuf - thisMonthNetHuf)) / laterMonths
        : monthlyNeededHuf;

    return {
      goal,
      assignedValueHuf,
      couponsHuf,
      pickedCouponsHuf,
      projectedHuf,
      targetHuf,
      progressPct: targetHuf > 0 ? assignedValueHuf / targetHuf : 0,
      projectedPct: targetHuf > 0 ? projectedHuf / targetHuf : 0,
      gapHuf,
      monthsLeft,
      daysLeft,
      monthlyNeededHuf,
      plannedMonthlyHuf,
      savingStartsOn: notYet ? goal.saveFrom!.slice(0, 10) : undefined,
      couponRoomHuf,
      thisMonthNetHuf,
      reservedHuf,
      autoCashHuf: cash.cashHuf,
      heldCashByAccount: needHeldCash(
        cash.heldByAccount,
        surplusHuf,
        new Map(summaryNow.accounts.map((a) => [a.account.id, a.cashValueHuf])),
      ),
      monthAdjective: `${effectiveMonthLabel(now).split(" ").pop()}i`,
      reached: gapHuf <= 0,
      surplusHuf,
      unneededCouponsHuf: Math.max(0, projectedHuf - targetHuf - surplusHuf),
    };
  });
}

/**
 * The days (YYYY-MM-DD) the goal's monthly savings fall due: the current
 * effective month (today) plus every pay day up to the target — one per month
 * of SavingsProgress.monthsLeft. Before a later saving start (savingStartsOn)
 * the first is that day and the rest are the pay days after it.
 */
export function savingMonthDays(
  p: Pick<SavingsProgress, "goal" | "savingStartsOn" | "daysLeft">,
  now: Date = new Date(),
): string[] {
  if (p.daysLeft <= 0) return [];
  const targetMs = parseDateMs(p.goal.targetDate);
  const from = p.savingStartsOn ? new Date(parseDateMs(p.savingStartsOn)) : now;
  return [toLocalDay(from), ...paydayList(from, targetMs)];
}

/**
 * The goal's cash in accounts (see GoalCash.heldByAccount) minus what the goal
 * does not need: when its instruments and picked coupons already cover the
 * target, that much of the cash is free money, not held (spread over the
 * accounts in proportion). It can't be more than the cash the account still
 * has: a payout spent or moved elsewhere no longer holds anything.
 */
function needHeldCash(
  held: Record<string, number>,
  surplusHuf: number,
  cashHuf: Map<string, number>,
): Record<string, number> | undefined {
  const total = Object.values(held).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return undefined;
  const keep = Math.max(0, total - surplusHuf) / total;
  return Object.fromEntries(
    Object.entries(held).map(([id, huf]) => [id, Math.min(huf * keep, Math.max(0, cashHuf.get(id) ?? 0))]),
  );
}

/** One scheduled future coupon payment (the accounts holding the bond summed). */
export interface CouponOption {
  /** See couponId. */
  id: string;
  /** YYYY-MM-DD schedule day. */
  day: string;
  name: string;
  amountHuf: number;
}

/**
 * The future bond coupons (not yet credited) a goal can pick, one per bond +
 * schedule day, soonest first.
 */
export function futureCouponOptions(
  summary: PortfolioSummary,
  txs: Transaction[],
  now: Date = new Date(),
  sales?: PlannedSale[],
): CouponOption[] {
  const byId = new Map<string, CouponOption>();
  for (const c of futureBondCashflows(summary, now, txs, sales)) {
    if (c.kind !== "coupon" || !c.instrumentKey) continue;
    const id = couponId(c.instrumentKey, c.date);
    const o = byId.get(id);
    if (o) o.amountHuf += c.amountHuf;
    else
      byId.set(id, {
        id,
        day: c.date,
        name: c.title.replace(/ — kamat$/, ""),
        amountHuf: c.amountHuf,
      });
  }
  return [...byId.values()].sort(
    (a, b) => a.day.localeCompare(b.day) || a.name.localeCompare(b.name),
  );
}

/**
 * Savings goals as planned expenses on their target dates (for projections:
 * the goal amount leaves the portfolio then). With the goals' `progress`, a
 * goal that counts coupons — the ones it picked (couponIds) and, with
 * includeCoupons, those no goal picked — claims them up to its date, at most
 * what its instruments and cash don't cover; the projection spends them on
 * the goal instead of reinvesting (PlannedExpense.couponCapHuf).
 */
export function savingsGoalExpenses(
  goals: SavingsGoal[],
  progress: SavingsProgress[] = [],
): PlannedExpense[] {
  const byId = new Map(progress.map((p) => [p.goal.id, p]));
  return goals
    .filter((g) => /^\d{4}-\d{2}-\d{2}/.test(g.targetDate) && g.targetHuf > 0)
    .map((g) => {
      const p = byId.get(g.id);
      const picks = validCouponIds(goals, g);
      const cap =
        p && (g.includeCoupons || picks.length > 0)
          ? Math.max(0, g.targetHuf - (p.projectedHuf - p.couponsHuf))
          : 0;
      return {
        id: `goal:${g.id}`,
        date: g.targetDate,
        amountHuf: g.targetHuf,
        note: g.name,
        ...(cap > 0 && {
          couponCapHuf: cap,
          ...(picks.length > 0 && { couponIds: picks }),
          ...(g.includeCoupons && { includeCoupons: true }),
        }),
      };
    });
}

// ---- Possible double counting: a buy paid from a reserve -------------------

/** A buy of the goal's instrument that may have been paid from a reserve. */
export interface ReserveConflict {
  goalId: string;
  goalName: string;
  reserveId: string;
  /** What is still set aside in that reserve. */
  reserveHuf: number;
  buyTxId: string;
  /** YYYY-MM-DD. */
  buyDay: string;
  buyHuf: number;
  accountId: string;
}

/**
 * Buys of a goal's instrument on the account of one of its reserves, after
 * that reserve's date (and by the target date) that nobody answered yet: the
 * money may have come from the reserve — then it would count twice (as the
 * bought security AND as set-aside cash). Each buy pairs with the latest
 * earlier reserve on its account. Nothing is lowered automatically.
 */
export function reserveConflicts(
  goals: SavingsGoal[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
): ReserveConflict[] {
  const out: ReserveConflict[] = [];
  const fxHistory = buildFxHistory(txs);
  for (const g of goals) {
    const reserves = (g.reserves ?? []).filter((r) => r.accountId && r.amountHuf > 0);
    if (reserves.length === 0) continue;
    const settled = new Set((g.reserves ?? []).flatMap((r) => r.settledBuyIds ?? []));
    const isTrade = goalTradeMatcher(g, instruments);
    const target = g.targetDate.slice(0, 10);
    for (const t of txs) {
      if (t.type !== "buy" || !isTrade(t) || settled.has(t.id)) continue;
      const day = toLocalDay(dayMsOf(t.date));
      if (day > target) continue;
      const r = reserves
        .filter((x) => x.accountId === t.accountId && x.date < day)
        .sort((a, b) => b.date.localeCompare(a.date))[0];
      if (!r) continue;
      out.push({
        goalId: g.id,
        goalName: g.name,
        reserveId: r.id,
        reserveHuf: r.amountHuf,
        buyTxId: t.id,
        buyDay: day,
        buyHuf: tradeHufAtCost(t, fxHistory, fx),
        accountId: t.accountId,
      });
    }
  }
  return out;
}

/**
 * Answer a conflict: `used` = the buy was paid from the reserve, so lower it
 * by the buy (not below 0); otherwise it was separate money. Either way the
 * buy is remembered and not asked about again.
 */
export function settleReserveConflict(
  goal: SavingsGoal,
  c: ReserveConflict,
  used: boolean,
): SavingsGoal {
  return {
    ...goal,
    reserves: (goal.reserves ?? []).map((r) =>
      r.id !== c.reserveId
        ? r
        : {
            ...r,
            amountHuf: used ? Math.max(0, Math.round(r.amountHuf - c.buyHuf)) : r.amountHuf,
            settledBuyIds: [...new Set([...(r.settledBuyIds ?? []), c.buyTxId])],
          },
    ),
  };
}

/** One alert per unanswered conflict (see reserveConflicts). */
export function reserveConflictAlerts(conflicts: ReserveConflict[]): Alert[] {
  return conflicts.map((c) => ({
    id: `reserve-conflict:${c.goalId}:${c.buyTxId}`,
    severity: "medium" as const,
    title: `Lehetséges kettős számolás – ${c.goalName}`,
    detail: `Vétel ${formatMoney(c.buyHuf)} (${c.buyDay}), félretétel ${formatMoney(c.reserveHuf)} ugyanazon a számlán — felhasználtad a félretett pénzt? A célkártyán egy gombbal csökkentheted.`,
    to: "/goals",
    actionLabel: "Célok",
  }));
}
