// The daily check of the app against the connector: do the papers and the cash
// of each account agree? What the app holds is the statement CSV's rows plus,
// for the accounts switched on, the feed's (the same rows the app and the bot
// build). A difference usually means a missing row: a statement not imported
// yet. Pure; the job decides when it is worth a message.

import { activityToTransactions, compareBalances, planFeed, suggestAccountMap, unmappedAccounts, type BalanceDiff } from "../../../src/lib/lightyearMap";
import type { RemoteLightyearFile } from "../../../src/lib/lightyearRemote";
import type { Account, Instrument, Transaction } from "../../../src/lib/model";
import { computeAccountSummary } from "../../../src/lib/portfolio";

export interface AppState {
  accounts: Account[];
  transactions: Transaction[];
  instruments: Instrument[];
}

export interface Mismatch {
  /** The app account's name. */
  account: string;
  diffs: BalanceDiff[];
}

export function reconcile(file: RemoteLightyearFile, app: AppState): Mismatch[] {
  const plan = planFeed(file, app.accounts, app.transactions.map((t) => t.id));
  const txs = [...app.transactions, ...plan.transactions];
  const instruments = new Map([...app.instruments, ...plan.instruments].map((i) => [i.key, i]));
  const found: Mismatch[] = [];
  for (const s of suggestAccountMap(file, app.accounts, txs, [...instruments.values()])) {
    const account = app.accounts.find((a) => a.id === s.accountId);
    const ly = file.accounts.find((a) => a.id === s.lyId);
    if (!account || !ly) continue;
    // Instruments the connector knows and the app not yet (a paper bought after the last import) still need a name.
    for (const i of activityToTransactions(file, ly, account.id).instruments) if (!instruments.has(i.key)) instruments.set(i.key, i);
    const diffs = compareBalances(file, ly, computeAccountSummary(account, txs, instruments, new Map(), {}), instruments);
    if (diffs.length) found.push({ account: account.name, diffs });
  }
  return found;
}

/** The same differences give the same key (an amount that moved is a new difference). */
export function mismatchKey(m: Mismatch[]): string {
  return JSON.stringify(m.map((x) => [x.account, x.diffs.map((d) => [d.kind, d.what, d.app, d.lightyear])]).sort());
}

const num = new Intl.NumberFormat("hu-HU", { maximumFractionDigits: 6 });

export function mismatchMessage(m: Mismatch[]): string {
  const lines = ["⚠️ Lightyear-egyeztetés: az app adata két egymást követő ellenőrzésnél is eltér a Lightyearétől."];
  for (const x of m) {
    lines.push("", x.account);
    for (const d of x.diffs)
      lines.push(
        d.kind === "holding"
          ? `• ${d.what}: az appban ${num.format(d.app)} db, a Lightyearben ${num.format(d.lightyear)} db`
          : `• ${d.what} készpénz: az appban ${num.format(d.app)}, a Lightyearben ${num.format(d.lightyear)}`,
      );
  }
  lines.push("", "Valószínűleg hiányzik egy tétel: importáld a friss kivonatot, vagy kapcsold át a számlát automatikus adatra (Importálás oldal).");
  return lines.join("\n");
}

/** The connector accounts the app has no account for (the ids already announced left out). */
export function newAccountsToTell(file: RemoteLightyearFile, app: AppState, announced: string[]): { id: string; name: string }[] {
  return unmappedAccounts(file, app.accounts, app.transactions, app.instruments)
    .filter((a) => !announced.includes(a.id))
    .map((a) => ({ id: a.id, name: a.name }));
}

export function newAccountMessage(names: string[]): string {
  return `🆕 Új Lightyear-számla: ${names.join(", ")}. Az app a következő megnyitásánál létrehozza hozzá a számlát (TBSZ-nél a gyűjtőévvel), és onnantól automatikusan frissül.`;
}

/**
 * The January reminder about the new TBSZ vintage: a new account is visible to
 * the connector only if it was granted access, and that cannot be asked. Once a
 * year, and not when an account of that year is visible already.
 */
export function tbszReminder(file: RemoteLightyearFile, now: Date, lastYear: number | undefined): string | undefined {
  const year = now.getFullYear();
  if (now.getMonth() !== 0 || lastYear === year) return undefined;
  if (file.accounts.some((a) => a.name.includes(String(year)))) return undefined;
  return `📅 Új TBSZ-gyűjtőév (${year}): ha nyitottál új TBSZ-t a Lightyearben, add meg rá az engedélyt a connectornál (Lightyear → csatlakoztatott alkalmazások), különben az app nem látja. Ha nem nyitottál, ez az üzenet nem érint.`;
}
