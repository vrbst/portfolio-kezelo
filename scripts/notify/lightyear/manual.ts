// "Sync Lightyear now": the button of the app's Import page (through the local
// bridge) and the bot's /lightyear. Both start the ordinary `lightyear-sync` job
// in the scheduler, so a manual run and a scheduled one never overlap. The job
// is another process: it leaves its outcome in a file (the bridge waits for it),
// and /lightyear leaves a request there that the job answers on Telegram.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LyActivity, LyInstrument } from "../../../src/lib/lightyearRemote";
import { LIGHTYEAR_JOB, type LightyearRun } from "./job";

export interface ManualFiles {
  /** How the last run ended (any run, scheduled ones too). */
  outcome: string;
  /** Somebody on Telegram waits for the next run's result. */
  request: string;
}

export interface LightyearOutcome {
  startedAt: string;
  ok: boolean;
  error?: string;
  /** Whether the run changed the file. */
  wrote?: boolean;
}

/** A request older than this is dead (the job crashed): answering it later would only confuse. */
export const REQUEST_TTL_MS = 25 * 60_000;
/** The bridge gives up waiting after this; the job itself goes on. */
export const SYNC_WAIT_MS = 5 * 60_000;
const POLL_MS = 1000;

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

export const saveOutcome = (files: ManualFiles, o: LightyearOutcome) => writeJson(files.outcome, o);

export const requestReply = (files: ManualFiles, now: Date) => writeJson(files.request, { at: now.toISOString() });
export const dropRequest = (files: ManualFiles) => rmSync(files.request, { force: true });

/** Whether somebody waits for this run's result; the request is used up. */
export function takeRequest(files: ManualFiles, now: Date): boolean {
  const r = readJson<{ at?: string }>(files.request);
  dropRequest(files);
  return !!r?.at && now.getTime() - Date.parse(r.at) < REQUEST_TTL_MS;
}

export interface SyncNowDeps {
  runJob: (job: string) => Promise<"started" | "running">;
  files: ManualFiles;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs the job and waits for its end. A run already under way may have asked
 * Lightyear before the purchase, so it is waited out and a new one started.
 */
export async function syncNow(deps: SyncNowDeps): Promise<{ wrote: boolean }> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + SYNC_WAIT_MS;
  const wait = async () => {
    if (now() >= deadline) throw new Error("A szinkron még fut. Ha elkészül, az adat magától megjelenik.");
    await sleep(POLL_MS);
  };
  let asked = now();
  while ((await deps.runJob(LIGHTYEAR_JOB)) === "running") {
    await wait();
    asked = now();
  }
  for (;;) {
    const o = readJson<LightyearOutcome>(deps.files.outcome);
    if (o && Date.parse(o.startedAt) >= asked) {
      if (!o.ok) throw new Error(o.error ?? "A Lightyear-szinkron hibával állt meg.");
      return { wrote: o.wrote === true };
    }
    await wait();
  }
}

// ---- the answer on Telegram -------------------------------------------------

const num = (n: number, digits: number) => new Intl.NumberFormat("hu-HU", { maximumFractionDigits: digits }).format(n);
const LABELS: Record<string, string> = { DEPOSIT: "Befizetés", WITHDRAWAL: "Kifizetés", DIVIDEND: "Osztalék", INTEREST: "Kamat" };
const MAX_LINES = 10;

function activityLine(a: LyActivity, instruments: Record<string, LyInstrument>): string | null {
  const money = a.amount ? `${num(Math.abs(a.amount.amount), 2)} ${a.amount.currency}` : "";
  const inst = a.instrumentId ? instruments[a.instrumentId] : undefined;
  const paper = inst?.symbol ?? inst?.name ?? "";
  if (a.type === "ORDER") {
    const qty = a.details?.filledQuantity;
    const what = [paper, typeof qty === "number" ? `${num(qty, 4)} db` : ""].filter(Boolean).join(" ");
    return `• ${a.details?.side === "SELL" ? "Eladás" : "Vétel"}: ${[what, money].filter(Boolean).join(", ")}`;
  }
  const label = LABELS[a.type];
  return label ? `• ${label}: ${[paper, money].filter(Boolean).join(", ")}` : null;
}

/** What the run brought, for the one who asked (plain text). */
export function syncReply(run: LightyearRun): string {
  if (run.error) return `⚠️ A Lightyear-szinkron nem sikerült: ${run.error}`;
  const fresh = run.fresh ?? [];
  if (!fresh.length) return "✅ Lightyear frissítve: nincs új tétel.";
  const lines = fresh.map((a) => activityLine(a, run.instruments ?? {})).filter((l): l is string => l !== null);
  const rest = fresh.length - Math.min(lines.length, MAX_LINES);
  return ["✅ Lightyear frissítve, új tételek:", ...lines.slice(0, MAX_LINES), ...(rest ? [`• és még ${rest} tétel (pl. átváltás, belső átutalás)`] : [])].join("\n");
}
