// The single items live in this device's database. 1Money items are only on the
// device that imported them (their notes can carry people's names);
// PocketPilot's have no notes and reach every device through the sync repo
// (cashflowRemote.ts). The monthly sums and the skips sync as prefs.

import { db } from "./db";
import {
  applyCashflowImport,
  loadCashflow,
  loadCashflowSkips,
  reconcileSkips,
  saveCashflow,
  saveCashflowSkips,
  type CashflowItem,
} from "./cashflow";
import { planRemoteCashflow, type RemoteCashflow } from "./cashflowRemote";
import { saveBrokerFlows } from "./brokerFlows";
import type { CashflowImport } from "./parsers/types";

export async function loadCashflowItems(): Promise<CashflowItem[]> {
  try {
    return await db.cashflowItems.toArray();
  } catch {
    return [];
  }
}

/** Fired on window after the stored items changed. */
export const ITEMS_EVENT = "pf-cashflow-items";

/** The items of the given months are replaced by the new ones; other months stay. */
export async function replaceCashflowItems(items: CashflowItem[], months: string[]) {
  await db.transaction("rw", db.cashflowItems, async () => {
    await db.cashflowItems.where("month").anyOf(months).delete();
    await db.cashflowItems.bulkPut(items);
  });
  if (typeof window !== "undefined") window.dispatchEvent(new Event(ITEMS_EVENT));
}

const REMOTE_KEY = "pf-cashflow-remote";

/** The PocketPilot file this device took in last. */
export interface RemoteCashflowState {
  generatedAt: string;
  /** Skips that found no item in it. */
  dropped: number;
}

export function loadRemoteCashflowState(): RemoteCashflowState | null {
  try {
    const v = JSON.parse(localStorage.getItem(REMOTE_KEY) ?? "null");
    return typeof v?.generatedAt === "string" ? { generatedAt: v.generatedAt, dropped: Number(v.dropped) || 0 } : null;
  } catch {
    return null;
  }
}

/**
 * Take in the PocketPilot file, once per export (again if this device's items
 * were cleared meanwhile, or the stored months lack something of the file). True when it changed something here.
 */
export async function importRemoteCashflow(remote: RemoteCashflow): Promise<boolean> {
  const last = loadRemoteCashflowState();
  const stored = loadCashflow();
  const plan = planRemoteCashflow(remote, stored, loadCashflowSkips());
  // An older version of the app may have taken this very file and left out what it did not know yet.
  const complete = JSON.stringify(plan.months) === JSON.stringify(stored);
  if (last?.generatedAt === remote.generatedAt && complete && (await db.cashflowItems.count()) > 0) return false;
  saveBrokerFlows(remote.brokerFlows);
  // Items first (see importCashflow); the state before the prefs, so a view reloading on them reads it.
  await replaceCashflowItems(plan.items, plan.covered);
  try {
    // Applied again, the skips are settled already: the first count stays.
    const dropped = last?.generatedAt === remote.generatedAt ? last.dropped : plan.dropped;
    localStorage.setItem(REMOTE_KEY, JSON.stringify({ generatedAt: remote.generatedAt, dropped }));
  } catch {
    /* ignore */
  }
  saveCashflowSkips(plan.skips);
  saveCashflow(plan.months);
  return true;
}

/**
 * Save an 1Money import: the items here, the monthly sums as a synced pref,
 * and drop the skips whose item is gone (e.g. recategorised in 1Money).
 * The items go first, so a view reloading on the pref change finds them.
 */
export async function importCashflow(cf: CashflowImport): Promise<{ droppedSkips: number }> {
  const months = cf.months.map((m) => m.month);
  await replaceCashflowItems(cf.items, months);
  applyCashflowImport(cf);
  const { kept, dropped } = reconcileSkips(loadCashflowSkips(), cf.items, months);
  if (dropped.length > 0) saveCashflowSkips(kept);
  return { droppedSkips: dropped.length };
}
