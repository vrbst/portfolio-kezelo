// PocketPilot's cash flow export (its `cli.ts cashflow-export`, a read-only
// run on its database: booked income and spending of the payday months and the
// rows to or from a broker, no partner or memo) → the file the app reads
// (src/lib/cashflowRemote.ts).

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Broker } from "../../../src/lib/brokerFlows";
import { isMonthStarts, type MonthStarts } from "../../../src/lib/monthStarts";
import { buildRemoteCashflow, type RemoteCashflowFile } from "../../../src/lib/cashflowRemote";

export interface PocketPilotExport {
  version: 2;
  generatedAt: string;
  today: string;
  /** The day the bank data reaches. */
  through: string;
  /** The last month that should be closed today, and whether the bank data already reaches past it. */
  lastMonth: string;
  covered: boolean;
  months: { month: string; start: string; end: string; through: string }[];
  /** First days the owner chose for a month; missing from an older PocketPilot. */
  monthStarts?: MonthStarts;
  /** Money put aside per day and currency, signed (negative: it came back); missing from an older PocketPilot. Only its monthly sum goes on. */
  saved?: { day: string; month: string; currency: string; amountMinor: string }[];
  /** The bank accounts' money when the last month closed, by currency; only its forint sum goes on. */
  closing?: { month: string; day: string; balances: { currency: string; amountMinor: string }[] };
  /** Booked rows to or from a broker (whose name PocketPilot saw; it is not passed on). */
  broker: { id: string; day: string; broker: Broker; out: boolean; amountMinor: string; currency: string }[];
  items: {
    id: string;
    day: string;
    month: string;
    kind: "income" | "expense";
    category: string;
    /** Unsigned, in the currency's hundredths. */
    amountMinor: string;
    currency: string;
    account: string;
    /** Not booked by the bank yet. */
    pending?: boolean;
  }[];
}

export interface PocketPilotOptions {
  root: string;
  excludeAccounts: string[];
  /** First month taken over ("YYYY-MM"); older ones stay as they are in the app. */
  from?: string;
}

export function validateExport(raw: unknown): PocketPilotExport {
  const e = raw as PocketPilotExport | null;
  if (
    e?.version !== 2 ||
    typeof e.through !== "string" ||
    !Array.isArray(e.broker) ||
    !e.broker.every((b) => /^\d+$/.test(b?.amountMinor)) ||
    typeof e.generatedAt !== "string" ||
    typeof e.lastMonth !== "string" ||
    typeof e.covered !== "boolean" ||
    !Array.isArray(e.months) ||
    (e.monthStarts !== undefined && !isMonthStarts(e.monthStarts)) ||
    (e.saved !== undefined && !(Array.isArray(e.saved) && e.saved.every((s) => /^-?\d+$/.test(s?.amountMinor)))) ||
    (e.closing !== undefined && !(Array.isArray(e.closing.balances) && e.closing.balances.every((b) => /^-?\d+$/.test(b?.amountMinor)))) ||
    !Array.isArray(e.items) ||
    !e.items.every((i) => /^\d+$/.test(i?.amountMinor) && (i.kind === "income" || i.kind === "expense"))
  )
    throw new Error("A PocketPilot exportja hibás vagy más verziójú.");
  return e;
}

export async function runPocketPilotExport(o: PocketPilotOptions): Promise<PocketPilotExport> {
  const args = ["server/cli.ts", "cashflow-export", "--profile", "main"];
  for (const id of o.excludeAccounts) args.push("--exclude-account", id);
  if (o.from) args.push("--from", o.from);
  let stdout: string;
  try {
    ({ stdout } = await promisify(execFile)(process.execPath, args, {
      cwd: o.root,
      timeout: 90_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    }));
  } catch (e) {
    // Only its error line: never the output, which holds the items.
    const why = (e as { stderr?: string }).stderr?.trim().split("\n").pop();
    throw new Error(`A PocketPilot exportja nem futott le (${o.root}): ${why || "ismeretlen hiba"}`, { cause: e });
  }
  return validateExport(JSON.parse(stdout));
}

/** Daily HUF rates by currency, oldest first (Yahoo's `<CCY>HUF=X`). */
export type Rates = Record<string, [string, number][]>;

/** The day's rate, or the last one before it. */
function rateOn(rates: Rates, currency: string, day: string): number {
  const series = rates[currency] ?? [];
  for (let i = series.length - 1; i >= 0; i--) if (series[i][0] <= day) return series[i][1];
  throw new Error(`Nincs ${currency}/HUF árfolyam erre a napra: ${day}.`);
}

export const foreignCurrencies = (e: PocketPilotExport): string[] =>
  [...new Set([...e.items, ...(e.saved ?? []), ...(e.closing?.balances ?? [])].map((i) => i.currency))].filter((c) => c !== "HUF").sort();

export function toRemoteFile(e: PocketPilotExport, rates: Rates): RemoteCashflowFile {
  const inHuf = (r: { amountMinor: string; currency: string; day: string }) => {
    const amount = Number(r.amountMinor) / 100;
    return r.currency === "HUF" ? amount : amount * rateOn(rates, r.currency, r.day);
  };
  const { saved, closing } = e;
  const free = closing && Math.round(closing.balances.reduce((sum, b) => sum + inHuf({ ...b, day: closing.day }), 0));
  return buildRemoteCashflow(
    e.generatedAt,
    saved
      ? e.months.map((m) => ({ ...m, saved: Math.round(saved.filter((s) => s.month === m.month).reduce((sum, s) => sum + inHuf(s), 0)), ...(m.month === closing?.month ? { free } : {}) }))
      : e.months,
    e.items.map((i) => {
      const huf = inHuf(i);
      return {
        // Prefixed: never equal to an 1Money item's id.
        id: `pp:${i.id}`,
        month: i.month,
        day: i.day,
        kind: i.kind,
        category: i.category,
        huf: Math.round(huf * 100) / 100,
        account: i.account,
        ...(i.pending ? { pending: true } : {}),
      };
    }),
    e.broker.map(({ amountMinor, id, ...b }) => ({ ...b, id: `pp:${id}`, amount: Number(amountMinor) / 100 })),
    e.monthStarts,
  );
}
