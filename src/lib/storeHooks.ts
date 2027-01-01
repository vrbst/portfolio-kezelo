// Memoised selector hooks over the portfolio store (shared across all
// consumers). Grew out of store.ts, which re-exports everything here.

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Account, Instrument, Transaction } from "./model";
import {
  computePortfolio,
  bondImportReminders,
  buildValueSeries,
  computeDayChange,
  type DayChange,
  type PortfolioSummary,
  type PriceMap,
  type ValuePoint,
} from "./portfolio";
import { todayLocal } from "./day";
import { withQuoteCloses, type HistoryFile } from "./prices";
import { withBondRates, type BondRatesFile } from "./bondRates";
import {
  computeAlerts,
  bondImportAlerts,
  cashflowImportAlerts,
  statementAlerts,
  reminderAlerts,
  type Alert,
  type Reminder,
} from "./alerts";
import { PREFS_EVENT } from "./prefs";
import { BROKER_FLOWS_EVENT, loadBrokerFlows, unmatchedBrokerFlows, type BrokerFlow } from "./brokerFlows";
import {
  computeSavingsProgress,
  loadSavingsGoals,
  activeGoals,
  savingsGoalAlerts,
  type SavingsGoal,
  type SavingsProgress,
  reservedCashByAccount,
  reserveConflictAlerts,
  reserveConflicts,
} from "./savings";
import {
  allocateIncome,
  ensureIncomeState,
  incomeEvents,
  loadIncomeState,
  pendingIncome,
  type IncomeAllocation,
} from "./incomeFlow";
import {
  computeGoalProgress,
  goalAlerts,
  type Goal,
  type GoalProgress,
} from "./goals";
import { monthlyBudgetHuf } from "./forecast";
import {
  activeRefills,
  computeRefillProgress,
  loadRefills,
  refillAlerts,
  plannedSales,
  type PlannedSale,
  type RefillGoal,
  type RefillProgress,
} from "./refill";
import {
  budgetBreakdown,
  couponClaimingGoals,
  dcaMonthlyHuf,
  savingsMonthlyHuf,
  type BudgetBreakdown,
} from "./budget";
import { loadAllocationSettings } from "./allocation";
import {
  latestConfig,
  loadGlideVersions,
  migrateIfNeeded,
  type GlideConfig,
} from "./glidePath";
import {
  checkDays,
  glideAlerts,
  glideStateFrom,
  updateGlideSignals,
  type GlideSignals,
  positionsFromSummary,
  weightHistory,
  type AllocationState,
  type WeightPoint,
} from "./rebalance";
import { summariesOnDays, summaryOnDay, toLocalDay } from "./portfolio";
import { liveGlideVersions } from "./flowPath";
import { liveTargetVersions } from "./targetCheck";
import { futureBondCashflows } from "./bonds";
import type { Position, PositionsAt } from "./rebalance";
import { usePortfolio } from "./store";
import {
  loadAccountLimits,
  loadBrokerFees,
  loadLeftoverSettings,
  loadMoveAlertSettings,
  loadNotifySettings,
  loadPlanOrder,
  loadPurchaseAccounts,
  type BrokerFees,
  type LeftoverSettings,
  type MoveAlertSettings,
  type NotifySettings,
  type PlanOrder,
} from "./planPrefs";
import {
  applySkips,
  emergencyReserve,
  leftoverOffer,
  loadCashflow,
  loadCashflowSettings,
  loadCashflowSkips,
  type CashflowMonth,
  type CashflowSettings,
  type CashflowSkip,
  type LeftoverOffer,
} from "./cashflow";
import {
  accountContext,
  missingVenueAlerts,
  type AccountContext,
  type AccountLimits,
  type PurchaseAccounts,
} from "./accountRules";
import {
  buildMonthlyPlan,
  glideBoughtHuf,
  glideDoneHuf,
  computePlanNeeds,
  defaultPlanAmount,
  type MonthlyPlan,
  type PlanNeed,
} from "./monthlyPlan";
import { buildLeftoverPlan, leftoverAlerts, leftoverMonth, leftoverNeeds, type LeftoverNeeds } from "./leftover";

/**
 * Shared, identity-keyed memo: every component that calls usePortfolioSummary
 * gets the SAME computed object, and computePortfolio runs once per state
 * change instead of once per consuming component (~8× on the dashboard).
 * The store's slices are replaced immutably, so reference equality is a
 * correct staleness check. The stable reference also keeps Zustand happy
 * (no fresh object per render → no re-render loop).
 */
function sharedMemo<A extends readonly unknown[], R>(
  compute: (...deps: A) => R,
): (...deps: A) => R {
  let cache: { deps: A; value: R } | null = null;
  return (...deps: A) => {
    if (cache && cache.deps.every((d, i) => d === deps[i])) return cache.value;
    const value = compute(...deps);
    cache = { deps, value };
    return value;
  };
}

const prefCache = new Map<unknown, { json: string; value: unknown }>();

/**
 * `load()`, but the same object for every component while the stored content
 * is the same. The shared memos below hold one entry keyed by identity: with a
 * copy per component, each consumer's render threw out the others' result.
 */
export function sharedPref<T>(load: () => T): T {
  const value = load();
  const json = JSON.stringify(value) ?? "";
  const hit = prefCache.get(load);
  if (hit && hit.json === json) return hit.value as T;
  prefCache.set(load, { json, value });
  return value;
}

const cachedValuedInstruments = sharedMemo(
  (instruments: Instrument[], bondRates: BondRatesFile | null) => withBondRates(instruments, bondRates),
);

export function useValuedInstruments(): Instrument[] {
  const instruments = usePortfolio((s) => s.instruments);
  const bondRates = usePortfolio((s) => s.bondRates);
  return cachedValuedInstruments(instruments, bondRates);
}

const cachedSummary = sharedMemo(
  (
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    prices: Map<string, number>,
    fx: Record<string, number>,
  ) =>
    computePortfolio(
      accounts,
      transactions,
      new Map(instruments.map((i) => [i.key, i])),
      prices,
      fx,
    ),
);

/** Memoised portfolio summary for components (shared across all consumers). */
export function usePortfolioSummary(): PortfolioSummary {
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  return cachedSummary(accounts, transactions, instruments, prices, fx);
}

const cachedValuationHistory = sharedMemo(withQuoteCloses<HistoryFile>);

/**
 * The daily history for valuing the portfolio on past days (see
 * {@link withQuoteCloses}). A security's own price chart uses the raw file.
 */
export function useValuationHistory(): HistoryFile | null {
  const history = usePortfolio((s) => s.historyFile);
  const liveQuotes = usePortfolio((s) => s.liveQuotes);
  return cachedValuationHistory(history, liveQuotes, todayLocal());
}

const cachedValueSeries = sharedMemo(
  (
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    prices: PriceMap,
    fx: Record<string, number>,
    history: HistoryFile | null | undefined,
  ) =>
    buildValueSeries(
      accounts,
      transactions,
      new Map(instruments.map((i) => [i.key, i])),
      prices,
      fx,
      history,
    ),
);

/** Shared daily value/invested series (dashboard chart, sparklines, day delta).
 * Memoised across consumers so the sidebar and dashboard compute it once. */
export function useValueSeries(): ValuePoint[] {
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  const history = useValuationHistory();
  return cachedValueSeries(
    accounts,
    transactions,
    instruments,
    prices,
    fx,
    history,
  );
}

export type { DayChange } from "./series";

/** Memoised {@link computeDayChange} (the dashboard's "ma" delta). */
const cachedDayChange = sharedMemo(computeDayChange);

export function useDayChange(): DayChange | null {
  const series = useValueSeries();
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  const history = useValuationHistory();
  const liveQuotes = usePortfolio((s) => s.liveQuotes);
  return cachedDayChange(
    series,
    accounts,
    transactions,
    instruments,
    prices,
    fx,
    history,
    liveQuotes,
  );
}

const cachedGoalProgress = sharedMemo(computeGoalProgress);

/** Progress of each savings goal in its current period. */
export function useGoalProgress(): GoalProgress[] {
  const goals = usePortfolio((s) => s.goals);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const fx = usePortfolio((s) => s.fx);
  return cachedGoalProgress(goals, transactions, instruments, fx);
}

/**
 * Currently-active alerts: rule-based (idle cash, TBSZ, events), one per unmet
 * savings goal, plus coupon-import nudges.
 */
const cachedAlerts = sharedMemo(
  (
    summary: PortfolioSummary,
    config: Parameters<typeof computeAlerts>[1],
    transactions: Transaction[],
    goalProgress: GoalProgress[],
    reminders: Reminder[],
    savingsGoals: SavingsGoal[],
    accounts: Account[],
    instruments: Instrument[],
    prices: PriceMap,
    fx: Record<string, number>,
    glide: AllocationState | null,
    glideCfg: GlideConfig | undefined,
    glideSignals: GlideSignals,
    purchase: PurchaseAccounts,
    day: string,
    accountCtx: AccountContext,
    reserved: Map<string, number>,
    reservedSoon: Map<string, number>,
    cashflowMonths: CashflowMonth[],
    cashflow: CashflowSettings,
    emergency: Map<string, number>,
    refills: RefillProgress[],
    budgetHuf: number,
    sales: PlannedSale[],
    brokerFlows: BrokerFlow[],
    // Nothing taken out by hand: the leftover is real money, as on the Havi terv panel and in the bot.
    rawCashflow: CashflowMonth[],
  ) => [
    ...computeAlerts(summary, config, undefined, transactions, reservedSoon, reserved, emergency),
    ...missingVenueAlerts(
      purchase,
      accounts,
      day,
      (k) => instruments.find((i) => i.key === k)?.name ?? k,
    ),
    ...glideAlerts(glide, glideCfg, glideSignals, accountCtx),
    ...goalAlerts(goalProgress),
    ...reminderAlerts(reminders),
    ...savingsGoalAlerts(
      savingsGoals,
      accounts,
      transactions,
      new Map(instruments.map((i) => [i.key, i])),
      prices,
      fx,
      undefined,
      sales,
    ),
    ...bondImportAlerts(bondImportReminders(summary, transactions)),
    // A buy that may have been paid from a goal's set-aside cash.
    ...reserveConflictAlerts(
      reserveConflicts(savingsGoals, transactions, new Map(instruments.map((i) => [i.key, i])), fx),
    ),
    ...(cashflow.remind ? cashflowImportAlerts(cashflowMonths, day) : []),
    ...leftoverAlerts((m) => leftoverOffer(rawCashflow, m), reminders, new Date(`${day}T12:00:00`)),
    ...statementAlerts(unmatchedBrokerFlows(brokerFlows, accounts, transactions)),
    ...refillAlerts(refills, budgetHuf),
  ],
);

/**
 * Savings goals live in localStorage (a synced pref), not the store — expose
 * them reactively so alerts recompute when a goal is added/edited (local) or
 * arrives from another device (remote). Both fire PREFS_EVENT.
 */
export function useAllSavingsGoals(): SavingsGoal[] {
  const [goals, setGoals] = useState<SavingsGoal[]>(() => sharedPref(loadSavingsGoals));
  useEffect(() => {
    const on = () => setGoals(sharedPref(loadSavingsGoals));
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, []);
  return goals;
}

/** Refill goals (Visszapótlás) — a synced pref, reactive like the savings goals. */
export function useAllRefills(): RefillGoal[] {
  const [goals, setGoals] = useState<RefillGoal[]>(() => sharedPref(loadRefills));
  useEffect(() => {
    const on = () => setGoals(sharedPref(loadRefills));
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, []);
  return goals;
}

const cachedActiveRefills = sharedMemo((all: RefillGoal[]) => activeRefills(all));

/** The refill goals still open. */
export function useRefills(): RefillGoal[] {
  return cachedActiveRefills(useAllRefills());
}

const cachedRefillProgress = sharedMemo(
  (
    goals: RefillGoal[],
    transactions: Transaction[],
    instruments: Instrument[],
    fx: Record<string, number>,
    glide: GlideConfig | undefined,
    dcaGoals: Goal[],
    savingsGoals: SavingsGoal[],
    accounts: Account[],
    day: string,
  ) => {
    void day;
    return computeRefillProgress({
      goals,
      transactions,
      instruments: new Map(instruments.map((i) => [i.key, i])),
      fx,
      glide,
      dcaGoals,
      savingsGoals,
      accounts,
    });
  },
);

const cachedPlannedSales = sharedMemo((refills: RefillGoal[], transactions: Transaction[]) => plannedSales(refills, transactions));

/**
 * The refill withdrawals not in the ledger yet, as planned sales: pass them to
 * the coupon schedule (futureBondCashflows, computeSavingsProgress) so a memo
 * recomputes when a refill changes.
 */
export function usePlannedSales(): PlannedSale[] {
  const refills = useRefills();
  const transactions = usePortfolio((s) => s.transactions);
  return cachedPlannedSales(refills, transactions);
}

/** Each open refill goal's progress and this month's part. */
export function useRefillProgress(): RefillProgress[] {
  return cachedRefillProgress(
    useRefills(),
    usePortfolio((s) => s.transactions),
    useValuedInstruments(),
    usePortfolio((s) => s.fx),
    latestConfig(useGlideVersions()),
    usePortfolio((s) => s.goals),
    useSavingsGoals(),
    usePortfolio((s) => s.accounts),
    useToday(),
  );
}

const cachedActiveGoals = sharedMemo((all: SavingsGoal[]) => activeGoals(all));

/** The goals still open — closed ones take no part in alerts or plans. */
export function useSavingsGoals(): SavingsGoal[] {
  return cachedActiveGoals(useAllSavingsGoals());
}

export function useGoalNamesByInstrument(): Map<string, string[]> {
  const goals = useSavingsGoals();
  return useMemo(() => {
    const m = new Map<string, string[]>();
    for (const g of goals)
      for (const key of g.instrumentKeys) m.set(key, [...(m.get(key) ?? []), g.name]);
    return m;
  }, [goals]);
}

/**
 * Whether alerts can be trusted yet: "syncing" until this device reflects the
 * cloud copy (stale local data would raise — and record — alerts the other
 * device's settings don't warrant), "offline" when the startup pull failed
 * (shown, marked, but never recorded), "ready" otherwise.
 */
export type AlertsReadiness = "ready" | "syncing" | "offline";

export function useAlertsReadiness(): AlertsReadiness {
  const loaded = usePortfolio((s) => s.loaded);
  const cloudChecked = usePortfolio((s) => s.cloudChecked);
  const syncError = usePortfolio((s) => s.syncError);
  if (!loaded) return "syncing";
  if (cloudChecked) return "ready";
  return syncError ? "offline" : "syncing";
}

const NO_ALERTS: Alert[] = [];

const cachedEmergency = sharedMemo(
  (summary: PortfolioSummary, months: CashflowMonth[], settings: CashflowSettings, reserved: Map<string, number>) =>
    emergencyReserve(summary, months, settings, reserved).byAccount,
);

export function useActiveAlerts(): Alert[] {
  const readiness = useAlertsReadiness();
  const summary = usePortfolioSummary();
  const config = usePortfolio((s) => s.alertConfig);
  const transactions = usePortfolio((s) => s.transactions);
  const goalProgress = useGoalProgress();
  const reminders = usePortfolio((s) => s.reminders);
  const savingsGoals = useSavingsGoals();
  const accounts = usePortfolio((s) => s.accounts);
  const instruments = useValuedInstruments();
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  const glideVersions = useGlideVersions();
  const glide = useGlideState(glideVersions);
  const glideCfg = latestConfig(glideVersions);
  const glideSignals = useGlideSignals(glide, glideCfg);
  const purchase = usePurchaseAccounts();
  const day = useToday();
  const accountCtx = useAccountContext();
  const { savings, breakdown } = useMonthlyBudget();
  const reserved = useReservedCash();
  // Only goals due within the grace days keep their set-aside cash from
  // counting as idle.
  const reservedSoon = cachedReservedSoon(
    savingsGoals,
    day,
    transactions,
    fx,
    config.reserveGraceDays,
    savings,
  );
  const cashflowMonths = useEffectiveCashflow();
  const cashflowSettings = useCashflowSettings();
  const emergency = cachedEmergency(summary, cashflowMonths, cashflowSettings, reserved);
  const refills = useRefillProgress();
  // Planned sales change the goals' coupons: an input of the memo below.
  const sales = usePlannedSales();
  const brokerFlows = useBrokerFlows();
  const rawCashflow = useCashflow();
  if (readiness === "syncing") return NO_ALERTS;
  return cachedAlerts(
    summary,
    config,
    transactions,
    goalProgress,
    reminders,
    savingsGoals,
    accounts,
    instruments,
    prices,
    fx,
    glide,
    glideCfg,
    glideSignals,
    purchase,
    day,
    accountCtx,
    reserved,
    reservedSoon,
    cashflowMonths,
    cashflowSettings,
    emergency,
    refills,
    // The budget the Célok page shows (keyed on the prefs: the override too).
    breakdown.budgetHuf,
    sales,
    brokerFlows,
    rawCashflow,
  );
}

const cachedSignalUpdate = sharedMemo(updateGlideSignals);

/**
 * The glide-path re-alert state advanced to the current weights (pure, in
 * render), persisted by an effect when it changed — so a deepening move shows
 * its alert at once, and the stored baseline follows.
 */
export function useGlideSignals(
  glide: AllocationState | null,
  cfg: GlideConfig | undefined,
): GlideSignals {
  const stored = usePortfolio((s) => s.glideSignals);
  const loaded = usePortfolio((s) => s.loaded);
  const cloudChecked = usePortfolio((s) => s.cloudChecked);
  const setSignals = usePortfolio((s) => s.setGlideSignals);
  const next = cachedSignalUpdate(stored, glide, cfg);
  useEffect(() => {
    // Before the store has loaded, "no state" would wipe the saved baseline;
    // before the cloud pull, stale weights would move it.
    if (loaded && cloudChecked && glide && next.changed) setSignals(next.signals);
  }, [loaded, cloudChecked, glide, next, setSignals]);
  return next.signals;
}

/**
 * Glide-path configuration versions (a synced pref in localStorage), reloaded
 * on every pref change — a local save or a sync pull. On first use it seeds
 * the glide path from the old per-asset-class target allocation (once, and
 * only while no version exists anywhere).
 */
export function useGlideVersions(): GlideConfig[] {
  const [versions, setVersions] = useState<GlideConfig[]>(() => sharedPref(loadGlideVersions));
  const loaded = usePortfolio((s) => s.loaded);
  const cloudChecked = usePortfolio((s) => s.cloudChecked);
  const instruments = usePortfolio((s) => s.instruments);
  const summary = usePortfolioSummary();
  useEffect(() => {
    const on = () => setVersions(sharedPref(loadGlideVersions));
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, []);
  useEffect(() => {
    // Not before the cloud copy is in: a device that hasn't pulled the real
    // glide path yet would seed a newer default version that overrides it.
    if (!loaded || !cloudChecked || instruments.length === 0) return;
    const cash = [
      ...new Set(summary.accounts.flatMap((a) => Object.keys(a.cash))),
    ];
    // Saving fires PREFS_EVENT, which reloads `versions` above.
    migrateIfNeeded(
      loadAllocationSettings,
      instruments,
      cash,
      toLocalDay(Date.now()),
    );
  }, [loaded, cloudChecked, instruments, summary]);
  return versions;
}

const cachedLiveVersions = sharedMemo(
  (
    versions: GlideConfig[],
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    fx: Record<string, number>,
    history: HistoryFile | null | undefined,
    summary: PortfolioSummary,
    today: string,
    brokerFees: BrokerFees,
    reserved: Map<string, number>,
    savings: SavingsProgress[],
    dcaGoals: Goal[],
    budgetHuf: number,
    sales: PlannedSale[],
  ) => {
    const instMap = new Map(instruments.map((i) => [i.key, i]));
    const flowed = liveGlideVersions(versions, {
      accounts,
      transactions,
      instruments: instMap,
      fx,
      history,
      summary,
      today,
      brokerFees,
      reserved,
    });
    return liveTargetVersions(
      flowed,
      (cfg) => positionsFromSummary(summary, fx, cfg.bondsAtFace, today, brokerFees, reserved),
      today,
      {
        instruments: instMap,
        cashflows: futureBondCashflows(summary, new Date(), transactions, sales),
        savings,
        dcaGoals,
        budgetHuf,
      },
    );
  },
);

/**
 * The versions as measured today — the newest one's inflow path moved by the
 * money that actually came in (see flowPath.ts), or its "target" mode check
 * (see targetCheck.ts). Measure against these, edit the stored ones.
 */
export function useLiveGlideVersions(versions: GlideConfig[]): GlideConfig[] {
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const fx = usePortfolio((s) => s.fx);
  const history = useValuationHistory();
  const summary = usePortfolioSummary();
  const today = useToday();
  const fees = useBrokerFees();
  const reserved = useReservedCash();
  const { breakdown, savings } = useMonthlyBudget();
  const dcaGoals = usePortfolio((s) => s.goals);
  const sales = usePlannedSales();
  return cachedLiveVersions(
    versions,
    accounts,
    transactions,
    instruments,
    fx,
    history,
    summary,
    today,
    fees,
    reserved,
    savings,
    dcaGoals,
    breakdown.budgetHuf,
    sales,
  );
}

const cachedGlideState = sharedMemo(glideStateFrom);

/** Today's bucket weights, targets, bands and statuses (null = no glide path). */
export function useGlideState(versions: GlideConfig[]): AllocationState | null {
  const summary = usePortfolioSummary();
  const fx = usePortfolio((s) => s.fx);
  const day = useToday();
  const fees = useBrokerFees();
  const reserved = useReservedCash();
  const live = useLiveGlideVersions(versions);
  return cachedGlideState(live, summary, fx, day, fees, reserved);
}

const cachedReserved = sharedMemo(reservedCashByAccount);
const cachedReservedSoon = sharedMemo(reservedCashByAccount);

/**
 * Cash set aside for savings goals, per account (not free cash) — today. With
 * the goals' progress: the cash they hold without a pick (a matured payout,
 * coupons in the hold window) is set aside too.
 */
export function useReservedCash(): Map<string, number> {
  const transactions = usePortfolio((s) => s.transactions);
  const fx = usePortfolio((s) => s.fx);
  const { savings } = useMonthlyBudget();
  return cachedReserved(useSavingsGoals(), useToday(), transactions, fx, undefined, savings);
}

const cachedWeightHistory = sharedMemo(
  (
    versions: GlideConfig[],
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    fx: Record<string, number>,
    history: HistoryFile | null | undefined,
    summary: PortfolioSummary,
  ): WeightPoint[] => {
    if (!versions.length || !transactions.length) return [];
    const today = toLocalDay(Date.now());
    const first = transactions.reduce(
      (m, t) => (t.date < m ? t.date : m),
      transactions[0].date,
    );
    // Month starts across the whole ledger history, then today at live prices.
    const days = checkDays("monthly", first.slice(0, 10), today).filter(
      (d) => d < today,
    );
    const samples = new Map(
      summariesOnDays(
        accounts,
        transactions,
        new Map(instruments.map((i) => [i.key, i])),
        fx,
        history,
        days,
      ).map((s) => [s.day, s]),
    );
    return weightHistory(versions, [...days, today], (day, atFace) => {
      const s = samples.get(day);
      return s
        ? positionsFromSummary(s.summary, s.fx, atFace, day)
        : positionsFromSummary(summary, fx, atFace, day);
    });
  },
);

/** Monthly bucket-weight history with each day's path target and band. */
export function useGlideHistory(versions: GlideConfig[]): WeightPoint[] {
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const fx = usePortfolio((s) => s.fx);
  const history = useValuationHistory();
  const summary = usePortfolioSummary();
  const live = useLiveGlideVersions(versions);
  return cachedWeightHistory(
    live,
    accounts,
    transactions,
    instruments,
    fx,
    history,
    summary,
  );
}

/** Today as a local YYYY-MM-DD, fixed for the component's lifetime. */
export function useToday(): string {
  const [today] = useState(() => toLocalDay(Date.now()));
  return today;
}

const cachedPositionsAt = sharedMemo(
  (
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    fx: Record<string, number>,
    history: HistoryFile | null | undefined,
    summary: PortfolioSummary,
    today: string,
  ): PositionsAt => {
    // Each past-day lookup marks a whole portfolio, and the editor re-resolves
    // snapshot starts on every keystroke — so memoise per (day, bonds at face).
    const cache = new Map<string, Position[]>();
    const instMap = new Map(instruments.map((i) => [i.key, i]));
    return (day, atFace) => {
      const key = `${day}|${atFace}`;
      let p = cache.get(key);
      if (!p) {
        if (day >= today) p = positionsFromSummary(summary, fx, atFace, today);
        else {
          const s = summaryOnDay(accounts, transactions, instMap, fx, history, day);
          p = positionsFromSummary(s.summary, s.fx, atFace, day);
        }
        cache.set(key, p);
      }
      return p;
    };
  },
);

/** Positions on any day (today = live prices), for snapshot starts / history. */
export function usePositionsAt(): PositionsAt {
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const fx = usePortfolio((s) => s.fx);
  const history = useValuationHistory();
  const summary = usePortfolioSummary();
  const today = useToday();
  return cachedPositionsAt(accounts, transactions, instruments, fx, history, summary, today);
}

let prefsVersion = 0;
if (typeof window !== "undefined") window.addEventListener(PREFS_EVENT, () => prefsVersion++);

const onPrefs = (changed: () => void) => {
  window.addEventListener(PREFS_EVENT, changed);
  return () => window.removeEventListener(PREFS_EVENT, changed);
};

/** Bumps on every pref change (local save or sync pull); the same number in every component. */
function usePrefsVersion(): number {
  return useSyncExternalStore(onPrefs, () => prefsVersion);
}

const cachedBudget = sharedMemo(
  (
    savingsGoals: SavingsGoal[],
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    prices: PriceMap,
    fx: Record<string, number>,
    dcaGoals: Goal[],
    glide: GlideConfig | undefined,
    prefsVersion: number,
  ) => {
    void prefsVersion; // the budget override is a pref: recompute on change
    const savings = computeSavingsProgress(
      savingsGoals,
      accounts,
      transactions,
      new Map(instruments.map((i) => [i.key, i])),
      prices,
      fx,
    );
    return {
      breakdown: budgetBreakdown({
        budgetHuf: monthlyBudgetHuf(transactions, fx),
        dcaHuf: dcaMonthlyHuf(dcaGoals),
        savingsHuf: savingsMonthlyHuf(savings),
        glide,
      }),
      couponGoals: couponClaimingGoals(savings),
      savings,
    };
  },
);

/**
 * The monthly budget split between the goals (budget bar, Teendők). Uses the
 * newest glide-path version, like the Teendők panel.
 */
export function useMonthlyBudget(): {
  breakdown: BudgetBreakdown;
  couponGoals: string[];
  /** Medium-term goals' progress (shared with the incoming-money split). */
  savings: SavingsProgress[];
  glide: GlideConfig | undefined;
} {
  const savingsGoals = useSavingsGoals();
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  const dcaGoals = usePortfolio((s) => s.goals);
  const glide = latestConfig(useGlideVersions());
  const prefsVersion = usePrefsVersion();
  return {
    ...cachedBudget(
      savingsGoals,
      accounts,
      transactions,
      instruments,
      prices,
      fx,
      dcaGoals,
      glide,
      prefsVersion,
    ),
    glide,
  };
}

const cachedIncome = sharedMemo(
  (
    transactions: Transaction[],
    instruments: Instrument[],
    accounts: Account[],
    fx: Record<string, number>,
    savings: SavingsProgress[],
    glide: GlideConfig | undefined,
    state: AllocationState | null,
    prefsVersion: number,
    accountCtx: AccountContext,
  ) => {
    void prefsVersion; // the tracking state is a pref
    const st = loadIncomeState();
    const events = st
      ? incomeEvents(
          transactions,
          new Map(instruments.map((i) => [i.key, i])),
          accounts,
          fx,
          st.since,
        )
      : [];
    return {
      since: st?.since ?? null,
      allocations: allocateIncome(pendingIncome(events, st), savings, glide, state, accountCtx),
    };
  },
);

/**
 * Incoming money not yet distributed (coupons, interest, dividends,
 * redemptions), each split goal-first then along the glide path. Switches
 * the tracking on (with its look-back) the first time the store has loaded.
 */
export function useIncomeQueue(): {
  since: string | null;
  allocations: IncomeAllocation[];
} {
  const loaded = usePortfolio((s) => s.loaded);
  const today = useToday();
  useEffect(() => {
    if (loaded) ensureIncomeState(today);
  }, [loaded, today]);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = useValuedInstruments();
  const accounts = usePortfolio((s) => s.accounts);
  const fx = usePortfolio((s) => s.fx);
  const { savings, glide } = useMonthlyBudget();
  const versions = useGlideVersions();
  const state = useGlideState(versions);
  const prefsVersion = usePrefsVersion();
  const accountCtx = useAccountContext();
  return cachedIncome(
    transactions,
    instruments,
    accounts,
    fx,
    savings,
    glide,
    state,
    prefsVersion,
    accountCtx,
  );
}

// ---- Monthly plan ("Havi terv") ---------------------------------------------

/** A synced pref from localStorage, reloaded on every pref change. */
function usePref<T>(load: () => T): T {
  const [v, setV] = useState<T>(() => sharedPref(load));
  useEffect(() => {
    const on = () => setV(() => sharedPref(load));
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, [load]);
  return v;
}

/** Buy / sell cost per broker (Beállítások). */
export function useBrokerFees(): BrokerFees {
  return usePref(loadBrokerFees);
}

/** The monthly plan's goal order (user-set; see planPrefs). */
export function usePlanOrder(): PlanOrder {
  return usePref(loadPlanOrder);
}

/** Monthly income / spending sums imported from 1Money. */
export function useCashflow(): CashflowMonth[] {
  return usePref(loadCashflow);
}

/** What PocketPilot says is left of the closing month (see leftoverMonth); undefined until it is closed. */
export function useLeftoverOffer(): LeftoverOffer | undefined {
  const day = useToday();
  return leftoverOffer(useCashflow(), leftoverMonth(new Date(`${day}T12:00:00`)).key);
}

/** The bank's broker rows (PocketPilot), for the "upload the statement" to-dos. */
export function useBrokerFlows(): BrokerFlow[] {
  const [flows, setFlows] = useState(loadBrokerFlows);
  useEffect(() => {
    // The same array while nothing changed: the alerts' memo is keyed on it.
    const on = () =>
      setFlows((cur) => {
        const next = loadBrokerFlows();
        return JSON.stringify(next) === JSON.stringify(cur) ? cur : next;
      });
    window.addEventListener(BROKER_FLOWS_EVENT, on);
    // Saved between the first render and now.
    on();
    return () => window.removeEventListener(BROKER_FLOWS_EVENT, on);
  }, []);
  return flows;
}

/** The single items the user took out of the figures. */
export function useCashflowSkips(): CashflowSkip[] {
  return usePref(loadCashflowSkips);
}

const cachedEffectiveCashflow = sharedMemo((months: CashflowMonth[], skips: CashflowSkip[]) => applySkips(months, skips));

/** The monthly sums with the skipped items taken out: what every calculation should use. */
export function useEffectiveCashflow(): CashflowMonth[] {
  const months = useCashflow();
  const skips = useCashflowSkips();
  return cachedEffectiveCashflow(months, skips);
}

export function useCashflowSettings(): CashflowSettings {
  return usePref(loadCashflowSettings);
}

/** Month-end leftover settings (Beállítások). */
export function useLeftoverSettings(): LeftoverSettings {
  return usePref(loadLeftoverSettings);
}

export function useMoveAlertSettings(): MoveAlertSettings {
  return usePref(loadMoveAlertSettings);
}

/** Telegram notification settings (Beállítások). */
export function useNotifySettings(): NotifySettings {
  return usePref(loadNotifySettings);
}

/** Per-account limits (Számla oldal). */
export function useAccountLimits(): AccountLimits {
  return usePref(loadAccountLimits);
}

/** Dated account for new buys, per instrument (Beállítások). */
export function usePurchaseAccounts(): PurchaseAccounts {
  return usePref(loadPurchaseAccounts);
}

const cachedAccountContext = sharedMemo(
  (
    summary: PortfolioSummary,
    transactions: Transaction[],
    fx: Record<string, number>,
    day: string,
    limits: AccountLimits,
    purchase: PurchaseAccounts,
    fees: BrokerFees,
    reserved: Map<string, number>,
  ) => accountContext({ summary, transactions, fx, day, limits, purchase, fees, reserved }),
);

/** Accounts, their limits and the accounts for new buys — today. */
export function useAccountContext(): AccountContext {
  return cachedAccountContext(
    usePortfolioSummary(),
    usePortfolio((s) => s.transactions),
    usePortfolio((s) => s.fx),
    useToday(),
    useAccountLimits(),
    usePurchaseAccounts(),
    useBrokerFees(),
    useReservedCash(),
  );
}

const cachedPlanNeeds = sharedMemo(
  (
    savingsGoals: SavingsGoal[],
    dcaGoals: Goal[],
    refills: RefillGoal[],
    glide: GlideConfig | undefined,
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    prices: PriceMap,
    fx: Record<string, number>,
    order: PlanOrder,
    day: string,
  ) => {
    void day; // the month / quota changes with the day
    return computePlanNeeds({
      savingsGoals,
      dcaGoals,
      refills,
      glide,
      accounts,
      transactions,
      instruments,
      prices,
      fx,
      order,
    });
  },
);

/** Every goal's claim on this month's saving, in plan order. */
export function usePlanNeeds(): PlanNeed[] {
  return cachedPlanNeeds(
    useSavingsGoals(),
    usePortfolio((s) => s.goals),
    useRefills(),
    latestConfig(useGlideVersions()),
    usePortfolio((s) => s.accounts),
    usePortfolio((s) => s.transactions),
    useValuedInstruments(),
    usePortfolio((s) => s.prices),
    usePortfolio((s) => s.fx),
    usePlanOrder(),
    useToday(),
  );
}

const cachedMarketPositions = sharedMemo(
  (summary: PortfolioSummary, fx: Record<string, number>, day: string, fees: BrokerFees) =>
    positionsFromSummary(summary, fx, false, day, fees),
);

/**
 * The monthly plan for `amountHuf` (null = the default: the monthly budget
 * minus what the goals already got this month).
 */
export function useMonthlyPlan(amountHuf: number | null): {
  plan: MonthlyPlan;
  needs: PlanNeed[];
  budgetHuf: number;
  defaultAmount: number;
} {
  const needs = usePlanNeeds();
  const { breakdown } = useMonthlyBudget();
  const versions = useGlideVersions();
  const glide = latestConfig(versions);
  const state = useGlideState(versions);
  const summary = usePortfolioSummary();
  const fx = usePortfolio((s) => s.fx);
  const instruments = useValuedInstruments();
  const day = useToday();
  const fees = useBrokerFees();
  const positions = cachedMarketPositions(summary, fx, day, fees);
  const instMap = cachedInstMap(instruments);
  const accounts = useAccountContext();
  const bought = cachedGlideBought(glide, needs, useSavingsGoals(), usePortfolio((s) => s.transactions), fx, day);
  const glideDone = glideDoneHuf(glide, needs, breakdown.budgetHuf, bought);
  const defaultAmount = defaultPlanAmount(breakdown.budgetHuf, needs, glideDone);
  const plan = cachedPlanFor(
    amountHuf ?? defaultAmount,
    needs,
    glide,
    state,
    breakdown.budgetHuf,
    positions,
    instMap,
    accounts,
    glideDone,
  );
  return { plan, needs, budgetHuf: breakdown.budgetHuf, defaultAmount };
}

const cachedGlideBought = sharedMemo(
  (
    glide: GlideConfig | undefined,
    needs: PlanNeed[],
    savingsGoals: SavingsGoal[],
    transactions: Transaction[],
    fx: Record<string, number>,
    day: string,
  ) => glideBoughtHuf({ glide, needs, savingsGoals, transactions, fx, now: new Date(`${day}T12:00:00`) }),
);

const cachedInstMap = sharedMemo(
  (instruments: Instrument[]) => new Map(instruments.map((i) => [i.key, i])),
);

const cachedPlanFor = sharedMemo(
  (
    amountHuf: number,
    needs: PlanNeed[],
    glide: GlideConfig | undefined,
    state: AllocationState | null,
    budgetHuf: number,
    positions: Position[],
    instruments: Map<string, Instrument>,
    accounts: AccountContext,
    glideDoneHuf: number,
  ) =>
    buildMonthlyPlan({
      glideDoneHuf,
      amountHuf,
      needs,
      glide,
      state,
      budgetHuf,
      positions,
      instruments,
      accounts,
    }),
);

const cachedLeftoverNeeds = sharedMemo(
  (
    savingsGoals: SavingsGoal[],
    dcaGoals: Goal[],
    refills: RefillGoal[],
    glide: GlideConfig | undefined,
    accounts: Account[],
    transactions: Transaction[],
    instruments: Instrument[],
    prices: PriceMap,
    fx: Record<string, number>,
    order: PlanOrder,
    settings: LeftoverSettings,
    reminders: Reminder[],
    day: string,
  ) => {
    void day; // the closing month / pull-forward horizon change with the day
    return leftoverNeeds({
      savingsGoals,
      dcaGoals,
      refills,
      glide,
      accounts,
      transactions,
      instruments,
      prices,
      fx,
      order,
      settings,
      reminders,
    });
  },
);

const cachedLeftoverPlan = sharedMemo(
  (
    amountHuf: number,
    needs: PlanNeed[],
    glide: GlideConfig | undefined,
    state: AllocationState | null,
    budgetHuf: number,
    positions: Position[],
    instruments: Map<string, Instrument>,
    accounts: AccountContext,
  ) =>
    buildLeftoverPlan({
      amountHuf,
      needs,
      glide,
      state,
      budgetHuf,
      positions,
      instruments,
      accounts,
    }),
);

/** The month-end leftover's split for `amountHuf` (see leftover.ts). */
export function useLeftoverPlan(amountHuf: number): {
  plan: MonthlyPlan;
  leftover: LeftoverNeeds;
  budgetHuf: number;
} {
  const leftover = cachedLeftoverNeeds(
    useSavingsGoals(),
    usePortfolio((s) => s.goals),
    useRefills(),
    latestConfig(useGlideVersions()),
    usePortfolio((s) => s.accounts),
    usePortfolio((s) => s.transactions),
    useValuedInstruments(),
    usePortfolio((s) => s.prices),
    usePortfolio((s) => s.fx),
    usePlanOrder(),
    useLeftoverSettings(),
    usePortfolio((s) => s.reminders),
    useToday(),
  );
  const { breakdown } = useMonthlyBudget();
  const versions = useGlideVersions();
  const state = useGlideState(versions);
  const summary = usePortfolioSummary();
  const fx = usePortfolio((s) => s.fx);
  const day = useToday();
  const fees = useBrokerFees();
  const plan = cachedLeftoverPlan(
    amountHuf,
    leftover.needs,
    latestConfig(versions),
    state,
    breakdown.budgetHuf,
    cachedMarketPositions(summary, fx, day, fees),
    cachedInstMap(useValuedInstruments()),
    useAccountContext(),
  );
  return { plan, leftover, budgetHuf: breakdown.budgetHuf };
}
