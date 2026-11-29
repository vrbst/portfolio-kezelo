// Job "pocketpilot-cashflow" (schedule.app.json, daily 09:10 and 13:10, after
// PocketPilot's bank refreshes): on payday — the month's last working day,
// which opens the next month — the closed month goes to the sync repo.
//   • 09:10 without the salary yet: wait, 13:10 takes it either way;
//   • a missed payday (PC off): the next run catches up;
//   • a week later once more, silently: banks book card payments days late.
// Every other run does nothing and does not even ask PocketPilot.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { prevMonth, monthLabel } from "../../../src/lib/cashflow";
import { REMOTE_CASHFLOW_PATH, type RemoteCashflowFile } from "../../../src/lib/cashflowRemote";
import { addDaysIso, toLocalDay } from "../../../src/lib/day";
import { lastWorkdayOfMonth } from "../../../src/lib/huCalendar";
import type { NewsStore } from "../news/job";
import { foreignCurrencies, toRemoteFile, type PocketPilotExport, type Rates } from "./pocketpilot";

export const CASHFLOW_JOB = "pocketpilot-cashflow";
/** Before this hour a payday run may still wait for the salary or the bank data. */
export const LAST_TRY_HOUR = 13;
export const CORRECTION_DAYS = 7;

export interface CashflowJobDeps {
  run: () => Promise<PocketPilotExport>;
  rates: (currencies: string[]) => Promise<Rates>;
  store: NewsStore;
  stateFile: string;
}

interface JobState {
  /** The last closed month taken over, and the last one corrected a week later. */
  uploaded?: string;
  corrected?: string;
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

/** The payday ("YYYY-MM-DD") of a calendar month: it closes the cash flow month of the same name. */
export function paydayOf(month: string): string {
  const day = lastWorkdayOfMonth(+month.slice(0, 4), +month.slice(5, 7) - 1);
  return `${month}-${String(day).padStart(2, "0")}`;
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

export async function runCashflowJob(deps: CashflowJobDeps, now: Date, manual: boolean): Promise<CashflowRun> {
  const today = toLocalDay(now);
  const month = today.slice(0, 7);
  const expected = today >= paydayOf(month) ? month : prevMonth(month);
  const state = loadJobState(deps.stateFile);
  const fresh = (state.uploaded ?? "") < expected;
  const correctionDue = today >= addDaysIso(paydayOf(expected), CORRECTION_DAYS);
  if (!manual && !fresh && (!correctionDue || state.corrected === expected)) return {};

  const data = await deps.run();
  const mayWait = !manual && today === paydayOf(expected) && now.getHours() < LAST_TRY_HOUR;
  if (data.lastMonth !== expected)
    return { error: `A PocketPilot munkanaptára eltér: ott a lezárt hónap ${data.lastMonth}, itt ${expected}.` };
  if (!data.covered)
    return mayWait
      ? {}
      : { error: "A PocketPilot banki adata még nem ér a hónap végéig (nem futott le a banki frissítés?)." };
  if (fresh && mayWait && !data.salaryArrived) return {};

  const currencies = foreignCurrencies(data);
  const file = toRemoteFile(data, currencies.length ? await deps.rates(currencies) : {});
  if (!sameData(await deps.store.read(REMOTE_CASHFLOW_PATH), file))
    await deps.store.write(REMOTE_CASHFLOW_PATH, JSON.stringify(file), `pénzáramlás: ${expected} (PocketPilot)`);
  saveJobState(deps.stateFile, { uploaded: expected, corrected: correctionDue ? expected : state.corrected });
  if (!fresh && !manual) return {};
  const noSalary =
    today === paydayOf(expected) && !data.salaryArrived ? "\nA fizetést még nem látom a PocketPilotban." : "";
  return { message: `📥 ${monthLabel(expected, true)}: a pénzáramlás átjött a PocketPilotból.${noSalary}` };
}
