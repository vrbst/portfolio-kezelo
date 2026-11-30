// Money the bank saw going to or coming from a broker (PocketPilot flags the
// rows, see cashflowRemote.ts). Until the broker's statement is imported, no
// transaction matches such a row: that is the "upload the statement" to-do. An
// import fulfils it by itself — matched on the amount and the day.

import { txDay } from "./day";
import type { Account, Transaction } from "./model";

export type Broker = "lightyear" | "allamkincstar";

export interface BrokerFlow {
  /** The bank row's id. */
  id: string;
  /** "YYYY-MM-DD", the bank's day. */
  day: string;
  broker: Broker;
  /** True: the money left the bank for the broker. */
  out: boolean;
  /** Unsigned, in `currency`. */
  amount: number;
  currency: string;
}

const KEY = "pf-broker-flows";
/** Fired on window after the stored rows changed. */
export const BROKER_FLOWS_EVENT = "pf-broker-flows";

export const isBrokerFlow = (f: unknown): f is BrokerFlow => {
  const x = f as BrokerFlow | null;
  return (
    !!x &&
    typeof x.id === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(x.day) &&
    (x.broker === "lightyear" || x.broker === "allamkincstar") &&
    typeof x.out === "boolean" &&
    Number.isFinite(x.amount) &&
    typeof x.currency === "string"
  );
};

export function loadBrokerFlows(): BrokerFlow[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter(isBrokerFlow) : [];
  } catch {
    return [];
  }
}

/** Kept on each device: every one reads them from the sync repo's file itself. */
export function saveBrokerFlows(flows: BrokerFlow[]) {
  try {
    const json = JSON.stringify(flows);
    if (localStorage.getItem(KEY) === json) return;
    localStorage.setItem(KEY, json);
    if (typeof window !== "undefined") window.dispatchEvent(new Event(BROKER_FLOWS_EVENT));
  } catch {
    /* ignore */
  }
}

/** The statement may book the money some days before or after the bank. */
export const MATCH_DAYS = 5;

const dayNumber = (day: string) => Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86_400_000;

/** Money sent shows as a deposit; money paid back as a withdrawal, or directly as the interest / redemption. */
const typesFor = (out: boolean) => (out ? ["deposit"] : ["withdrawal", "interest", "redemption"]);

/**
 * The rows no imported transaction covers: same broker and currency, the same
 * amount (a card deposit's fee included) within MATCH_DAYS. Each transaction
 * covers one row, the closest day first.
 */
export function unmatchedBrokerFlows(
  flows: BrokerFlow[],
  accounts: Pick<Account, "id" | "provider">[],
  transactions: Transaction[],
): BrokerFlow[] {
  if (flows.length === 0) return [];
  const provider = new Map(accounts.map((a) => [a.id, a.provider]));
  const used = new Set<string>();
  const covered = new Set<BrokerFlow>();
  const pairs: { flow: BrokerFlow; tx: Transaction; days: number }[] = [];
  for (const flow of flows) {
    const types = typesFor(flow.out);
    const tolerance = flow.currency === "HUF" ? 1 : 0.01;
    for (const tx of transactions) {
      if (provider.get(tx.accountId) !== flow.broker || tx.currency !== flow.currency || !types.includes(tx.type)) continue;
      const amount = Math.abs(tx.netAmount ?? tx.grossAmount ?? 0);
      const withFee = amount + Math.abs(tx.fee ?? 0);
      if (![amount, withFee].some((a) => Math.abs(a - flow.amount) <= tolerance + 1e-9)) continue;
      const days = Math.abs(dayNumber(txDay(tx.date)) - dayNumber(flow.day));
      if (days <= MATCH_DAYS) pairs.push({ flow, tx, days });
    }
  }
  pairs.sort((a, b) => a.days - b.days || a.flow.day.localeCompare(b.flow.day));
  for (const { flow, tx } of pairs) {
    if (covered.has(flow) || used.has(tx.id)) continue;
    covered.add(flow);
    used.add(tx.id);
  }
  return flows.filter((f) => !covered.has(f));
}
