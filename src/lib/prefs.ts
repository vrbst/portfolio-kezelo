// Syncable planning preferences: target allocation, glide path, forecast
// settings, savings goals and price-symbol overrides.
// Each field carries an updatedAt stamp and merges last-write-wins across
// devices. Secrets (sync token, AI key) live under separate localStorage keys
// and are NEVER part of this.

import { loadAllocationSettings, type AllocationSettings } from "./allocation";
import {
  loadForecastSettings,
  loadForecastSnapshots,
  mergeForecastSnapshots,
  type ForecastSettings,
  type ForecastSnapshot,
} from "./forecast";
import { loadSavingsGoals, type SavingsGoal } from "./savings";
import {
  loadGlideVersions,
  mergeGlideVersions,
  type GlideConfig,
} from "./glidePath";
import { loadIncomeState, mergeIncomeState, type IncomeState } from "./incomeFlow";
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
import type { AccountLimits, PurchaseAccounts } from "./accountRules";
import { loadNewsSeen, mergeNewsSeen } from "./newsSeen";
import {
  loadCashflow,
  loadCashflowSettings,
  loadCashflowSkips,
  mergeCashflow,
  type CashflowMonth,
  type CashflowSettings,
  type CashflowSkip,
} from "./cashflow";
import { loadRefills, type RefillGoal } from "./refillStore";

export interface StampedPref<T> {
  /** ISO timestamp of the last local edit — newer wins in a sync merge. */
  updatedAt: string;
  value: T;
}

export interface SyncedPrefs {
  /** null value = the user deleted the targets (the delete must sync too). */
  allocation?: StampedPref<AllocationSettings | null>;
  forecast?: StampedPref<ForecastSettings>;
  /** Monthly forecast snapshots (előrejelzés vs. valóság) — merged as a union. */
  forecastSnapshots?: StampedPref<ForecastSnapshot[]>;
  savings?: StampedPref<SavingsGoal[]>;
  /** Manual ISIN -> Yahoo symbol overrides for live prices. */
  symbols?: StampedPref<Record<string, string>>;
  /** Glide-path configuration versions — append-only, merged as a union. */
  glidePath?: StampedPref<GlideConfig[]>;
  /** Incoming-money tracking: start day + ids marked distributed — a union. */
  income?: StampedPref<IncomeState | null>;
  /** Buy / sell cost per broker (account provider). */
  brokerFees?: StampedPref<BrokerFees>;
  /** The monthly plan's goal order. */
  planOrder?: StampedPref<PlanOrder>;
  /** Per-account limits (no outflow until / no deposit from). */
  accountLimits?: StampedPref<AccountLimits>;
  /** Dated account for new buys, per instrument. */
  purchaseAccounts?: StampedPref<PurchaseAccounts>;
  /** Month-end leftover: reminder and pull-forward settings. */
  leftover?: StampedPref<LeftoverSettings>;
  /** Market-news digests already read (any device) — merged as a union. */
  newsSeen?: StampedPref<string[]>;
  moveAlerts?: StampedPref<MoveAlertSettings>;
  /** Telegram notifications: which, how and when (the bot reads it too). */
  notify?: StampedPref<NotifySettings>;
  /** Monthly income / spending sums from 1Money exports — merged per month. */
  cashflow?: StampedPref<CashflowMonth[]>;
  cashflowSettings?: StampedPref<CashflowSettings>;
  /** Refill goals (Visszapótlás): withdrawals to put back. */
  refill?: StampedPref<RefillGoal[]>;
  /** Single 1Money items the user took out of the figures (no notes). */
  cashflowSkips?: StampedPref<CashflowSkip[]>;
}

export type PrefKind =
  | "allocation"
  | "forecast"
  | "forecastSnapshots"
  | "savings"
  | "symbols"
  | "glidePath"
  | "income"
  | "brokerFees"
  | "planOrder"
  | "accountLimits"
  | "purchaseAccounts"
  | "leftover"
  | "newsSeen"
  | "moveAlerts"
  | "notify"
  | "cashflow"
  | "cashflowSettings"
  | "cashflowSkips"
  | "refill";

const KINDS: PrefKind[] = [
  "allocation",
  "forecast",
  "forecastSnapshots",
  "savings",
  "symbols",
  "glidePath",
  "income",
  "brokerFees",
  "planOrder",
  "accountLimits",
  "purchaseAccounts",
  "leftover",
  "newsSeen",
  "moveAlerts",
  "notify",
  "cashflow",
  "cashflowSettings",
  "cashflowSkips",
  "refill",
];

const VALUE_KEY: Record<PrefKind, string> = {
  allocation: "pf-allocation",
  forecast: "pf-forecast",
  forecastSnapshots: "pf-forecast-snapshots",
  savings: "pf-savings",
  symbols: "portfolio.symbolOverrides",
  glidePath: "pf-glidepath",
  income: "pf-income",
  brokerFees: "pf-broker-fees",
  planOrder: "pf-plan-order",
  accountLimits: "pf-account-limits",
  purchaseAccounts: "pf-purchase-accounts",
  leftover: "pf-leftover",
  newsSeen: "pf-news-seen",
  moveAlerts: "pf-move-alerts",
  notify: "pf-notify",
  cashflow: "pf-cashflow",
  cashflowSettings: "pf-cashflow-settings",
  cashflowSkips: "pf-cashflow-skips",
  refill: "pf-refill",
};
const STAMP_KEY: Record<PrefKind, string> = {
  allocation: "pf-allocation-updated",
  forecast: "pf-forecast-updated",
  forecastSnapshots: "pf-forecast-snapshots-updated",
  savings: "pf-savings-updated",
  symbols: "portfolio.symbolOverrides-updated",
  glidePath: "pf-glidepath-updated",
  income: "pf-income-updated",
  brokerFees: "pf-broker-fees-updated",
  planOrder: "pf-plan-order-updated",
  accountLimits: "pf-account-limits-updated",
  purchaseAccounts: "pf-purchase-accounts-updated",
  leftover: "pf-leftover-updated",
  newsSeen: "pf-news-seen-updated",
  moveAlerts: "pf-move-alerts-updated",
  notify: "pf-notify-updated",
  cashflow: "pf-cashflow-updated",
  cashflowSettings: "pf-cashflow-settings-updated",
  cashflowSkips: "pf-cashflow-skips-updated",
  refill: "pf-refill-updated",
};

// Loaders read the current local value for the snapshot (no cross-module cycle
// at eval time — these run only inside collectPrefs).
const LOADERS: Record<PrefKind, () => unknown> = {
  allocation: loadAllocationSettings,
  forecast: loadForecastSettings,
  forecastSnapshots: loadForecastSnapshots,
  savings: loadSavingsGoals,
  glidePath: loadGlideVersions,
  income: loadIncomeState,
  brokerFees: loadBrokerFees,
  planOrder: loadPlanOrder,
  accountLimits: loadAccountLimits,
  purchaseAccounts: loadPurchaseAccounts,
  leftover: loadLeftoverSettings,
  newsSeen: loadNewsSeen,
  moveAlerts: loadMoveAlertSettings,
  notify: loadNotifySettings,
  cashflow: loadCashflow,
  cashflowSettings: loadCashflowSettings,
  cashflowSkips: loadCashflowSkips,
  refill: loadRefills,
  // Read directly (not via prices.ts): prices.ts imports this module at load.
  symbols: () => {
    try {
      return JSON.parse(localStorage.getItem(VALUE_KEY.symbols) ?? "{}");
    } catch {
      return {};
    }
  },
};

/** Fired on every pref change; detail.source tells a local edit from a sync pull. */
export const PREFS_EVENT = "pf-prefs-changed";

export type PrefsEventSource = "local" | "remote";

function emit(source: PrefsEventSource) {
  try {
    window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: { source } }));
  } catch {
    /* non-browser environment */
  }
}

/** localStorage keys (value + stamp) of every synced planning pref. */
export function syncedPrefKeys(): string[] {
  return KINDS.flatMap((kind) => [VALUE_KEY[kind], STAMP_KEY[kind]]);
}

/**
 * Remove every synced planning pref from this device (goals, glide path,
 * allocation targets, forecast…): part of "delete all data". Settings that
 * aren't data (look, privacy mode) and secrets stay. Fires the change event as
 * a "remote" one so open views reload — and nothing is pushed anywhere.
 */
export function clearSyncedPrefs() {
  try {
    for (const key of syncedPrefKeys()) localStorage.removeItem(key);
    // Kept per device, but personal all the same (cashflowItems.ts, brokerFlows.ts).
    for (const key of ["pf-broker-flows", "pf-cashflow-remote"]) localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  emit("remote");
}

/** Called by the save functions after a real local change. */
export function touchPref(kind: PrefKind) {
  try {
    localStorage.setItem(STAMP_KEY[kind], new Date().toISOString());
  } catch {
    /* ignore */
  }
  emit("local");
}

function stampOf(kind: PrefKind): string | null {
  try {
    return localStorage.getItem(STAMP_KEY[kind]);
  } catch {
    return null;
  }
}

/** The current local prefs for the sync snapshot (undefined = nothing set). */
export function collectPrefs(): SyncedPrefs | undefined {
  const out: SyncedPrefs = {};
  for (const kind of KINDS) {
    let at = stampOf(kind);
    try {
      // Pre-existing data from before prefs were synced: value without a
      // stamp — stamp it once so it takes part in the merge from now on.
      if (!at && localStorage.getItem(VALUE_KEY[kind]) != null) {
        at = new Date().toISOString();
        localStorage.setItem(STAMP_KEY[kind], at);
      }
    } catch {
      /* ignore */
    }
    if (!at) continue;
    (out as Record<string, StampedPref<unknown>>)[kind] = {
      updatedAt: at,
      value: LOADERS[kind](),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function newer<T>(
  a: StampedPref<T> | undefined,
  b: StampedPref<T> | undefined,
): StampedPref<T> | undefined {
  if (!a) return b;
  if (!b) return a;
  // Tie → b: callers pass the side that should win draws as `over`.
  return a.updatedAt > b.updatedAt ? a : b;
}

/**
 * Kinds merged as a UNION instead of last-write-wins: append-only histories
 * where two devices each add entries and neither may wipe the other's.
 */
const UNION: Partial<Record<PrefKind, (a: unknown, b: unknown) => unknown>> = {
  forecastSnapshots: (a, b) =>
    mergeForecastSnapshots(
      a as ForecastSnapshot[] | null,
      b as ForecastSnapshot[] | null,
    ),
  glidePath: (a, b) =>
    mergeGlideVersions(a as GlideConfig[] | null, b as GlideConfig[] | null),
  income: (a, b) =>
    mergeIncomeState(a as IncomeState | null, b as IncomeState | null),
  newsSeen: (a, b) => mergeNewsSeen(a, b),
  cashflow: (a, b) => mergeCashflow(a, b),
};

/** Per-field last-write-wins merge; `over` wins timestamp ties. */
export function mergePrefs(
  base: SyncedPrefs | undefined,
  over: SyncedPrefs | undefined,
): SyncedPrefs | undefined {
  if (!base) return over;
  if (!over) return base;
  const b = base as Record<string, StampedPref<unknown>>;
  const o = over as Record<string, StampedPref<unknown>>;
  const out = {} as Record<string, StampedPref<unknown>>;
  // Kinds this build doesn't know (added by a newer app version) are merged
  // too, last-write-wins — dropping them would wipe that setting from the
  // cloud copy the moment an outdated device pushes.
  const kinds = new Set([...KINDS, ...Object.keys(b), ...Object.keys(o)]);
  for (const kind of kinds) {
    const union = UNION[kind as PrefKind];
    if (union && b[kind] && o[kind]) {
      out[kind] = {
        updatedAt:
          b[kind].updatedAt > o[kind].updatedAt
            ? b[kind].updatedAt
            : o[kind].updatedAt,
        value: union(b[kind].value, o[kind].value),
      };
      continue;
    }
    const merged = newer(b[kind], o[kind]);
    if (merged) out[kind] = merged;
  }
  return Object.keys(out).length ? (out as SyncedPrefs) : undefined;
}

/**
 * Write remote prefs that are strictly newer than the local copy into
 * localStorage. Fires PREFS_EVENT (source: "remote") when anything changed,
 * so open pages reload their settings state.
 */
export function applyRemotePrefs(remote: SyncedPrefs | undefined): boolean {
  if (!remote) return false;
  const r = remote as Record<string, StampedPref<unknown>>;
  let changed = false;
  for (const kind of KINDS) {
    const pref = r[kind];
    if (!pref || typeof pref.updatedAt !== "string") continue;
    const local = stampOf(kind);
    const union = UNION[kind];
    if (union && local) {
      // Union kinds: add whatever the remote has that we don't, regardless
      // of which side is newer; keep the later stamp.
      try {
        const raw = localStorage.getItem(VALUE_KEY[kind]);
        const merged = JSON.stringify(
          union(raw ? JSON.parse(raw) : null, pref.value),
        );
        if (merged !== raw) {
          localStorage.setItem(VALUE_KEY[kind], merged);
          changed = true;
        }
        if (pref.updatedAt > local)
          localStorage.setItem(STAMP_KEY[kind], pref.updatedAt);
      } catch {
        /* ignore */
      }
      continue;
    }
    if (local && local >= pref.updatedAt) continue;
    try {
      if (pref.value == null) localStorage.removeItem(VALUE_KEY[kind]);
      else localStorage.setItem(VALUE_KEY[kind], JSON.stringify(pref.value));
      localStorage.setItem(STAMP_KEY[kind], pref.updatedAt);
      changed = true;
    } catch {
      /* ignore */
    }
  }
  if (changed) emit("remote");
  return changed;
}
