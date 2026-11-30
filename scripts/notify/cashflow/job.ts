// Job "pocketpilot-cashflow" (schedule.app.json, after PocketPilot's bank
// refreshes): the payday months with their items — the running one too — and
// the rows to or from a broker go to the sync repo, if anything changed.
// When a month is first seen closed (on payday, the month's last working day),
// one Telegram message says so.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { monthLabel } from "../../../src/lib/cashflow";
import { REMOTE_CASHFLOW_PATH, type RemoteCashflowFile } from "../../../src/lib/cashflowRemote";
import { addDaysIso, toLocalDay } from "../../../src/lib/day";
import type { NewsStore } from "../news/job";
import { foreignCurrencies, toRemoteFile, type PocketPilotExport, type Rates } from "./pocketpilot";

export const CASHFLOW_JOB = "pocketpilot-cashflow";
/** Bank data older than this many days fails the run: the refreshes have stopped. */
export const STALE_DAYS = 2;

export interface CashflowJobDeps {
  run: () => Promise<PocketPilotExport>;
  rates: (currencies: string[]) => Promise<Rates>;
  store: NewsStore;
  stateFile: string;
}

interface JobState {
  /** The last closed month taken over. */
  uploaded?: string;
}

/** `message` goes to Telegram; `error` fails the run (the next one tries again). */
export interface CashflowRun {
  message?: string;
  error?: string;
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

/** Equal apart from the export's time? Then there is nothing to upload. */
function sameData(stored: string | null, file: RemoteCashflowFile): boolean {
  if (!stored) return false;
  try {
    return JSON.stringify({ ...(JSON.parse(stored) as RemoteCashflowFile), generatedAt: "" }) === JSON.stringify({ ...file, generatedAt: "" });
  } catch {
    return false;
  }
}

export async function runCashflowJob(deps: CashflowJobDeps, now: Date): Promise<CashflowRun> {
  const data = await deps.run();
  const currencies = foreignCurrencies(data);
  const file = toRemoteFile(data, currencies.length ? await deps.rates(currencies) : {});
  if (!sameData(await deps.store.read(REMOTE_CASHFLOW_PATH), file))
    await deps.store.write(REMOTE_CASHFLOW_PATH, JSON.stringify(file), "pénzáramlás (PocketPilot)");

  // Uploaded all the same: what there is, is better than nothing.
  if (data.through < addDaysIso(toLocalDay(now), -STALE_DAYS))
    return { error: `A PocketPilot banki adata elavult (utoljára: ${data.through || "soha"}); nem fut a banki frissítés?` };

  const state = loadJobState(deps.stateFile);
  if (!data.covered || (state.uploaded ?? "") >= data.lastMonth) return {};
  saveJobState(deps.stateFile, { uploaded: data.lastMonth });
  return { message: `📥 ${monthLabel(data.lastMonth, true)}: a lezárt hónap pénzáramlása átjött a PocketPilotból.` };
}
