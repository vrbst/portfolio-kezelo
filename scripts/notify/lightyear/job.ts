// Job "lightyear-sync" (schedule.app.json, every three hours): the accounts'
// cash, holdings and activities from the Lightyear connector (through the hub)
// go to the sync repo's broker/lightyear.json, if anything changed. A run asks
// the last three weeks; the first one, a weekly one and one that finds a new
// account ask everything since LIGHTYEAR_SINCE, so a late-booked or updated old
// activity is never missed. The accounts' daily closing values come along, a
// couple of months a run until the curve is complete. After the upload the app's
// papers and cash are checked against the connector's: a difference that is
// still there on the next run is one Telegram message a day. The job writes
// only this file: the app's own data (data.json) is the browser's, see CLAUDE.md.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { addDaysIso, toLocalDay, utcDay } from "../../../src/lib/day";
import {
  REMOTE_LIGHTYEAR_PATH,
  activityKeys,
  buildRemoteLightyear,
  mergeActivities,
  mergeHistory,
  parseRemoteLightyear,
  sameLightyear,
  type LyAccount,
  type LyActivity,
  type LyInstrument,
  type RemoteLightyearFile,
} from "../../../src/lib/lightyearRemote";
import type { NewsStore } from "../news/job";
import type { Fetched, FetchWindow } from "./collect";
import { mismatchKey, mismatchMessage, newAccountMessage, newAccountsToTell, reconcile, tbszReminder, type AppState } from "./reconcile";

export const LIGHTYEAR_JOB = "lightyear-sync";
/** How far back a normal run asks, and how often a full one runs anyway. */
export const RECENT_DAYS = 21;
export const FULL_EVERY_DAYS = 7;
/** The daily values come in windows of this many days, this many days a run at most. */
export const HISTORY_CHUNK_DAYS = 30;
export const HISTORY_PER_RUN_DAYS = 60;
/** A difference counts as "still there" only this long after it was last counted: runs by hand can follow each other in seconds. */
export const MISMATCH_GAP_MS = 60 * 60_000;

export interface LightyearJobDeps {
  fetch: (window: FetchWindow) => Promise<Fetched>;
  store: NewsStore;
  stateFile: string;
  /** The first day of a full run (the year the accounts were opened in). */
  since: string;
  /** The app's own accounts and transactions (the sync snapshot), for the check; absent = no check. */
  app?: () => Promise<AppState>;
}

interface JobState {
  /** The local day of the last full run. */
  lastFull?: string;
  /** Every account's daily values have been asked for up to this day (UTC). */
  historyThrough?: string;
  /** The difference seen at the last check: how many runs in a row, and the day it was told. */
  mismatch?: { key: string; runs: number; told?: string; at?: string };
  /** Connector accounts the owner was told about (a new account the app has no account for). */
  announced?: string[];
  /** The year the January TBSZ reminder went out. */
  tbszReminded?: number;
}

/** `error` fails the run (the next one tries again); `message` goes to Telegram. */
export interface LightyearRun {
  error?: string;
  message?: string;
  /** Whether the file changed (tests, logs). */
  wrote?: boolean;
  /** The completed activities the stored file did not have (or not as completed) and the papers they name; absent on the very first run. */
  fresh?: LyActivity[];
  instruments?: Record<string, LyInstrument>;
}

function loadJobState(file: string): JobState {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as JobState;
  } catch {
    return {};
  }
}

function saveJobState(file: string, state: JobState) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(state));
  renameSync(`${file}.tmp`, file);
}

/** The stored accounts with the fetched ones on top: cash and holdings replaced, activities merged. */
export function mergeAccounts(stored: LyAccount[], fetched: LyAccount[]): LyAccount[] {
  const byId = new Map(stored.map((a) => [a.id, a]));
  for (const f of fetched) {
    const have = byId.get(f.id);
    byId.set(f.id, have ? { ...f, activities: mergeActivities(have.activities, f.activities) } : { ...f, activities: mergeActivities([], f.activities) });
  }
  return [...byId.values()];
}

/** The completed activities of `next` that `stored` did not have as completed. */
export function freshActivities(stored: LyAccount[], next: LyAccount[]): LyActivity[] {
  const done = (list: LyActivity[]) => {
    const keys = activityKeys(list);
    return new Map(list.flatMap((a, i) => (a.state === "COMPLETE" ? [[keys[i], a] as const] : [])));
  };
  const byId = new Map(stored.map((a) => [a.id, a]));
  return next.flatMap((a) => {
    const had = done(byId.get(a.id)?.activities ?? []);
    return [...done(a.activities)].filter(([k]) => !had.has(k)).map(([, x]) => x);
  });
}

/**
 * The closed days still to ask for, in windows (a day closes shortly after 01:00
 * UTC, so yesterday at the latest): from the day after `through` (or `since`), a
 * couple of months at most per run.
 */
export function historyWindows(through: string | undefined, since: string, now: Date): { from: string; to: string }[] {
  const yesterday = addDaysIso(utcDay(now), -1);
  const from = through ? addDaysIso(through, 1) : since;
  if (from > yesterday) return [];
  const end = [yesterday, addDaysIso(from, HISTORY_PER_RUN_DAYS - 1)].sort()[0];
  const windows: { from: string; to: string }[] = [];
  for (let start = from; start <= end; start = addDaysIso(start, HISTORY_CHUNK_DAYS)) windows.push({ from: start, to: [end, addDaysIso(start, HISTORY_CHUNK_DAYS - 1)].sort()[0] });
  return windows;
}

export async function runLightyearJob(deps: LightyearJobDeps, now: Date): Promise<LightyearRun> {
  const storedText = await deps.store.read(REMOTE_LIGHTYEAR_PATH);
  let stored: RemoteLightyearFile | null = null;
  if (storedText !== null) {
    try {
      stored = parseRemoteLightyear(storedText);
    } catch (e) {
      // Not overwritten: a newer version or a damaged file is the owner's to look at.
      return { error: (e as Error).message };
    }
  }

  const today = toLocalDay(now);
  const state = loadJobState(deps.stateFile);
  const to = addDaysIso(today, 1);
  const fullWindow: FetchWindow = { from: deps.since, to };
  const historyAsked = historyWindows(state.historyThrough, deps.since, now);
  const withHistory = (w: FetchWindow): FetchWindow => (historyAsked.length ? { ...w, history: historyAsked } : w);
  let full = !stored || !state.lastFull || state.lastFull < addDaysIso(today, -FULL_EVERY_DAYS);
  let data = await deps.fetch(withHistory(full ? fullWindow : { from: addDaysIso(today, -RECENT_DAYS), to }));
  let newAccount = false;
  if (!full && stored && data.accounts.some((a) => !stored.accounts.some((s) => s.id === a.id))) {
    full = true;
    newAccount = true;
    data = await deps.fetch(withHistory(fullWindow));
  }

  const history: Record<string, [string, number][]> = { ...stored?.history };
  for (const [id, days] of Object.entries(data.history)) history[id] = mergeHistory(history[id], days);
  const file = buildRemoteLightyear(
    now.toISOString(),
    mergeAccounts(stored?.accounts ?? [], data.accounts),
    { ...stored?.instruments, ...data.instruments },
    history,
  );
  const wrote = !sameLightyear(storedText, file);
  if (wrote) await deps.store.write(REMOTE_LIGHTYEAR_PATH, JSON.stringify(file), "Lightyear-adatok (automatikus)");

  const next: JobState = { ...state };
  if (full) next.lastFull = today;
  // A window counts as asked only if values came: an account that held nothing has none, but all-empty means the calls did not happen.
  if (historyAsked.length && Object.values(data.history).some((d) => d.length)) next.historyThrough = historyAsked.at(-1)!.to;
  // A new account has no curve yet: ask it all again.
  if (newAccount) delete next.historyThrough;

  const messages: string[] = [];
  const reminder = tbszReminder(file, now, state.tbszReminded);
  if (reminder) {
    messages.push(reminder);
    next.tbszReminded = now.getFullYear();
  }
  if (deps.app) {
    try {
      const appState = await deps.app();
      const fresh = newAccountsToTell(file, appState, state.announced ?? []);
      if (fresh.length) {
        messages.push(newAccountMessage(fresh.map((f) => f.name)));
        next.announced = [...(state.announced ?? []), ...fresh.map((f) => f.id)];
      }
      const found = reconcile(file, appState);
      if (!found.length) delete next.mismatch;
      else {
        const key = mismatchKey(found);
        const same = state.mismatch?.key === key ? state.mismatch : undefined;
        const tooSoon = !!same?.at && now.getTime() - Date.parse(same.at) < MISMATCH_GAP_MS;
        const runs = same ? same.runs + (tooSoon ? 0 : 1) : 1;
        const told = same?.told;
        next.mismatch = { key, runs, at: tooSoon ? same.at : now.toISOString(), ...(told ? { told } : {}) };
        // Twice in a row: a trade that is still being booked fades by itself. At most one message a day.
        if (runs >= 2 && told !== today) {
          messages.push(mismatchMessage(found));
          next.mismatch.told = today;
        }
      }
    } catch (e) {
      // The check is an extra: the upload above is the run's result.
      console.error("lightyear check:", (e as Error).message);
    }
  }
  saveJobState(deps.stateFile, next);
  const fresh = stored ? freshActivities(stored.accounts, file.accounts) : [];
  return { wrote, ...(messages.length ? { message: messages.join("\n\n") } : {}), ...(fresh.length ? { fresh, instruments: file.instruments } : {}) };
}
