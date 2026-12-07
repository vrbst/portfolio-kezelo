// What Lightyear charged, from the connector's activities: the execution fee
// and the Hungarian transaction tax of an order, the currency conversion fee,
// deposit fees, charges. The conversion fee is the big one and nowhere shown on
// its own (it hides in the forint cost of what was bought). Pure.

import { instrumentKeyOf } from "./lightyearMap";
import type { LyActivity, RemoteLightyearFile } from "./lightyearRemote";

export interface FeeEntry {
  /** The instant of the activity (ISO). */
  at: string;
  /** The connector's account id. */
  account: string;
  /** EXECUTION_FEE, HU_FTT_FEE, SEC_FEE, CONVERSION_FEE, DEPOSIT_FEE, … */
  kind: string;
  amount: number;
  currency: string;
  /** The paper an order's fee belongs to (instrument key). */
  instrument?: string;
}

export const FEE_LABELS: Record<string, string> = {
  EXECUTION_FEE: "Végrehajtási díj",
  HU_FTT_FEE: "Pénzügyi tranzakciós illeték",
  SEC_FEE: "SEC-díj",
  CONVERSION_FEE: "Átváltási díj",
  DEPOSIT_FEE: "Befizetési díj",
  WITHDRAWAL_FEE: "Kifizetési díj",
  CHARGE: "Egyéb költség",
};

export const feeLabel = (kind: string) => FEE_LABELS[kind] ?? kind;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const money = (v: unknown): { amount: number; currency: string } | undefined =>
  isObj(v) && typeof v.amount === "number" && typeof v.currency === "string" ? { amount: v.amount, currency: v.currency } : undefined;

function instantOf(a: LyActivity): string {
  const fill = a.details?.fillTime;
  return new Date(typeof fill === "string" && !Number.isNaN(Date.parse(fill)) ? fill : a.time).toISOString();
}

/** Every fee of the completed activities, one entry per fee. */
export function collectFees(file: RemoteLightyearFile): FeeEntry[] {
  const out: FeeEntry[] = [];
  for (const ly of file.accounts)
    for (const a of ly.activities) {
      if (a.state !== "COMPLETE") continue;
      const d = a.details ?? {};
      const at = instantOf(a);
      const add = (kind: string, m: { amount: number; currency: string } | undefined, instrument?: string) => {
        if (m && m.amount > 0) out.push({ at, account: ly.id, kind, amount: m.amount, currency: m.currency, ...(instrument ? { instrument } : {}) });
      };
      if (a.type === "ORDER" && isObj(d.fees)) {
        const key = instrumentKeyOf(file, a.instrumentId);
        for (const [kind, f] of Object.entries(d.fees)) add(kind, money(f), key);
      } else if (a.type === "CONVERSION") add("CONVERSION_FEE", money(d.fee));
      else if (a.type === "DEPOSIT") add("DEPOSIT_FEE", money(d.fee));
      else if (a.type === "WITHDRAWAL") add("WITHDRAWAL_FEE", money(d.fee));
      else if (a.type === "CHARGE" && a.amount) add("CHARGE", { amount: Math.abs(a.amount.amount), currency: a.amount.currency });
    }
  return out;
}

export interface FeeReport {
  year: number;
  totalHuf: number;
  count: number;
  byKind: { kind: string; label: string; huf: number; count: number }[];
  byInstrument: { instrument: string; huf: number }[];
  /** Index 0 = January. */
  byMonth: number[];
}

/**
 * The year's fees in forints: each at the rate of its own day (`rate(ccy, atIso)`,
 * the app's histFxRate over its conversions). A year is the LOCAL calendar year.
 */
export function feeReport(entries: FeeEntry[], year: number, rate: (currency: string, atIso: string) => number): FeeReport {
  const kinds = new Map<string, { huf: number; count: number }>();
  const instruments = new Map<string, number>();
  const byMonth = Array<number>(12).fill(0);
  let totalHuf = 0;
  let count = 0;
  for (const e of entries) {
    const d = new Date(e.at);
    if (d.getFullYear() !== year) continue;
    const huf = e.currency === "HUF" ? e.amount : e.amount * rate(e.currency, e.at);
    totalHuf += huf;
    count++;
    byMonth[d.getMonth()] += huf;
    const k = kinds.get(e.kind) ?? { huf: 0, count: 0 };
    kinds.set(e.kind, { huf: k.huf + huf, count: k.count + 1 });
    if (e.instrument) instruments.set(e.instrument, (instruments.get(e.instrument) ?? 0) + huf);
  }
  return {
    year,
    totalHuf,
    count,
    byKind: [...kinds.entries()].map(([kind, v]) => ({ kind, label: feeLabel(kind), ...v })).sort((a, b) => b.huf - a.huf),
    byInstrument: [...instruments.entries()].map(([instrument, huf]) => ({ instrument, huf })).sort((a, b) => b.huf - a.huf),
    byMonth,
  };
}

/** The years that have a fee, newest first. */
export function feeYears(entries: FeeEntry[]): number[] {
  return [...new Set(entries.map((e) => new Date(e.at).getFullYear()))].sort((a, b) => b - a);
}
