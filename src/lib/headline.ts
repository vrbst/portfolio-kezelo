import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { toLocalDay } from "./day";
import { useLightyearFile } from "./lightyearFeed";
import {
  useAlertsReadiness,
  useDayChange,
  usePortfolio,
  usePortfolioSummary,
  type AlertsReadiness,
} from "./store";
import type { DayChange } from "./series";

/**
 * The headline (total value, return, today's move) as the dashboard and the
 * sidebar show it. The live total is recomputed by every partial write: price
 * file, FX, securities in bursts, the cloud copy, new Lightyear rows, bond
 * terms, chart history. Those in-between totals are not real, so the headline
 * keeps the last FINAL value (at start-up: the one saved by the previous
 * visit) until everything is in, moves once, and always says which one it is.
 */

/** After this long the hold takes ONE step to the best value so far, then holds again. */
export const MAX_HOLD_MS = 20_000;

const STORE_KEY = "pf-headline";

export interface Headline {
  total: number;
  pl: number;
  returnPct?: number;
  eurHuf?: number;
  dayChange: DayChange | null;
  /** Each account's total, for its own page. */
  accounts?: Record<string, number>;
}

export interface HeadlineState {
  /** null: nothing to show yet (no saved value, data not loaded). */
  shown: Headline | null;
  /** When the shown value was last known to be complete (epoch ms). */
  at?: number;
  /** A fresher value is on its way. */
  pending: boolean;
  /** The time limit's single step was already taken in this hold. */
  stepped: boolean;
  /** Why the settled value is not fully fresh; empty = it is. */
  issues: string[];
}

export interface HeadlineInput {
  current: Headline;
  pending: boolean;
  /** The hold has lasted MAX_HOLD_MS. */
  timedOut: boolean;
  issues: string[];
  now: number;
}

export function settle(prev: HeadlineState, i: HeadlineInput): HeadlineState {
  if (!i.pending) {
    // The time is that of the round's end: a later change without a round
    // (an import, an edit) does not make the prices any fresher.
    const fresh = i.issues.length === 0 && (prev.pending || prev.at == null);
    return { shown: i.current, at: fresh ? i.now : prev.at, pending: false, stepped: false, issues: i.issues };
  }
  if (!prev.shown) return { ...prev, shown: i.current, pending: true, issues: [] };
  if (i.timedOut && !prev.stepped)
    return { ...prev, shown: i.current, pending: true, stepped: true, issues: [] };
  return { ...prev, pending: true, issues: [] };
}

export interface PendingInput {
  pricesLoading: boolean;
  pricesSettled: boolean;
  historySettled: boolean;
  bondRatesSettled: boolean;
  readiness: AlertsReadiness;
  hasSync: boolean;
  feedSettled: boolean;
}

/** Whether anything that can still move the total is on its way. */
export function isPending(p: PendingInput): boolean {
  return (
    p.pricesLoading ||
    !p.pricesSettled ||
    !p.historySettled ||
    !p.bondRatesSettled ||
    p.readiness === "syncing" ||
    (p.hasSync && p.readiness === "ready" && !p.feedSettled)
  );
}

/** The value saved by an earlier visit; its day move is not "today's" on another day. */
export function parseSaved(raw: string | null, now: number): HeadlineState {
  const none: HeadlineState = { shown: null, pending: true, stepped: false, issues: [] };
  if (!raw) return none;
  try {
    const { at, shown } = JSON.parse(raw) as { at?: unknown; shown?: Headline };
    if (typeof at !== "number" || !shown || !Number.isFinite(shown.total) || !Number.isFinite(shown.pl)) return none;
    const sameDay = toLocalDay(new Date(at)) === toLocalDay(new Date(now));
    const dayChange =
      shown.dayChange && !sameDay ? { ...shown.dayChange, note: "legutóbb" } : (shown.dayChange ?? null);
    return { ...none, at, shown: { ...shown, dayChange } };
  } catch {
    return none;
  }
}

function loadSaved(): HeadlineState {
  try {
    return parseSaved(localStorage.getItem(STORE_KEY), Date.now());
  } catch {
    return parseSaved(null, 0);
  }
}

function save(s: HeadlineState) {
  try {
    if (!s.shown) localStorage.removeItem(STORE_KEY);
    else {
      const { dayChange, ...rest } = s.shown;
      const day = dayChange && { ...dayChange, breakdown: undefined };
      localStorage.setItem(STORE_KEY, JSON.stringify({ at: s.at, shown: { ...rest, dayChange: day } }));
    }
  } catch {
    /* ignore */
  }
}

const useHeadlineStore = create<HeadlineState>(loadSaved);

/** What the headline should show now (see HeadlineState). */
export const useHeadline = (): HeadlineState => useHeadlineStore();

/** The live headline values, straight from the store's current data. */
export function useLiveHeadline(): Headline {
  const summary = usePortfolioSummary();
  const eurHuf = usePortfolio((s) => s.fx["EUR"]);
  const dayChange = useDayChange();
  return useMemo(
    () => ({
      total: summary.totalValueHuf,
      pl: summary.totalPlHuf,
      returnPct: summary.totalReturnPct,
      eurHuf,
      dayChange,
      accounts: Object.fromEntries(summary.accounts.map((a) => [a.account.id, a.totalValueHuf])),
    }),
    [summary, eurHuf, dayChange],
  );
}

/** What is not fresh once everything has answered. */
function useIssues(): string[] {
  const summary = usePortfolioSummary();
  const failed = usePortfolio((s) => s.failedQuotes);
  const manual = usePortfolio((s) => s.manualPrices);
  const instruments = usePortfolio((s) => s.instruments);
  const offline = useAlertsReadiness() === "offline";
  const hasSync = usePortfolio((s) => s.syncTarget != null);
  const feedError = useLightyearFile().error != null;
  return useMemo(() => {
    const held = new Set(summary.accounts.flatMap((a) => a.holdings.map((h) => h.instrumentKey)));
    const names = new Map(instruments.map((i) => [i.key, i.ticker || i.name]));
    const old = failed
      .filter((k) => !names.has(k) || (held.has(k) && !(k in manual)))
      .map((k) => names.get(k) ?? `${k}/HUF`);
    const out: string[] = [];
    if (old.length) out.push(`Nem jött friss árfolyam: ${old.join(", ")}.`);
    if (offline) out.push("A felhőben tárolt adatot nem sikerült elérni.");
    else if (hasSync && feedError) out.push("A Lightyear-adatot nem sikerült beolvasni.");
    return out;
  }, [summary, failed, manual, instruments, offline, hasSync, feedError]);
}

/** Feeds the shared headline; mounted once, at the app's root. */
export function HeadlineKeeper() {
  const loaded = usePortfolio((s) => s.loaded);
  const empty = usePortfolio((s) => s.accounts.length === 0);
  const pricesLoading = usePortfolio((s) => s.pricesLoading);
  const pricesSettled = usePortfolio((s) => s.pricesSettled);
  const historySettled = usePortfolio((s) => s.historySettled);
  const bondRatesSettled = usePortfolio((s) => s.bondRatesSettled);
  const feedSettled = usePortfolio((s) => s.feedSettled);
  const hasSync = usePortfolio((s) => s.syncTarget != null);
  const readiness = useAlertsReadiness();
  const current = useLiveHeadline();
  const issues = useIssues();
  const pending = isPending({
    pricesLoading,
    pricesSettled,
    historySettled,
    bondRatesSettled,
    readiness,
    hasSync,
    feedSettled,
  });

  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!loaded || !pending) return;
    const t = setTimeout(() => setTimedOut(true), MAX_HOLD_MS);
    return () => {
      clearTimeout(t);
      setTimedOut(false);
    };
  }, [loaded, pending]);

  // Layout effect: the held value is in place before the first paint.
  useLayoutEffect(() => {
    if (!loaded) return;
    if (empty) {
      // No data (or all of it deleted): nothing personal may stay behind.
      const none = parseSaved(null, 0);
      useHeadlineStore.setState(none, true);
      save(none);
      return;
    }
    const next = settle(useHeadlineStore.getState(), { current, pending, timedOut, issues, now: Date.now() });
    useHeadlineStore.setState(next, true);
    // Only a complete value is worth showing at the next start.
    if (!next.pending && next.issues.length === 0) save(next);
  }, [loaded, empty, current, pending, timedOut, issues]);

  return null;
}
