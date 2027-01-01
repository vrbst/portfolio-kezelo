// Builds the same picture the app shows — from the synced snapshot in the
// private repo, the committed price files and live Yahoo quotes — by running
// the app's own pure lib functions in Node.

import type { Instrument, Transaction } from "../../src/lib/model";
import { getRepoFile, validateSnapshot, type PortfolioSnapshot } from "../../src/lib/sync";
import { OUTLOOK_PATH, validateOutlookFile, type OutlookFile } from "../../src/lib/outlook";
import { loadForecastSettings, monthlyBudgetHuf } from "../../src/lib/forecast";
import {
  computePortfolio,
  bondImportReminders,
  buildValueSeries,
  computeDayChange,
  deriveFx,
  type DayChange,
  type PortfolioSummary,
  type PriceMap,
  type ValuePoint,
} from "../../src/lib/portfolio";
import {
  fetchLiveFx,
  fetchLiveHistory,
  fetchLivePrices,
  fxCurrencies,
  mergeDatedSeries,
  refinedInstrumentType,
  withQuoteCloses,
  type HistoryFile,
  type LivePriceTarget,
  type LiveQuote,
  type PriceFile,
} from "../../src/lib/prices";
import {
  computeAlerts,
  bondImportAlerts,
  cashflowImportAlerts,
  statementAlerts,
  reminderAlerts,
  DEFAULT_ALERT_CONFIG,
  type Alert,
  type AlertState,
} from "../../src/lib/alerts";
import { upcomingEvents, type UpcomingEvent } from "../../src/lib/events";
import {
  computeGoalProgress,
  goalAlerts,
  type GoalProgress,
} from "../../src/lib/goals";
import {
  reservedCashByAccount,
  reserveConflictAlerts,
  reserveConflicts,
  loadActiveSavingsGoals,
  savingsGoalAlerts,
  computeSavingsProgress,
  type SavingsProgress,
} from "../../src/lib/savings";
import { applyRemotePrefs } from "../../src/lib/prefs";
import {
  loadAccountLimits,
  loadBrokerFees,
  loadPurchaseAccounts,
} from "../../src/lib/planPrefs";
import {
  applySkips,
  emergencyReserve,
  loadCashflow,
  loadCashflowSettings,
  loadCashflowSkips,
  saveCashflow,
  saveCashflowSkips,
} from "../../src/lib/cashflow";
import { loadBrokerFlows, saveBrokerFlows, unmatchedBrokerFlows } from "../../src/lib/brokerFlows";
import { setMonthStarts } from "../../src/lib/monthStarts";
import { REMOTE_CASHFLOW_PATH, parseRemoteCashflow, planRemoteCashflow } from "../../src/lib/cashflowRemote";
import {
  accountContext,
  missingVenueAlerts,
  type AccountContext,
} from "../../src/lib/accountRules";
import {
  allocateIncome,
  incomeAlerts,
  incomeEvents,
  loadIncomeState,
  pendingIncome,
} from "../../src/lib/incomeFlow";
import {
  latestConfig,
  loadGlideVersions,
  type GlideConfig,
} from "../../src/lib/glidePath";
import {
  glideAlerts,
  glideStateFrom,
  positionsFromSummary,
  type AllocationState,
  type GlideSignals,
} from "../../src/lib/rebalance";
import { toLocalDay } from "../../src/lib/portfolio";
import { liveGlideVersions } from "../../src/lib/flowPath";
import { liveTargetVersions } from "../../src/lib/targetCheck";
import { futureBondCashflows } from "../../src/lib/bonds";
import { REMOTE_LIGHTYEAR_PATH, parseRemoteLightyear } from "../../src/lib/lightyearRemote";
import { planFeed } from "../../src/lib/lightyearMap";
import { collectFees, type FeeEntry } from "../../src/lib/fees";
import { NOTIFY_DIR, githubToken, installLocalStorage, type NotifyEnv } from "./env";
import { resolve as resolvePath } from "node:path";
import { cachedText } from "./outlook/cachedText";
import {
  validateBondRatesFile,
  withBondRates,
  type BondRatesFile,
} from "../../src/lib/bondRates";
import { readAiUsage, type AiUsageRecord } from "./aiUsage";
import { computeRefillProgress, loadActiveRefills, refillAlerts, type RefillProgress } from "../../src/lib/refill";

export interface Context {
  at: Date;
  snapshot: PortfolioSnapshot;
  instruments: Instrument[];
  transactions: Transaction[];
  instMap: Map<string, Instrument>;
  prices: PriceMap;
  /** Live prices of the price alerts on securities outside the portfolio, by alert key. */
  alertPrices?: Map<string, number>;
  fx: Record<string, number>;
  priceFile: PriceFile | null;
  history: HistoryFile | null;
  bondRates: BondRatesFile | null;
  liveQuotes: Record<string, LiveQuote>;
  summary: PortfolioSummary;
  series: ValuePoint[];
  dayChange: DayChange | null;
  /** Active alerts, the ones dismissed in the app left out. */
  alerts: Alert[];
  events: UpcomingEvent[];
  goalProgress: GoalProgress[];
  savings: SavingsProgress[];
  /** Refill goals (Visszapótlás): progress and this month's part. */
  refills: RefillProgress[];
  /** The monthly budget (monthlyBudgetHuf) — the refill's pace at "asap". */
  budgetHuf: number;
  /** Glide path today (null = not set up), from the synced prefs. */
  glide: AllocationState | null;
  /** The glide path's newest version (its re-alert settings). */
  glideConfig: GlideConfig | undefined;
  /** Accounts, their limits and the accounts for new buys — today. */
  accountCtx: AccountContext;
  /** Every alert except the glide path's (those need the bot's own state). */
  baseAlerts: Alert[];
  /** Dismissed / seen history synced from the app. */
  alertState: AlertState;
  /**
   * The Kilátások — read only while the forecast is set to "Kilátások alapján"
   * (null: could not be read; undefined: not looked for).
   */
  outlook?: OutlookFile | null;
  aiUsage?: AiUsageRecord[];
  /** What Lightyear charged (the connector's activities); absent = no file. */
  lightyearFees?: FeeEntry[];
}

async function fetchJson<T>(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 20_000,
): Promise<T> {
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`${res.status} ${res.statusText} – ${url}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

export async function loadSnapshot(env: NotifyEnv): Promise<PortfolioSnapshot> {
  // The same check as the app: a damaged or newer-version file stops the load
  // (tolerated as a load error) instead of producing wrong numbers.
  return validateSnapshot(
    await fetchJson<PortfolioSnapshot>(
      `https://api.github.com/repos/${env.syncRepo}/contents/${env.syncPath}`,
      {
        Authorization: `Bearer ${githubToken()}`,
        Accept: "application/vnd.github.raw+json",
        "User-Agent": "portfolio-notify",
      },
    ),
  );
}

const optional = <T>(p: Promise<T>) => p.catch(() => null);

/** market/outlook.json of the private sync repo (the weekly and daily outlook jobs write it). */
async function loadOutlook(env: NotifyEnv): Promise<OutlookFile | null> {
  const [owner, repo] = env.syncRepo.split("/");
  // Cached for half an hour: the context is built every 5 minutes (and on every
  // command), the file changes once a day.
  const text = await cachedText(resolvePath(NOTIFY_DIR, "outlook", "outlook-cache.json"), Date.now(), async () =>
    (await getRepoFile({ token: githubToken(), owner, repo, path: "" }, OUTLOOK_PATH))?.text ?? null,
  );
  return text ? validateOutlookFile(JSON.parse(text)) : null;
}

/**
 * cashflow/pocketpilot.json of the sync repo (the payday job writes it): the
 * bot takes it in like the app does, so it sees the months before any device
 * has synced them. Best-effort, cached for half an hour.
 */
async function applyPocketPilotCashflow(env: NotifyEnv): Promise<void> {
  const [owner, repo] = env.syncRepo.split("/");
  try {
    const text = await withTimeout(
      cachedText(resolvePath(NOTIFY_DIR, "cashflow-cache.json"), Date.now(), async () =>
        (await getRepoFile({ token: githubToken(), owner, repo, path: "" }, REMOTE_CASHFLOW_PATH))?.text ?? null,
      ),
      15_000,
      null,
    );
    if (!text) return;
    const remote = parseRemoteCashflow(text);
    saveBrokerFlows(remote.brokerFlows);
    setMonthStarts(remote.monthStarts);
    const plan = planRemoteCashflow(remote, loadCashflow(), loadCashflowSkips());
    saveCashflowSkips(plan.skips);
    saveCashflow(plan.months);
  } catch (e) {
    console.error("pocketpilot cash flow:", (e as Error).message);
  }
}

/**
 * broker/lightyear.json of the sync repo (the `lightyear-sync` job writes it):
 * for the accounts switched on, the activities after the cutoff are added to
 * the snapshot — the same rows (same ids) the app builds, so the bot sees them
 * before any device has synced. Best-effort, cached for half an hour.
 */
export async function applyLightyearFeed(env: NotifyEnv, snapshot: PortfolioSnapshot): Promise<FeeEntry[] | undefined> {
  const [owner, repo] = env.syncRepo.split("/");
  try {
    const text = await withTimeout(
      cachedText(resolvePath(NOTIFY_DIR, "lightyear-cache.json"), Date.now(), async () =>
        (await getRepoFile({ token: githubToken(), owner, repo, path: "" }, REMOTE_LIGHTYEAR_PATH))?.text ?? null,
      ),
      15_000,
      null,
    );
    if (!text) return;
    const file = parseRemoteLightyear(text);
    const fees = collectFees(file);
    if (!snapshot.accounts.some((a) => a.lightyearId)) return fees;
    const plan = planFeed(file, snapshot.accounts, snapshot.transactions.map((t) => t.id));
    if (!plan.transactions.length) return fees;
    snapshot.transactions = [...snapshot.transactions, ...plan.transactions];
    const have = new Set(snapshot.instruments.map((i) => i.key));
    snapshot.instruments = [...snapshot.instruments, ...plan.instruments.filter((i) => !have.has(i.key))];
    return fees;
  } catch (e) {
    console.error("lightyear feed:", (e as Error).message);
  }
}

/** Live quotes are best-effort: a Yahoo hiccup must not break a report. */
export async function withTimeout<T>(p: Promise<T>, ms: number, fallback: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p.catch(() => fallback),
      new Promise<T>((r) => (timer = setTimeout(() => r(fallback), ms))),
    ]);
  } finally {
    // A timer left pending keeps the (per-request) handler process alive for
    // its full length: every command would take 30 s.
    clearTimeout(timer);
  }
}

export function historyGaps(
  history: HistoryFile | null,
  targets: LivePriceTarget[],
  currencies: string[],
): { targets: LivePriceTarget[]; currencies: string[] } {
  return {
    targets: targets.filter((t) => !history?.prices[t.key]?.length),
    currencies: currencies.filter((c) => !history?.fx[c]?.length),
  };
}

export function withLiveHistory(
  history: HistoryFile | null,
  live: HistoryFile,
): HistoryFile | null {
  if (!Object.keys(live.prices).length && !Object.keys(live.fx).length) return history;
  return {
    updatedAt: history?.updatedAt ?? live.updatedAt,
    prices: mergeDatedSeries(history?.prices, live.prices),
    fx: mergeDatedSeries(history?.fx, live.fx),
  };
}

/** Accounts deleted on any device (tombstone newer than a re-import). */
function dropDeleted(snap: PortfolioSnapshot) {
  const tomb = snap.deletedAccounts ?? {};
  const removed = new Set(
    snap.accounts
      .filter((a) => {
        const at = tomb[a.id];
        return !!at && !(a.restoredAt && a.restoredAt > at);
      })
      .map((a) => a.id),
  );
  return {
    accounts: snap.accounts.filter((a) => !removed.has(a.id)),
    transactions: snap.transactions.filter((t) => !removed.has(t.accountId)),
  };
}

export async function loadContext(env: NotifyEnv, aiUsageFile?: string): Promise<Context> {
  const raw = `https://raw.githubusercontent.com/${env.pricesRepo}/main/public`;
  const [snapshot, priceFile, history, bondRates] = await Promise.all([
    loadSnapshot(env),
    optional(fetchJson<PriceFile>(`${raw}/prices.json`)),
    optional(fetchJson<HistoryFile>(`${raw}/history.json`)),
    optional(fetchJson<unknown>(`${raw}/bond-rates.json`).then(validateBondRatesFile)),
  ]);

  // Planning prefs (savings goals, forecast settings…) → the lib's storage.
  installLocalStorage();
  applyRemotePrefs(snapshot.prefs);
  await applyPocketPilotCashflow(env);
  const lightyearFees = await applyLightyearFeed(env, snapshot);

  const tickerTypes = new Set(["etf", "stock", "fund"]);
  const targets = snapshot.instruments
    .filter((i) => tickerTypes.has(i.type))
    .map((i) => ({ key: i.key, isin: i.isin ?? i.key, currency: i.currency }));
  const currencies = fxCurrencies(snapshot.instruments, snapshot.transactions);
  const gaps = historyGaps(history, targets, currencies);
  const empty: HistoryFile = { prices: {}, fx: {} };
  const [fxQuotes, priceQuotes, liveHistory] = await Promise.all([
    withTimeout(fetchLiveFx(currencies), 20_000, {} as Record<string, LiveQuote>),
    withTimeout(fetchLivePrices(targets), 30_000, {} as Record<string, LiveQuote>),
    gaps.targets.length || gaps.currencies.length
      ? withTimeout(fetchLiveHistory(gaps.targets, "2y", gaps.currencies), 30_000, empty)
      : Promise.resolve(empty),
  ]);
  snapshot.instruments = snapshot.instruments.map((i) => {
    const type = refinedInstrumentType(i, priceQuotes[i.key]);
    return type ? { ...i, type } : i;
  });

  const ctx = buildContext({
    snapshot,
    priceFile,
    history: withLiveHistory(history, liveHistory),
    bondRates,
    fxQuotes,
    priceQuotes,
    at: new Date(),
    idleCashHuf: env.idleCashHuf,
    reserveGraceDays: env.reserveGraceDays,
  });
  if (lightyearFees?.length) ctx.lightyearFees = lightyearFees;
  if (aiUsageFile) ctx.aiUsage = readAiUsage(aiUsageFile);
  // Only a forecast on "Kilátások alapján" needs it (and then at most every
  // half hour, see loadOutlook). A failed read is null, and said so in the text.
  if (loadForecastSettings().returnSource === "outlook")
    ctx.outlook = await withTimeout(optional(loadOutlook(env)), 15_000, null);
  return ctx;
}

export interface ContextInput {
  snapshot: PortfolioSnapshot;
  priceFile: PriceFile | null;
  history: HistoryFile | null;
  bondRates?: BondRatesFile | null;
  /** Live FX quotes (e.g. EUR) and live instrument quotes, by key. */
  fxQuotes: Record<string, LiveQuote>;
  priceQuotes: Record<string, LiveQuote>;
  at: Date;
  idleCashHuf: number;
  reserveGraceDays: number;
}

/**
 * The whole picture from already loaded inputs — no network. The planning
 * prefs must already be in localStorage (applyRemotePrefs). Kept separate so
 * the tests can run the full pipeline on an invented portfolio.
 */
export function buildContext(input: ContextInput): Context {
  const { snapshot, priceFile, fxQuotes, priceQuotes, at } = input;
  const env = input;
  const { accounts, transactions } = dropDeleted(snapshot);
  const bondRates = input.bondRates ?? null;
  const instruments = withBondRates(snapshot.instruments, bondRates);
  const instMap = new Map(instruments.map((i) => [i.key, i]));
  const liveQuotes = { ...fxQuotes, ...priceQuotes };
  const history = withQuoteCloses(input.history, liveQuotes, toLocalDay(at.getTime()));

  const prices: PriceMap = new Map();
  for (const [k, e] of Object.entries(priceFile?.prices ?? {}))
    if (typeof e?.price === "number") prices.set(k, e.price);
  for (const [k, q] of Object.entries(priceQuotes)) prices.set(k, q.price);
  // Weakest first, like the app: rate implied by the conversions < last daily
  // close in history.json < the committed price file < live quote. Without the
  // two weaker layers a missing source values EUR holdings at 1 HUF/EUR.
  const fx: Record<string, number> = { ...deriveFx(transactions) };
  for (const [ccy, series] of Object.entries(history?.fx ?? {})) {
    const last = series[series.length - 1]?.[1];
    if (typeof last === "number" && last > 0) fx[ccy] = last;
  }
  Object.assign(fx, priceFile?.fx ?? {});
  for (const [k, q] of Object.entries(fxQuotes)) fx[k] = q.price;

  const summary = computePortfolio(accounts, transactions, instMap, prices, fx, at);
  const series = buildValueSeries(
    accounts,
    transactions,
    instMap,
    prices,
    fx,
    history,
    at,
  );
  const dayChange = computeDayChange(
    series,
    accounts,
    transactions,
    instruments,
    prices,
    fx,
    history,
    liveQuotes,
  );

  const goals = snapshot.goals ?? [];
  const goalProgress = computeGoalProgress(goals, transactions, instruments, fx);
  const savingsGoals = loadActiveSavingsGoals();
  const alertState: AlertState = snapshot.alertState ?? {};
  const deletedReminders = new Set(snapshot.deletedReminderIds ?? []);
  const glideVersions = loadGlideVersions();
  const savings = computeSavingsProgress(
    savingsGoals,
    accounts,
    transactions,
    instMap,
    prices,
    fx,
  );
  // Cash set aside for savings goals is not free cash (glide path, idle cash).
  const reserved = reservedCashByAccount(
    savingsGoals,
    toLocalDay(at.getTime()),
    transactions,
    fx,
    undefined,
    savings,
  );
  // Measured against the path the money that actually came in moved
  // (flowPath), or — "target" mode — the day's projection check (targetCheck).
  const today = toLocalDay(at.getTime());
  const budgetHuf = monthlyBudgetHuf(transactions, fx, at);
  const flowed = liveGlideVersions(glideVersions, {
    accounts,
    transactions,
    instruments: instMap,
    fx,
    history,
    summary,
    today,
    reserved,
  });
  const glide = glideStateFrom(
    liveTargetVersions(
      flowed,
      (cfg) => positionsFromSummary(summary, fx, cfg.bondsAtFace, today, loadBrokerFees(), reserved),
      today,
      {
        instruments: instMap,
        cashflows: futureBondCashflows(summary, at, transactions),
        savings,
        dcaGoals: snapshot.goals ?? [],
        budgetHuf,
      },
    ),
    summary,
    fx,
    toLocalDay(at.getTime()),
    undefined,
    reserved,
  );
  const glideConfig = latestConfig(glideVersions);
  // Incoming money not yet distributed — only once the app has switched the
  // tracking on (its start day and the "distributed" marks sync from there).
  const day = toLocalDay(at.getTime());
  const purchase = loadPurchaseAccounts();
  const accountCtx = accountContext({
    summary,
    transactions,
    fx,
    day,
    limits: loadAccountLimits(),
    purchase,
    fees: loadBrokerFees(),
    reserved,
  });
  const refills = computeRefillProgress({
    goals: loadActiveRefills(),
    transactions,
    instruments: instMap,
    fx,
    glide: latestConfig(glideVersions),
    dcaGoals: snapshot.goals ?? [],
    savingsGoals,
    accounts,
    now: at,
  });
  const incomeState = loadIncomeState();
  const income = allocateIncome(
    pendingIncome(
      incomeState
        ? incomeEvents(transactions, instMap, accounts, fx, incomeState.since)
        : [],
      incomeState,
    ),
    savings,
    glideConfig,
    glide,
    accountCtx,
  );
  const baseAlerts = [
    ...missingVenueAlerts(purchase, accounts, day, (k) => instMap.get(k)?.name ?? k),
    ...computeAlerts(
      summary,
      {
        ...DEFAULT_ALERT_CONFIG,
        idleCashHuf: env.idleCashHuf,
        reserveGraceDays: env.reserveGraceDays,
      },
      undefined,
      transactions,
      reservedCashByAccount(savingsGoals, day, transactions, fx, env.reserveGraceDays, savings),
      reserved,
      emergencyReserve(summary, applySkips(loadCashflow(), loadCashflowSkips()), loadCashflowSettings(), reserved).byAccount,
    ),
    ...goalAlerts(goalProgress),
    ...reminderAlerts(
      (snapshot.reminders ?? []).filter((r) => !deletedReminders.has(r.id)),
    ),
    ...savingsGoalAlerts(
      savingsGoals,
      accounts,
      transactions,
      instMap,
      prices,
      fx,
    ),
    ...bondImportAlerts(bondImportReminders(summary, transactions, at)),
    ...(loadCashflowSettings().remind ? cashflowImportAlerts(loadCashflow(), day) : []),
    ...statementAlerts(unmatchedBrokerFlows(loadBrokerFlows(), accounts, transactions)),
    ...incomeAlerts(income),
    ...reserveConflictAlerts(reserveConflicts(savingsGoals, transactions, instMap, fx)),
    ...refillAlerts(refills, budgetHuf, at),
  ].filter((a) => alertState[a.id]?.status !== "dismissed");

  return {
    at,
    snapshot,
    instruments,
    transactions,
    instMap,
    prices,
    fx,
    priceFile,
    history,
    bondRates,
    liveQuotes,
    summary,
    series,
    dayChange,
    alerts: withGlideAlerts(baseAlerts, glide, glideConfig, alertState, {}, accountCtx),
    events: upcomingEvents(summary, at, transactions),
    goalProgress,
    glide,
    glideConfig,
    accountCtx,
    baseAlerts,
    alertState,
    savings,
    refills,
    budgetHuf,
  };
}

/**
 * The full alert list: the base alerts plus the glide path's, the latter from
 * the bot's OWN re-alert state (the app keeps a separate copy; both run the
 * same rule). Alerts dismissed in the app are left out.
 */
export function withGlideAlerts(
  baseAlerts: Alert[],
  glide: AllocationState | null,
  cfg: GlideConfig | undefined,
  alertState: AlertState,
  signals: GlideSignals,
  accounts?: AccountContext,
): Alert[] {
  return [
    ...glideAlerts(glide, cfg, signals, accounts).filter(
      (a) => alertState[a.id]?.status !== "dismissed",
    ),
    ...baseAlerts,
  ];
}
