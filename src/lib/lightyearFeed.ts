// The Lightyear connector's data in the app: broker/lightyear.json of the sync
// repo (written by the `lightyear-sync` job) is read here, and for the accounts
// that were switched on (Account.lightyearId, see lightyearMap.ts) the
// activities after the cutoff become transactions. Additive and idempotent:
// the ids are the same on every device, so the app, the bot and every device
// build the same rows. Best-effort like the PocketPilot feed: a failure is
// logged and the next visit tries again.

import { useEffect, useSyncExternalStore } from "react";
import type { Account } from "./model";
import { REMOTE_LIGHTYEAR_PATH, parseRemoteLightyear, type RemoteLightyearFile } from "./lightyearRemote";
import { accountsToCreate, planFeed } from "./lightyearMap";
import { emptyParsed, type ParsedImport } from "./parsers/types";
import { useAlertsReadiness, usePortfolio } from "./store";

/** The file changes with every happening on the account: looked at again this often at most. */
const REFRESH_MS = 10 * 60_000;

export interface FeedState {
  file?: RemoteLightyearFile;
  /** The last failure (a damaged file, the repo unreachable); cleared by the next good read. */
  error?: string;
  checkedAt?: number;
}

let state: FeedState = {};
const listeners = new Set<() => void>();

function setState(patch: Partial<FeedState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

/** What the last read of the file gave; the Import page's panel shows it. */
export function useLightyearFile(): FeedState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/**
 * An account that appeared in the connector (a new TBSZ) gets its app account
 * here, switched on from the start. One that was deleted in the app stays deleted.
 */
export async function createNewAccounts(file: RemoteLightyearFile): Promise<number> {
  const s = usePortfolio.getState();
  const fresh = accountsToCreate(file, s.accounts, s.transactions, s.instruments, s.deletedAccounts);
  if (!fresh.length) return 0;
  await s.importParsed({ ...emptyParsed("Lightyear (automatikus)"), accounts: fresh });
  return fresh.length;
}

/** Adds the activities of the switched-on accounts the app does not have yet. Returns how many. */
export async function applyLightyearFeed(file: RemoteLightyearFile): Promise<number> {
  await createNewAccounts(file);
  const s = usePortfolio.getState();
  const plan = planFeed(file, s.accounts, s.transactions.map((t) => t.id));
  if (!plan.transactions.length) return 0;
  const res = await s.importParsed({ ...emptyParsed("Lightyear (automatikus)"), transactions: plan.transactions, instruments: plan.instruments });
  return res.added;
}

/** Reads the file and applies it; returns how many transactions were added. Throws (and shows the error) on a failure. */
export async function readLightyearFeed(store: { read(path: string): Promise<{ text: string } | null> }): Promise<number> {
  try {
    const stored = await store.read(REMOTE_LIGHTYEAR_PATH);
    if (!stored) {
      setState({ file: undefined, error: undefined, checkedAt: Date.now() });
      return 0;
    }
    const file = parseRemoteLightyear(stored.text);
    setState({ file, error: undefined, checkedAt: Date.now() });
    return await applyLightyearFeed(file);
  } catch (e) {
    setState({ error: e instanceof Error ? e.message : String(e), checkedAt: Date.now() });
    throw e;
  }
}

/**
 * Reads the file and applies it — only once this device reflects the cloud copy
 * (a fresh device must pull before it adds anything).
 */
export function useLightyearFeed() {
  const target = usePortfolio((s) => s.syncTarget);
  const ready = useAlertsReadiness() === "ready";
  useEffect(() => {
    if (!target || !ready) return;
    let at = 0;
    const take = async () => {
      if (Date.now() - at < REFRESH_MS) return;
      at = Date.now();
      try {
        await readLightyearFeed(target.store);
      } catch (e) {
        at = 0;
        console.warn("Lightyear feed:", e);
      } finally {
        usePortfolio.setState({ feedSettled: true });
      }
    };
    void take();
    const onShow = () => {
      if (document.visibilityState === "visible") void take();
    };
    document.addEventListener("visibilitychange", onShow);
    const timer = setInterval(onShow, REFRESH_MS);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [target, ready]);
}

/**
 * A statement CSV of an account that was switched on is left out: its rows up
 * to the cutoff are there already, and the ones after it come from the feed —
 * importing them from the statement as well would count them twice.
 */
export function excludeSwitched(parsed: ParsedImport, accounts: Account[]): ParsedImport {
  const switched = new Set(accounts.filter((a) => a.lightyearId).map((a) => a.id));
  const dropped = parsed.transactions.filter((t) => switched.has(t.accountId));
  if (!dropped.length) return parsed;
  const names = [...new Set(dropped.map((t) => accounts.find((a) => a.id === t.accountId)?.name ?? t.accountId))];
  return {
    ...parsed,
    transactions: parsed.transactions.filter((t) => !switched.has(t.accountId)),
    warnings: [
      ...parsed.warnings,
      `${names.join(", ")}: ez a számla automatikus adatra váltott, a kivonat tételei kimaradtak (az újabbak a Lightyear-adatból jönnek, különben kétszer számolódnának).`,
    ],
  };
}
