import { create } from "zustand";
import { db, getMeta, setMeta } from "./db";
import type { Account, Instrument, Transaction } from "./model";
import type { ParsedImport } from "./parsers";
import { matchExisting } from "./parsers/match";
import {
  computePortfolio,
  deriveFx,
  type PortfolioSummary,
  type PriceMap,
} from "./portfolio";
import {
  loadPriceFile,
  loadHistoryFile,
  fetchLiveFx,
  fetchLivePrices,
  fetchLiveHistory,
  fxCurrencies,
  mergeDatedSeries,
  refinedInstrumentType,
  type PriceFile,
  type HistoryFile,
  type LiveQuote,
} from "./prices";
import { loadBondRatesFile, type BondRatesFile } from "./bondRates";
import {
  loadSyncConfig,
  saveSyncConfig,
  loadAutoSync,
  saveAutoSync,
  type SyncConfig,
  type PortfolioSnapshot,
} from "./sync";
import { buildSyncTarget, type SyncTarget } from "./remote";
import { pushSnapshot, readSnapshot } from "./remote/snapshot";
import type { BackupFile } from "./backup";
import { backupToSnapshot } from "./backupRestore";
import {
  loadAlertConfig,
  saveIdleCashThreshold,
  saveTbszCheck,
  saveReserveGraceDays,
  reconcileAlertState,
  REMINDER_ALERT_PREFIX,
  type Alert,
  type AlertState,
  type AlertConfig,
  type Reminder,
} from "./alerts";
import {
  collectPrefs,
  applyRemotePrefs,
  clearSyncedPrefs,
  PREFS_EVENT,
} from "./prefs";
import { type Goal } from "./goals";
import type { GlideSignals } from "./rebalance";
import {
  mergeTombstones,
  dropDeletedAccounts,
  purgeAccountsFromDb,
  pruneAlertState,
  unionIds,
  unionSnapshots,
  mergeTransactions,
  unionAccounts,
  keepLocalRaw,
} from "./syncMerge";

// Hooks live in storeHooks.ts; re-exported so `from "./store"` keeps working.
export * from "./storeHooks";

interface PortfolioState {
  loaded: boolean;
  accounts: Account[];
  instruments: Instrument[];
  transactions: Transaction[];
  /** instrument key -> current price (instrument ccy). */
  prices: PriceMap;
  /** currency -> HUF per 1 unit. */
  fx: Record<string, number>;
  /** Last loaded committed snapshot (for symbol/currency display). */
  priceFile: PriceFile | null;
  /** Daily price/FX history for the value chart (from public/history.json). */
  historyFile: HistoryFile | null;
  bondRates: BondRatesFile | null;
  /** Live quotes (Worker→Yahoo): instrument key -> price (instrument ccy). */
  livePrices: Record<string, number>;
  /**
   * Latest live quotes with daily-move context (previous close, intraday
   * curve, trading session). Keyed by instrument key, FX by currency ("EUR").
   */
  liveQuotes: Record<string, LiveQuote>;
  /**
   * TEMPORARY manual price overrides (instrument key -> price, instrument ccy).
   * A manual price beats everything, but is dropped automatically as soon as a
   * fresh live quote arrives for that instrument — it patches a stale/missing
   * quote, it never silently overrides a working feed. Device-local, not synced.
   */
  manualPrices: Record<string, number>;
  /** Set (price) or clear (null) a temporary manual price for an instrument. */
  setManualPrice: (key: string, price: number | null) => Promise<void>;
  /** ISO timestamp shown in the UI. */
  priceUpdatedAt?: string;
  pricesLoading: boolean;
  /** True once a price round (file, FX, every security) has finished this session. */
  pricesSettled: boolean;
  /** Held securities and currencies the last price round got no live quote for. */
  failedQuotes: string[];
  /** The start-up's other sources have answered (or failed): see lib/headline.ts. */
  historySettled: boolean;
  bondRatesSettled: boolean;
  feedSettled: boolean;

  /** Alert history (seen / dismissed), synced. Keyed by stable alert id. */
  alertState: AlertState;
  /** Tombstones: history records removed on purpose, never re-added. */
  deletedAlertIds: string[];
  /** Per-device alert config (idle-cash threshold). */
  alertConfig: AlertConfig;
  /** Fold the current active alerts into the synced history (persists if changed). */
  reconcileAlerts: (active: Alert[]) => void;
  dismissAlert: (alert: Alert) => Promise<void>;
  restoreAlert: (id: string) => Promise<void>;
  setIdleCashThreshold: (huf: number) => void;
  setTbszCheckEnabled: (enabled: boolean) => void;
  /** Days before a goal's date from which its set-aside cash is not idle. */
  setReserveGraceDays: (days: number) => void;

  /** Fixed savings goals (DCA), synced. */
  goals: Goal[];
  /** Ids of deleted goals (tombstones) so a delete survives a sync merge. */
  deletedGoalIds: string[];
  addGoal: (goal: Omit<Goal, "id" | "createdAt">) => Promise<void>;
  updateGoal: (id: string, patch: Partial<Goal>) => Promise<void>;
  removeGoal: (id: string) => Promise<void>;

  /** User-created reminders (to-dos), synced. */
  reminders: Reminder[];
  /** Tombstones so a dismissed reminder never comes back from the cloud. */
  deletedReminderIds: string[];
  addReminder: (r: Omit<Reminder, "id" | "createdAt">) => Promise<void>;
  removeReminder: (id: string) => Promise<void>;

  /**
   * Glide-path re-alert state (last alerted distance per out-of-band bucket).
   * Device-local, NOT synced: the Telegram bot keeps its own copy and runs the
   * same rule (rebalance.ts → updateGlideSignals).
   */
  glideSignals: GlideSignals;
  setGlideSignals: (s: GlideSignals) => void;

  /** Privacy mode: blur all Ft/EUR amounts and quantities (percentages stay). */
  privacy: boolean;
  togglePrivacy: () => void;

  load: () => Promise<void>;
  importParsed: (parsed: ParsedImport) => Promise<{
    added: number;
    skipped: number;
    /** Stored rows rewritten (a maturity once booked as interest). */
    fixed: number;
  }>;
  updateAccount: (id: string, patch: Partial<Account>) => Promise<void>;
  /** Account tombstones (id -> deletedAt), synced so a delete propagates. */
  deletedAccounts: Record<string, string>;
  /** Delete an account with all its transactions (tombstoned for sync). */
  removeAccount: (id: string) => Promise<void>;
  updateInstrument: (key: string, patch: Partial<Instrument>) => Promise<void>;
  setPrices: (prices: PriceMap, fx?: Record<string, number>) => void;
  refreshPrices: () => Promise<void>;
  /** Load committed + live daily history for the value chart (held ETFs). */
  refreshHistory: () => Promise<void>;
  clearAll: () => Promise<void>;

  // ---- Cross-device sync (private GitHub repo) ----
  syncConfig: SyncConfig | null;
  /** Where this device syncs, derived from the config; null = no sync. */
  syncTarget: SyncTarget | null;
  syncing: boolean;
  lastSyncedAt?: string;
  /**
   * True once this device reflects the cloud copy (or has no sync set up).
   * Anything that seeds a synced setting from local defaults waits for this —
   * seeding before the pull would create a fresh "newest" version that
   * overrides the real one on every device.
   */
  cloudChecked: boolean;
  /** Auto-push to the cloud after imports and edits. */
  autoSync: boolean;
  /** Message from the last failed auto-push, if any. */
  syncError?: string;
  setSyncConfig: (config: SyncConfig | null) => void;
  setAutoSync: (enabled: boolean) => void;
  pushToCloud: () => Promise<void>;
  pullFromCloud: () => Promise<{ added: number }>;
  /**
   * Merge a backup file into the current data: what it holds is restored
   * (accounts, transactions, goals, prefs…), nothing added since is deleted.
   */
  restoreBackup: (backup: BackupFile) => Promise<{ added: number }>;
  /** On startup: pull automatically if the cloud copy is newer than ours. */
  startupSync: () => Promise<void>;

  instrumentMap: () => Map<string, Instrument>;
  summary: () => PortfolioSummary;
}

const PRIVACY_KEY = "pf-privacy";
function loadPrivacy(): boolean {
  try {
    return localStorage.getItem(PRIVACY_KEY) === "1";
  } catch {
    return false;
  }
}
function savePrivacy(v: boolean) {
  try {
    localStorage.setItem(PRIVACY_KEY, v ? "1" : "0");
  } catch {
    /* ignore */
  }
}

/**
 * Layer prices by freshness: committed snapshot < live quotes < manual override
 * (later wins). Live fills in fresh intraday values over the committed
 * snapshot; a manual price is a temporary user-entered patch that refreshPrices
 * drops as soon as a live quote lands for the same instrument.
 */
function buildPriceMap(
  file: PriceFile | null,
  live: Record<string, number>,
  manual: Record<string, number> = {},
): PriceMap {
  const map: PriceMap = new Map();
  if (file) {
    for (const [key, entry] of Object.entries(file.prices)) {
      if (typeof entry?.price === "number") map.set(key, entry.price);
    }
  }
  for (const [key, price] of Object.entries(live)) map.set(key, price);
  for (const [key, price] of Object.entries(manual)) map.set(key, price);
  return map;
}

function buildSnapshot(s: PortfolioState): PortfolioSnapshot {
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    accounts: s.accounts,
    instruments: s.instruments,
    // Strip the raw statement rows: nothing reads them, and they multiply the
    // snapshot size (the GitHub contents API stops returning files over 1 MB).
    transactions: s.transactions.map(({ raw: _raw, ...t }) => t),
    alertState: s.alertState,
    goals: s.goals,
    deletedGoalIds: s.deletedGoalIds,
    deletedAccounts: s.deletedAccounts,
    reminders: s.reminders,
    deletedReminderIds: s.deletedReminderIds,
    deletedAlertIds: s.deletedAlertIds,
    // Planning prefs (allocation targets, forecast settings) — read straight
    // from localStorage; the token and the AI key are separate keys, never here.
    prefs: collectPrefs(),
  };
}

/** Overwrite local state + IndexedDB with a (already merged) snapshot. */
async function applySnapshotLocal(
  set: (partial: Partial<PortfolioState>) => void,
  get: () => PortfolioState,
  snap: PortfolioSnapshot,
) {
  const deletedGoalIds = snap.deletedGoalIds ?? [];
  const deletedReminderIds = snap.deletedReminderIds ?? [];
  const deletedAlertIds = snap.deletedAlertIds ?? [];
  const deletedAccounts = snap.deletedAccounts ?? {};
  const transactions = keepLocalRaw(snap.transactions, get().transactions);
  await purgeAccountsFromDb(
    dropDeletedAccounts(get().accounts, get().transactions, deletedAccounts)
      .removedIds,
  );
  await Promise.all([
    db.accounts.bulkPut(snap.accounts),
    db.instruments.bulkPut(snap.instruments),
    db.transactions.bulkPut(transactions),
    setMeta("deletedAccounts", deletedAccounts),
    setMeta("alertState", snap.alertState ?? {}),
    setMeta("goals", snap.goals ?? []),
    setMeta("deletedGoalIds", deletedGoalIds),
    setMeta("reminders", snap.reminders ?? []),
    setMeta("deletedReminderIds", deletedReminderIds),
    setMeta("deletedAlertIds", deletedAlertIds),
  ]);
  // Planning prefs: only a strictly newer remote copy overwrites localStorage.
  applyRemotePrefs(snap.prefs);
  const s = get();
  set({
    accounts: snap.accounts,
    instruments: snap.instruments,
    transactions,
    deletedAccounts,
    alertState: snap.alertState ?? {},
    goals: snap.goals ?? [],
    deletedGoalIds,
    reminders: snap.reminders ?? [],
    deletedReminderIds,
    deletedAlertIds,
    prices: buildPriceMap(s.priceFile, s.livePrices, s.manualPrices),
    fx: { ...deriveFx(snap.transactions), ...s.fx },
  });
}

/** Merge a remote snapshot into local state + IndexedDB. Returns # new txs. */
async function mergeSnapshot(
  set: (partial: Partial<PortfolioState>) => void,
  get: () => PortfolioState,
  snap: PortfolioSnapshot,
  sha?: string,
): Promise<number> {
  const s = get();

  // Local wins per id, except a remote "redemption" replaces a local
  // "interest" row (the import's rewrite must propagate — see mergeTransactions).
  const mergedTxs = mergeTransactions(snap.transactions, s.transactions);

  // Remote wins so instrument edits (e.g. bond series terms) propagate across
  // devices, mirroring the account-merge policy below.
  const instByKey = new Map(s.instruments.map((i) => [i.key, i]));
  for (const i of snap.instruments ?? []) instByKey.set(i.key, i);
  const instruments = [...instByKey.values()];

  // Accounts: remote wins so TBSZ labels / edits propagate across devices
  // (the latest re-import of either copy is kept — see unionAccounts).
  const mergedAccounts = unionAccounts(s.accounts, snap.accounts);

  // Account deletions from either device drop the account with its txs.
  const deletedAccounts = mergeTombstones(
    s.deletedAccounts,
    snap.deletedAccounts,
  );
  const {
    accounts,
    transactions,
    removedIds: removedAccountIds,
  } = dropDeletedAccounts(
    mergedAccounts,
    mergedTxs,
    deletedAccounts,
  );
  const localTxIds = new Set(s.transactions.map((t) => t.id));
  const added = transactions.filter((t) => !localTxIds.has(t.id)).length;

  // Goals: merge by id, remote wins — then drop anything a tombstone (from
  // either device) marks deleted, so a delete propagates instead of bouncing back.
  const deletedGoalIds = [
    ...new Set([...s.deletedGoalIds, ...(snap.deletedGoalIds ?? [])]),
  ];
  const deleted = new Set(deletedGoalIds);
  const goalById = new Map(s.goals.map((g) => [g.id, g]));
  for (const g of snap.goals ?? []) goalById.set(g.id, g);
  const goals = [...goalById.values()].filter((g) => !deleted.has(g.id));

  // Reminders: merge by id, remote wins, tombstones drop dismissed ones.
  // Alert history: remote wins per-id (mirrors the account merge), minus the
  // records of reminders that are gone.
  const deletedReminderIds = [
    ...new Set([...s.deletedReminderIds, ...(snap.deletedReminderIds ?? [])]),
  ];
  const deletedRem = new Set(deletedReminderIds);
  const remById = new Map(s.reminders.map((r) => [r.id, r]));
  for (const r of snap.reminders ?? []) remById.set(r.id, r);
  const reminders = [...remById.values()].filter((r) => !deletedRem.has(r.id));
  const deletedAlertIds = unionIds(s.deletedAlertIds, snap.deletedAlertIds);
  const alertState = pruneAlertState(
    { ...s.alertState, ...(snap.alertState ?? {}) },
    reminders,
    deletedAlertIds,
  );

  // Planning prefs: only a strictly newer remote copy overwrites localStorage.
  applyRemotePrefs(snap.prefs);

  await purgeAccountsFromDb(removedAccountIds);
  await Promise.all([
    db.accounts.bulkPut(accounts),
    db.instruments.bulkPut(instruments),
    db.transactions.bulkPut(transactions),
    setMeta("deletedAccounts", deletedAccounts),
    setMeta("alertState", alertState),
    setMeta("goals", goals),
    setMeta("deletedGoalIds", deletedGoalIds),
    setMeta("reminders", reminders),
    setMeta("deletedReminderIds", deletedReminderIds),
    setMeta("deletedAlertIds", deletedAlertIds),
    // Remember the remote version we now reflect, so startupSync can tell
    // whether a later cloud copy is genuinely different.
    ...(sha ? [setMeta("lastPulledSha", sha)] : []),
  ]);

  set({
    accounts,
    instruments,
    transactions,
    deletedAccounts,
    alertState,
    goals,
    deletedGoalIds,
    reminders,
    deletedReminderIds,
    deletedAlertIds,
    prices: buildPriceMap(s.priceFile, s.livePrices, s.manualPrices),
    fx: { ...deriveFx(transactions), ...s.fx },
  });
  // A security this device hasn't seen has no live quote or chart history yet —
  // fetch them now (as after an import) instead of at the next 5-minute poll.
  const known = new Set(s.instruments.map((i) => i.key));
  if (instruments.some((i) => !known.has(i.key))) {
    void get().refreshPrices();
    void get().refreshHistory();
  }
  return added;
}

const SNAPSHOT_WAIT_MS = 1500;

/** The promise's value, or null if it takes longer than `ms`. */
function withTimeout<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  return Promise.race([
    p,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

// True once a live FX fetch succeeded this session — see refreshPrices.
let liveFxThisSession = false;

// Price rounds in flight: a new security starts one while another still runs,
// and the prices are only settled when the last of them has ended.
let openRounds = 0;

// Debounced background auto-push: coalesces a burst of imports/edits into one
// upload a couple of seconds after the last change.
let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAutoSync(
  set: (partial: Partial<PortfolioState>) => void,
  get: () => PortfolioState,
) {
  const s = get();
  if (!s.syncTarget || !s.autoSync) return;
  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(async () => {
    autoSyncTimer = null;
    const st = get();
    if (!st.syncTarget || !st.autoSync) return;
    if (st.syncing) {
      scheduleAutoSync(set, get); // a push is in flight — try again shortly
      return;
    }
    try {
      await st.pushToCloud();
    } catch (e) {
      set({ syncError: (e as Error).message });
    }
  }, 2500);
}

export const usePortfolio = create<PortfolioState>((set, get) => ({
  loaded: false,
  accounts: [],
  instruments: [],
  transactions: [],
  prices: new Map(),
  fx: {},
  priceFile: null,
  historyFile: null,
  bondRates: null,
  livePrices: {},
  liveQuotes: {},
  manualPrices: {},
  priceUpdatedAt: undefined,
  pricesLoading: false,
  pricesSettled: false,
  failedQuotes: [],
  historySettled: false,
  bondRatesSettled: false,
  feedSettled: false,
  alertState: {},
  alertConfig: loadAlertConfig(),
  goals: [],
  deletedGoalIds: [],
  deletedAccounts: {},
  reminders: [],
  deletedReminderIds: [],
  deletedAlertIds: [],
  glideSignals: {},
  setGlideSignals: (glideSignals) => {
    set({ glideSignals });
    void setMeta("glideSignals", glideSignals);
  },
  privacy: loadPrivacy(),
  togglePrivacy: () => {
    const v = !get().privacy;
    savePrivacy(v);
    set({ privacy: v });
  },
  syncConfig: loadSyncConfig(),
  syncTarget: buildSyncTarget(loadSyncConfig()),
  syncing: false,
  lastSyncedAt: undefined,
  cloudChecked: loadSyncConfig() == null,
  autoSync: loadAutoSync(),
  syncError: undefined,

  load: async () => {
    const [
      accounts,
      instruments,
      transactions,
      savedFx,
      alertState,
      goals,
      deletedGoalIds,
      reminders,
      deletedReminderIds,
      deletedAlertIds,
      manualPrices,
      deletedAccounts,
      glideSignals,
      priceFile,
      historyFile,
    ] = await Promise.all([
      db.accounts.toArray(),
      db.instruments.toArray(),
      db.transactions.toArray(),
      getMeta<Record<string, number>>("fx"),
      getMeta<AlertState>("alertState"),
      getMeta<Goal[]>("goals"),
      getMeta<string[]>("deletedGoalIds"),
      getMeta<Reminder[]>("reminders"),
      getMeta<string[]>("deletedReminderIds"),
      getMeta<string[]>("deletedAlertIds"),
      getMeta<Record<string, number>>("manualPriceOverrides"),
      getMeta<Record<string, string>>("deletedAccounts"),
      getMeta<GlideSignals>("glideSignals"),
      // The committed snapshots are same-origin static files: with them in the
      // first paint the cards show (slightly old) numbers at once, and the
      // live fetch only refines them. Capped, so a stalled request cannot hold
      // the skeleton.
      withTimeout(loadPriceFile(), SNAPSHOT_WAIT_MS),
      withTimeout(loadHistoryFile(), SNAPSHOT_WAIT_MS),
    ]);
    // The OLD (permanent) manual-price feature was removed — drop its leftover
    // meta so it can never override the automatic price again. The current
    // "manualPriceOverrides" key is the temporary variant that auto-clears on
    // the next live quote.
    void db.meta.delete("manualPrices");
    // Leftover inputs of the removed "Nagy döntés" page.
    try {
      localStorage.removeItem("pf-cardecision");
    } catch {
      /* ignore */
    }
    // The removed Google Drive sync left a sign-in and an access token behind
    // on the devices that had tried it: nothing reads them any more.
    try {
      localStorage.removeItem("portfolio.googleSync");
      localStorage.removeItem("portfolio.googleToken");
    } catch {
      /* ignore */
    }
    const manual = manualPrices ?? {};
    // Until the first live FX the committed rates beat the saved/derived ones
    // (same order as refreshPrices).
    const fx = { ...deriveFx(transactions), ...(savedFx ?? {}), ...(priceFile?.fx ?? {}) };
    set({
      priceFile,
      historyFile,
      prices: buildPriceMap(priceFile, {}, manual),
      accounts,
      instruments,
      transactions,
      fx,
      manualPrices: manual,
      alertState: alertState ?? {},
      goals: goals ?? [],
      deletedGoalIds: deletedGoalIds ?? [],
      deletedAccounts: deletedAccounts ?? {},
      reminders: reminders ?? [],
      deletedReminderIds: deletedReminderIds ?? [],
      deletedAlertIds: deletedAlertIds ?? [],
      glideSignals: glideSignals ?? {},
      loaded: true,
    });
    // Pull live prices in the background (non-blocking).
    void get().refreshPrices();
    void loadBondRatesFile().then((bondRates) =>
      set({ ...(bondRates && { bondRates }), bondRatesSettled: true }),
    );
  },

  importParsed: async (parsed) => {
    const state = get();
    // A same-id but different stored transaction is a hash collision, not a
    // duplicate — matchExisting keeps such a row under a suffixed id.
    const { newTxs, skipped, upgraded } = matchExisting(
      parsed.transactions,
      new Map(state.transactions.map((t) => [t.id, t])),
    );

    // Merge accounts (keep user edits like TBSZ year already set).
    const accountById = new Map(state.accounts.map((a) => [a.id, a]));
    const now = new Date().toISOString();
    for (const a of parsed.accounts) {
      const existing = accountById.get(a.id);
      accountById.set(
        a.id,
        existing
          ? { ...a, ...existing }
          : // Re-importing a deleted account is an explicit "bring it back".
            state.deletedAccounts[a.id]
            ? { ...a, restoredAt: now }
            : a,
      );
    }
    const accounts = [...accountById.values()];

    // A known instrument only gets its EMPTY fields filled from the statement —
    // anything already set (incl. user edits like bond terms) is never overwritten.
    const instrumentByKey = new Map(state.instruments.map((i) => [i.key, i]));
    let instrumentsChanged = false;
    let newInstruments = false;
    for (const i of parsed.instruments) {
      const existing = instrumentByKey.get(i.key);
      if (!existing) {
        instrumentByKey.set(i.key, i);
        instrumentsChanged = true;
        newInstruments = true;
        continue;
      }
      const filled: Instrument = { ...existing };
      let changed = false;
      for (const [field, value] of Object.entries(i) as [
        keyof Instrument,
        unknown,
      ][]) {
        const cur = existing[field];
        if ((cur == null || cur === "") && value != null && value !== "") {
          (filled as unknown as Record<string, unknown>)[field] = value;
          changed = true;
        }
      }
      if (changed) {
        instrumentByKey.set(i.key, filled);
        instrumentsChanged = true;
      }
    }
    const instruments = [...instrumentByKey.values()];

    const upgradedById = new Map(upgraded.map((t) => [t.id, t]));
    const transactions = [
      ...state.transactions.map((t) => upgradedById.get(t.id) ?? t),
      ...newTxs,
    ];
    const fx = { ...deriveFx(transactions), ...state.fx };

    await Promise.all([
      db.accounts.bulkPut(accounts),
      db.instruments.bulkPut(instruments),
      db.transactions.bulkPut([...upgraded, ...newTxs]),
    ]);

    set({ accounts, instruments, transactions, fx });
    if (newTxs.length > 0 || upgraded.length > 0 || instrumentsChanged) scheduleAutoSync(set, get);
    // A newly seen security has no live quote or chart history yet — fetch
    // them now instead of waiting for the next 5-minute poll.
    if (newInstruments) {
      void get().refreshPrices();
      void get().refreshHistory();
    }
    return { added: newTxs.length, skipped: skipped - upgraded.length, fixed: upgraded.length };
  },

  updateAccount: async (id, patch) => {
    const accounts = get().accounts.map((a) =>
      a.id === id ? { ...a, ...patch } : a,
    );
    const updated = accounts.find((a) => a.id === id);
    if (updated) await db.accounts.put(updated);
    set({ accounts });
    scheduleAutoSync(set, get);
  },

  removeAccount: async (id) => {
    const s = get();
    const deletedAccounts = {
      ...s.deletedAccounts,
      [id]: new Date().toISOString(),
    };
    // An account linked to the removed one must not point at nothing.
    const unlinked = s.accounts
      .filter((a) => a.linkedCashAccountId === id)
      .map((a) => ({ ...a, linkedCashAccountId: undefined }));
    const unlinkedById = new Map(unlinked.map((a) => [a.id, a]));
    await purgeAccountsFromDb([id]);
    await Promise.all([
      setMeta("deletedAccounts", deletedAccounts),
      db.accounts.bulkPut(unlinked),
    ]);
    set({
      accounts: s.accounts
        .filter((a) => a.id !== id)
        .map((a) => unlinkedById.get(a.id) ?? a),
      transactions: s.transactions.filter((t) => t.accountId !== id),
      deletedAccounts,
    });
    scheduleAutoSync(set, get);
  },

  updateInstrument: async (key, patch) => {
    const instruments = get().instruments.map((i) =>
      i.key === key ? { ...i, ...patch } : i,
    );
    const updated = instruments.find((i) => i.key === key);
    if (updated) await db.instruments.put(updated);
    set({ instruments });
    scheduleAutoSync(set, get);
  },

  setPrices: (prices, fx) => {
    set((s) => {
      const nextFx = fx ? { ...s.fx, ...fx } : s.fx;
      if (fx) void setMeta("fx", nextFx);
      return { prices, fx: nextFx };
    });
  },

  setManualPrice: async (key, price) => {
    const s = get();
    const manual = { ...s.manualPrices };
    if (price != null && Number.isFinite(price) && price > 0)
      manual[key] = price;
    else delete manual[key];
    await setMeta("manualPriceOverrides", manual);
    set({
      manualPrices: manual,
      prices: buildPriceMap(s.priceFile, s.livePrices, manual),
    });
  },

  refreshPrices: async () => {
    openRounds++;
    set({ pricesLoading: true });
    let finished = false;
    try {
      await priceRound();
      finished = true;
    } finally {
      openRounds--;
      // A failed round still ends the round: what is in is the best there is,
      // so the forecast snapshot (snapshotReady) must not wait for it forever.
      set((s) => ({
        pricesLoading: openRounds > 0,
        pricesSettled: s.pricesSettled || openRounds === 0,
        ...(!finished && { failedQuotes: ["EUR"] }),
      }));
    }
    async function priceRound() {
      // Price every held ETF / stock / fund. Symbols are resolved from the ISIN
      // (manual override > curated > Yahoo search), so a newly bought ETF gets a
      // live price automatically — no per-instrument wiring needed.
      const tickerTypes = new Set(["etf", "stock", "fund"]);
      const targets = get()
        .instruments.filter((i) => tickerTypes.has(i.type))
        .map((i) => ({
          key: i.key,
          isin: i.isin ?? i.key,
          currency: i.currency,
        }));
      const currencies = fxCurrencies(get().instruments, get().transactions);
      // History is owned by refreshHistory (runs once on startup), so the 5-minute
      // price poll never clobbers the live-fetched chart series.
      const priceOf = (q: Record<string, LiveQuote>) =>
        Object.fromEntries(Object.entries(q).map(([k, v]) => [k, v.price]));
      // Folds quotes into the store. Called as each source answers (snapshot
      // file, FX, every security) so the cards fill in piece by piece instead of
      // waiting for the slowest call; `done` marks the round's last write.
      const apply = (
        file: PriceFile | null,
        fxQuotes: Record<string, LiveQuote>,
        priceQuotes: Record<string, LiveQuote>,
        done = false,
      ) => {
        const liveFx = priceOf(fxQuotes);
        const livePrices = priceOf(priceQuotes);
        set((s) => {
          const priceFile = file ?? s.priceFile;
          // Keep the last good live quote for any symbol that failed this round.
          const live = { ...s.livePrices, ...livePrices };
          // A fresh live quote retires the manual override for that instrument —
          // the manual price is a stopgap, not a permanent opinion.
          let manual = s.manualPrices;
          const dropped = Object.keys(livePrices).filter((k) => k in manual);
          if (dropped.length > 0) {
            manual = { ...manual };
            for (const k of dropped) delete manual[k];
            void setMeta("manualPriceOverrides", manual);
          }
          const prices = buildPriceMap(priceFile, live, manual);
          // Live FX wins. Until the first live success the committed prices.json
          // beats the saved/derived rates; afterwards the session's live rates are
          // fresher than the (hours-old) file, so a failed round must not let the
          // file roll them back.
          if (Object.keys(liveFx).length > 0) liveFxThisSession = true;
          const fileFx = priceFile?.fx ?? {};
          const fx = liveFxThisSession
            ? { ...fileFx, ...s.fx, ...liveFx }
            : { ...s.fx, ...fileFx, ...liveFx };
          void setMeta("fx", fx);
          const gotLive = Object.keys(livePrices).length > 0;
          return {
            priceFile,
            livePrices: live,
            // FX quotes keyed by currency ("EUR"), security quotes by instrument key.
            liveQuotes: { ...s.liveQuotes, ...fxQuotes, ...priceQuotes },
            manualPrices: manual,
            prices,
            fx,
            // Live quote → "now"; otherwise fall back to the snapshot's timestamp.
            priceUpdatedAt: gotLive
              ? new Date().toISOString()
              : done
                ? (priceFile?.updatedAt ?? s.priceUpdatedAt)
                : (s.priceUpdatedAt ?? priceFile?.updatedAt),
            pricesLoading: done ? openRounds > 1 : s.pricesLoading,
            pricesSettled: (done && openRounds === 1) || s.pricesSettled,
            ...(done && {
              failedQuotes: [
                ...currencies.filter((c) => !fxQuotes[c]),
                ...targets.map((t) => t.key).filter((k) => !priceQuotes[k]),
              ],
            }),
          };
        });
      };

      // Securities answer one by one: batch the bursts into one write per tick
      // (each write recomputes the whole portfolio).
      let pending: Record<string, LiveQuote> = {};
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flush = () => {
        flushTimer = null;
        const quotes = pending;
        pending = {};
        if (Object.keys(quotes).length > 0) apply(null, {}, quotes);
      };

      const filePromise = loadPriceFile().then((file) => {
        if (file) apply(file, {}, {});
        return file;
      });
      const fxPromise = fetchLiveFx(currencies).then((fxQuotes) => {
        if (Object.keys(fxQuotes).length > 0) apply(null, fxQuotes, {});
        return fxQuotes;
      });
      const [file, fxQuotes, priceQuotes] = await Promise.all([
        filePromise,
        fxPromise,
        fetchLivePrices(targets, (key, quote) => {
          pending[key] = quote;
          flushTimer ??= setTimeout(flush, 100);
        }),
      ]);
      if (flushTimer) clearTimeout(flushTimer);
      pending = {};
      const retyped = get()
        .instruments.map((i) => {
          const type = refinedInstrumentType(i, priceQuotes[i.key]);
          return type ? { ...i, type } : undefined;
        })
        .filter((i): i is Instrument => !!i);
      if (retyped.length > 0) {
        const byKey = new Map(retyped.map((i) => [i.key, i]));
        await db.instruments.bulkPut(retyped);
        set((s) => ({ instruments: s.instruments.map((i) => byKey.get(i.key) ?? i) }));
        scheduleAutoSync(set, get);
      }
      // Final write: the complete quotes (with the off-hours cross-check) and the
      // end of the round, whatever the partial writes already showed.
      apply(file, fxQuotes, priceQuotes, true);
    }
  },

  refreshHistory: async () => {
    try {
      // Committed snapshot first (instant first paint), then live Yahoo history
      // for every held ETF/stock/fund — merged so a newly bought ETF gets a full
      // chart series the build-time script never knew about.
      const committed = (await loadHistoryFile()) ?? get().historyFile;
      if (committed) set({ historyFile: committed });

      const tickerTypes = new Set(["etf", "stock", "fund"]);
      const targets = get()
        .instruments.filter((i) => tickerTypes.has(i.type))
        .map((i) => ({
          key: i.key,
          isin: i.isin ?? i.key,
          currency: i.currency,
        }));
      if (targets.length === 0) return;

      const live = await fetchLiveHistory(
        targets,
        undefined,
        fxCurrencies(get().instruments, get().transactions),
      );
      set({
        historyFile: {
          updatedAt: live.updatedAt ?? committed?.updatedAt,
          prices: mergeDatedSeries(committed?.prices, live.prices),
          fx: mergeDatedSeries(committed?.fx, live.fx),
        },
      });
    } finally {
      set({ historySettled: true });
    }
  },

  reconcileAlerts: (active) => {
    const deleted = new Set(get().deletedAlertIds);
    // A tombstoned id is never recorded again (else: record → prune → push →
    // record… on every render while that alert is active).
    const reconciled = reconcileAlertState(
      get().alertState,
      active.filter((a) => !deleted.has(a.id)),
      new Date().toISOString(),
    );
    let state = reconciled.state;
    let changed = reconciled.changed;
    // Prune history records for reminders that no longer exist: a removed
    // (dismissed) to-do shouldn't linger forever in "Teljesült". A live
    // reminder is always active, so any reminder-id record that isn't backed by
    // a current reminder is an orphan (e.g. from the old savings-goal button).
    // Tombstoned records go too.
    const pruned = pruneAlertState(state, get().reminders, deleted);
    if (Object.keys(pruned).length !== Object.keys(state).length) {
      state = pruned;
      changed = true;
    }
    if (!changed) return;
    void setMeta("alertState", state);
    set({ alertState: state });
    scheduleAutoSync(set, get);
  },

  dismissAlert: async (alert) => {
    // A reminder's dismiss means "done" → remove it (tombstoned, so it can't
    // come back from the cloud); its history record then reads as fulfilled.
    if (alert.id.startsWith(REMINDER_ALERT_PREFIX)) {
      await get().removeReminder(alert.id.slice(REMINDER_ALERT_PREFIX.length));
      return;
    }
    const now = new Date().toISOString();
    const prev = get().alertState;
    const rec = prev[alert.id];
    const alertState: AlertState = {
      ...prev,
      [alert.id]: {
        status: "dismissed",
        firstSeenAt: rec?.firstSeenAt ?? now,
        dismissedAt: now,
        title: rec?.title ?? alert.title,
        detail: rec?.detail ?? alert.detail,
        severity: rec?.severity ?? alert.severity,
      },
    };
    await setMeta("alertState", alertState);
    set({ alertState });
    scheduleAutoSync(set, get);
  },

  restoreAlert: async (id) => {
    const prev = get().alertState;
    const rec = prev[id];
    if (!rec) return;
    const alertState: AlertState = {
      ...prev,
      [id]: { ...rec, status: "seen", dismissedAt: undefined },
    };
    await setMeta("alertState", alertState);
    set({ alertState });
    scheduleAutoSync(set, get);
  },

  setIdleCashThreshold: (huf) => {
    saveIdleCashThreshold(huf);
    set((s) => ({ alertConfig: { ...s.alertConfig, idleCashHuf: huf } }));
  },

  setTbszCheckEnabled: (enabled) => {
    saveTbszCheck(enabled);
    set((s) => ({ alertConfig: { ...s.alertConfig, tbszCheck: enabled } }));
  },

  setReserveGraceDays: (days) => {
    saveReserveGraceDays(days);
    set((s) => ({ alertConfig: { ...s.alertConfig, reserveGraceDays: days } }));
  },

  addGoal: async (goal) => {
    const newGoal: Goal = {
      ...goal,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    const goals = [...get().goals, newGoal];
    await setMeta("goals", goals);
    set({ goals });
    scheduleAutoSync(set, get);
  },

  updateGoal: async (id, patch) => {
    const goals = get().goals.map((g) =>
      g.id === id ? { ...g, ...patch } : g,
    );
    await setMeta("goals", goals);
    set({ goals });
    scheduleAutoSync(set, get);
  },

  removeGoal: async (id) => {
    const goals = get().goals.filter((g) => g.id !== id);
    // Record a tombstone so the sync merge can't re-add it from the cloud copy.
    const deletedGoalIds = [...new Set([...get().deletedGoalIds, id])];
    await Promise.all([
      setMeta("goals", goals),
      setMeta("deletedGoalIds", deletedGoalIds),
    ]);
    set({ goals, deletedGoalIds });
    scheduleAutoSync(set, get);
  },

  addReminder: async (r) => {
    const reminder: Reminder = {
      ...r,
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    const reminders = [...get().reminders, reminder];
    await setMeta("reminders", reminders);
    set({ reminders });
    scheduleAutoSync(set, get);
  },

  removeReminder: async (id) => {
    const reminders = get().reminders.filter((r) => r.id !== id);
    // Tombstone so the sync merge can't re-add it from the cloud copy.
    const deletedReminderIds = [...new Set([...get().deletedReminderIds, id])];
    // Also drop its alert-history record, so a removed to-do doesn't linger in
    // "Teljesült".
    const alertKey = `${REMINDER_ALERT_PREFIX}${id}`;
    const alertState = { ...get().alertState };
    let alertChanged = false;
    if (alertState[alertKey]) {
      delete alertState[alertKey];
      alertChanged = true;
    }
    await Promise.all([
      setMeta("reminders", reminders),
      setMeta("deletedReminderIds", deletedReminderIds),
      ...(alertChanged ? [setMeta("alertState", alertState)] : []),
    ]);
    set({
      reminders,
      deletedReminderIds,
      ...(alertChanged ? { alertState } : {}),
    });
    scheduleAutoSync(set, get);
  },

  setSyncConfig: (config) => {
    saveSyncConfig(config);
    // A newly connected device must pull before seeding anything.
    const syncTarget = buildSyncTarget(config);
    set({ syncConfig: config, syncTarget, cloudChecked: syncTarget == null });
  },

  setAutoSync: (enabled) => {
    saveAutoSync(enabled);
    set({ autoSync: enabled });
    if (enabled) scheduleAutoSync(set, get);
  },

  pushToCloud: async () => {
    const { syncTarget } = get();
    if (!syncTarget) throw new Error("Nincs beállítva szinkron.");
    set({ syncing: true });
    try {
      // Merge with whatever is on the remote FIRST, so a push never overwrites
      // another device's data (goals, txs…). Local wins on conflicts. A version
      // conflict (another device pushed between our read and write) is retried
      // with a fresh read + merge instead of surfacing as an error.
      const pushed = await pushSnapshot(
        syncTarget.store,
        syncTarget.path,
        () => buildSnapshot(get()),
        unionSnapshots,
      );
      // Reflect any remote-only items locally too — but union with the CURRENT
      // state first, so an edit made while the upload was in flight is kept
      // (it goes up with the next auto-push) instead of being reverted.
      if (pushed.hadRemote) {
        await applySnapshotLocal(
          set,
          get,
          unionSnapshots(pushed.snapshot, buildSnapshot(get())),
        );
      }
      // Local now reflects what we wrote to the cloud — record that version.
      await setMeta("lastPulledSha", pushed.sha);
      set({
        lastSyncedAt: pushed.snapshot.exportedAt,
        syncError: undefined,
        cloudChecked: true,
      });
    } finally {
      set({ syncing: false });
    }
  },

  restoreBackup: async (backup) => {
    const added = await mergeSnapshot(set, get, backupToSnapshot(backup));
    // Reaches the other devices like any other edit.
    scheduleAutoSync(set, get);
    return { added };
  },

  pullFromCloud: async () => {
    const { syncTarget } = get();
    if (!syncTarget) throw new Error("Nincs beállítva szinkron.");
    set({ syncing: true });
    try {
      const remote = await readSnapshot(syncTarget.store, syncTarget.path);
      if (!remote) {
        set({ cloudChecked: true });
        return { added: 0 };
      }
      const added = await mergeSnapshot(set, get, remote.snapshot, remote.sha);
      set({ lastSyncedAt: new Date().toISOString(), cloudChecked: true });
      return { added };
    } finally {
      set({ syncing: false });
    }
  },

  startupSync: async () => {
    const { syncTarget } = get();
    if (!syncTarget) return; // not "logged in" to the cloud on this device
    try {
      const remote = await readSnapshot(syncTarget.store, syncTarget.path);
      if (!remote) {
        set({ cloudChecked: true });
        return;
      }
      const remoteAt = remote.snapshot.exportedAt;
      // Only merge when the cloud copy differs from the version we already
      // reflect. Content (sha) comparison, not timestamps — device clocks can
      // disagree, and exportedAt is the OTHER device's wall clock.
      const lastPulledSha = await getMeta<string>("lastPulledSha");
      if (lastPulledSha && remote.sha === lastPulledSha) {
        // Same cloud version we already reflect — but still (re)apply planning
        // prefs. An app update can ADD a synced pref kind (e.g. savings goals)
        // that an older build silently dropped when it pulled this very sha;
        // applyRemotePrefs is a no-op unless the remote copy is genuinely newer
        // than what's on this device, so this only fills in the missing kind.
        applyRemotePrefs(remote.snapshot.prefs);
        set({ lastSyncedAt: remoteAt, cloudChecked: true });
        return;
      }
      set({ syncing: true });
      await mergeSnapshot(set, get, remote.snapshot, remote.sha);
      set({
        lastSyncedAt: remoteAt ?? new Date().toISOString(),
        cloudChecked: true,
      });
    } catch (e) {
      // Offline / token issues must never block app startup.
      set({ syncError: e instanceof Error ? e.message : String(e) });
    } finally {
      set({ syncing: false });
    }
  },

  clearAll: async () => {
    // Disconnect sync on this device too: otherwise the next startup pull (the
    // lastPulledSha in meta is wiped below) or any auto-push merge would bring
    // every deleted item straight back from the cloud copy. The cloud file
    // itself is left untouched — reconnecting restores from it.
    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }
    saveSyncConfig(null);
    await Promise.all([
      db.accounts.clear(),
      db.instruments.clear(),
      db.transactions.clear(),
      db.prices.clear(),
      db.meta.clear(),
    ]);
    // The planning prefs (goals, glide path…) live in localStorage, not in the
    // database — they are data too (goal names, amounts).
    clearSyncedPrefs();
    set({
      accounts: [],
      instruments: [],
      transactions: [],
      prices: new Map(),
      fx: {},
      livePrices: {},
      liveQuotes: {},
      manualPrices: {},
      alertState: {},
      goals: [],
      deletedGoalIds: [],
      deletedAccounts: {},
      reminders: [],
      deletedReminderIds: [],
      deletedAlertIds: [],
      glideSignals: {},
      priceFile: null,
      priceUpdatedAt: undefined,
      syncConfig: null,
      syncTarget: null,
      lastSyncedAt: undefined,
      syncError: undefined,
    });
  },

  instrumentMap: () => new Map(get().instruments.map((i) => [i.key, i])),

  summary: () => {
    const s = get();
    return computePortfolio(
      s.accounts,
      s.transactions,
      s.instrumentMap(),
      s.prices,
      s.fx,
    );
  },
}));

// A local edit to the synced planning prefs (allocation targets, forecast
// settings) happens outside the store — push it like any other data change.
// Remote applies fire the same event with source "remote"; those must NOT
// re-push (they came from the cloud), so only local edits schedule a sync.
if (typeof window !== "undefined") {
  window.addEventListener(PREFS_EVENT, (e) => {
    if ((e as CustomEvent<{ source?: string }>).detail?.source === "local") {
      scheduleAutoSync(usePortfolio.setState, usePortfolio.getState);
    }
  });
}
