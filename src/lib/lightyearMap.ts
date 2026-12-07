// The Lightyear connector's activities as the app's own transactions — and the
// check that lets an account switch from the statement CSV to them.
//
// The mapping copies the CSV's conventions (src/lib/parsers/lightyear.ts), so
// the same computation (computeAccountSummary) gives the same numbers:
//   buy   gross = what was paid (fees included), fee, net = the value without fees
//   sell  gross = the value without fees, fee, net = what came in
//   conversion = two legs of one reference; the sending leg: gross = the whole
//         amount that left, fee, net = gross less the fee; the HUF→X receiving
//         leg carries the HUF-per-unit rate of the net amount
//   an internal transfer is a deposit / withdrawal with an `IT-` reference
//
// SWITCHING NEVER REWRITES HISTORY. The sync merges transactions by id with the
// local copy winning, and has no transaction tombstones: a rewritten or deleted
// row would be undone by the next device. So the rows the CSV already has stay
// as they are, and the activities AFTER the last one the CSV knows (the cutoff,
// `lightyearFrom`) are added, with ids that are the same on every device.

import type { Account, Instrument, InstrumentType, Transaction, TxType } from "./model";
import { computeAccountSummary } from "./portfolio";
import { hashId, slug } from "./parsers/util";
import {
  activityKeys,
  type LyAccount,
  type LyActivity,
  type LyMoney,
  type RemoteLightyearFile,
} from "./lightyearRemote";

export interface MapResult {
  /** With their activity's instant (ms), in the order of the activities. */
  txs: { tx: Transaction; at: number }[];
  instruments: Instrument[];
  warnings: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const money = (v: unknown): LyMoney | undefined =>
  isObj(v) && typeof v.amount === "number" && typeof v.currency === "string" ? { amount: v.amount, currency: v.currency } : undefined;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const abs = (v: number | undefined) => (v === undefined ? undefined : Math.abs(v));

/** The sum of an order's fee map ({ EXECUTION_FEE: { amount, currency }, … }), in the order's currency. */
function orderFees(details: Record<string, unknown>): number {
  const fees = isObj(details.fees) ? details.fees : {};
  return Object.values(fees).reduce<number>((sum, f) => sum + (money(f)?.amount ?? 0), 0);
}

const INSTRUMENT_TYPES: Record<string, InstrumentType> = { ETF: "etf", ETN: "etf", COMMON_STOCK: "stock", FUND: "fund" };

const REF_PREFIX: Record<string, string> = {
  ORDER: "OR",
  CONVERSION: "CN",
  INTERNAL_TRANSFER: "IT",
  DEPOSIT: "DT",
  WITHDRAWAL: "WD",
  DIVIDEND: "DV",
  INTEREST: "IN",
  CHARGE: "CH",
  TRANSACTION: "TX",
};

/** The instant an activity happened: the fill of an order, else its time. */
export function activityInstant(a: LyActivity): string {
  const fill = a.details?.fillTime;
  return new Date(typeof fill === "string" && !Number.isNaN(Date.parse(fill)) ? fill : a.time).toISOString();
}

export function instrumentKeyOf(file: RemoteLightyearFile, instrumentId: string | undefined): string | undefined {
  if (!instrumentId) return undefined;
  const i = file.instruments[instrumentId];
  return i?.isin || (i?.symbol ? slug(i.symbol) : undefined) || instrumentId;
}

/** The completed activities of one Lightyear account as transactions of the app account `accountId`. */
export function activityToTransactions(file: RemoteLightyearFile, ly: LyAccount, accountId: string): MapResult {
  const out: MapResult = { txs: [], instruments: [], warnings: [] };
  const keys = activityKeys(ly.activities);
  const seenInstruments = new Map<string, Instrument>();
  const unknown = new Set<string>();

  ly.activities.forEach((a, index) => {
    // Pending, cancelled, failed: nothing moved (yet). A pending one counts once it completes.
    if (a.state !== "COMPLETE") return;
    const key = keys[index];
    const instant = activityInstant(a);
    const at = Date.parse(instant);
    const d = a.details ?? {};
    const ref = `${REF_PREFIX[a.type] ?? "LY"}-API-${hashId(key).toUpperCase()}`;
    const amt = a.amount;

    const push = (type: TxType, t: Omit<Transaction, "id" | "accountId" | "date" | "type" | "reference">, leg = "") => {
      const reference = ref;
      out.txs.push({
        at,
        tx: {
          id: hashId(accountId, reference, instant, type, t.instrumentKey, t.currency, t.grossAmount ?? t.netAmount, leg),
          accountId,
          date: instant,
          type,
          reference,
          ...t,
        },
      });
    };

    switch (a.type) {
      case "ORDER": {
        const side = d.side;
        const total = money(d.totalCostOrProceeds);
        const without = money(d.valueExcludingFees);
        const qty = num(d.filledQuantity);
        const instrumentKey = instrumentKeyOf(file, a.instrumentId);
        if ((side !== "BUY" && side !== "SELL") || !total || !qty || !instrumentKey) {
          out.warnings.push(`Egy rendelés (${instant}) hiányos, kimaradt.`);
          return;
        }
        const fee = orderFees(d);
        const inst = file.instruments[a.instrumentId!];
        if (!seenInstruments.has(instrumentKey))
          seenInstruments.set(instrumentKey, {
            key: instrumentKey,
            name: inst?.symbol || inst?.name || instrumentKey,
            type: INSTRUMENT_TYPES[inst?.type ?? ""] ?? "etf",
            isin: inst?.isin || undefined,
            ticker: inst?.symbol || undefined,
            currency: inst?.currency || total.currency,
          });
        const price = money(d.averagePrice)?.amount;
        const common = { instrumentKey, quantity: qty, pricePerUnit: price, currency: total.currency, ...(fee ? { fee } : {}) };
        if (side === "BUY") push("buy", { ...common, grossAmount: Math.abs(total.amount), netAmount: without ? Math.abs(without.amount) : Math.abs(total.amount) - fee });
        else push("sell", { ...common, grossAmount: without ? Math.abs(without.amount) : Math.abs(total.amount) + fee, netAmount: Math.abs(total.amount) });
        return;
      }
      case "CONVERSION": {
        const from = money(d.fromAmount);
        const to = money(d.toAmount);
        const feeAmount = abs(money(d.fee)?.amount) ?? 0;
        if (!from || !to || !to.amount) {
          out.warnings.push(`Egy átváltás (${instant}) hiányos, kimaradt.`);
          return;
        }
        const sent = Math.abs(from.amount);
        const rate = num(d.rate);
        push("conversion", { currency: from.currency, grossAmount: -sent, ...(feeAmount ? { fee: feeAmount } : {}), netAmount: -(sent - feeAmount), ...(rate ? { fxRate: rate } : {}) }, "from");
        // HUF → X: the receiving leg carries the HUF per unit of what the forints really bought.
        push("conversion", { currency: to.currency, grossAmount: Math.abs(to.amount), netAmount: Math.abs(to.amount), ...(from.currency === "HUF" ? { fxRate: (sent - feeAmount) / Math.abs(to.amount) } : {}) }, "to");
        return;
      }
      case "DEPOSIT":
      case "WITHDRAWAL":
      case "INTERNAL_TRANSFER": {
        if (!amt) {
          out.warnings.push(`Egy ${a.type} (${instant}) összeg nélkül, kimaradt.`);
          return;
        }
        const type: TxType = a.type === "DEPOSIT" ? "deposit" : a.type === "WITHDRAWAL" ? "withdrawal" : amt.amount >= 0 ? "deposit" : "withdrawal";
        const fee = abs(money(d.fee)?.amount);
        push(type, { currency: amt.currency, grossAmount: Math.abs(amt.amount), netAmount: Math.abs(amt.amount), ...(fee ? { fee } : {}) });
        return;
      }
      case "DIVIDEND":
      case "INTEREST": {
        if (!amt) return;
        push(a.type === "DIVIDEND" ? "dividend" : "interest", { currency: amt.currency, grossAmount: amt.amount, netAmount: amt.amount, instrumentKey: instrumentKeyOf(file, a.instrumentId) });
        return;
      }
      case "CHARGE": {
        if (!amt) return;
        push("fee", { currency: amt.currency, fee: Math.abs(amt.amount), netAmount: -Math.abs(amt.amount) });
        return;
      }
      case "TRANSACTION": {
        // Tax withholding: money out, counted as tax.
        if (amt && amt.amount < 0) {
          push("fee", { currency: amt.currency, netAmount: amt.amount, taxAmount: Math.abs(amt.amount) });
          return;
        }
        unknown.add(a.type);
        return;
      }
      default:
        unknown.add(a.type);
    }
  });

  for (const type of unknown) out.warnings.push(`A(z) ${type} típusú tevékenységeket az app még nem ismeri, kimaradtak.`);
  out.instruments = [...seenInstruments.values()];
  return out;
}

// ---- matching the CSV rows to the activities -----------------------------------

const r2 = (n: number | undefined) => Math.round(Math.abs(n ?? 0) * 100) / 100;

/** What a row is, without its time: type, paper, currency, amount (and quantity). Rows of a pair agree on it. */
function signature(t: Transaction): string {
  const amount = t.type === "buy" || t.type === "conversion" ? t.grossAmount ?? t.netAmount : t.type === "sell" ? t.netAmount ?? t.grossAmount : t.netAmount ?? t.grossAmount;
  const qty = t.type === "buy" || t.type === "sell" ? Math.round((t.quantity ?? 0) * 1e6) / 1e6 : "";
  return [t.type, t.instrumentKey ?? "", t.currency, r2(amount), qty].join("|");
}

/** Rows of the CSV and of the connector are at most this far apart in time (the CSV's clock is not exact). */
const PAIR_WINDOW_MS = 36 * 3_600_000;

export interface Pairing {
  /** The API rows the CSV already has, with the CSV row they matched. */
  matched: { api: { tx: Transaction; at: number }; csv: Transaction }[];
  apiOnly: { tx: Transaction; at: number }[];
  csvOnly: Transaction[];
}

/** One-to-one, in time order: an API row takes the nearest unclaimed CSV row of the same signature. */
export function pairRows(csv: Transaction[], api: { tx: Transaction; at: number }[]): Pairing {
  const free = new Map<string, Transaction[]>();
  for (const t of csv) {
    const k = signature(t);
    free.set(k, [...(free.get(k) ?? []), t]);
  }
  const matched: Pairing["matched"] = [];
  const apiOnly: Pairing["apiOnly"] = [];
  for (const row of [...api].sort((a, b) => a.at - b.at)) {
    const list = free.get(signature(row.tx)) ?? [];
    let best = -1;
    let bestGap = PAIR_WINDOW_MS + 1;
    list.forEach((c, i) => {
      const gap = Math.abs(Date.parse(c.date) - row.at);
      if (gap < bestGap) {
        best = i;
        bestGap = gap;
      }
    });
    if (best < 0) apiOnly.push(row);
    else matched.push({ api: row, csv: list.splice(best, 1)[0] });
  }
  return { matched, apiOnly, csvOnly: [...free.values()].flat() };
}

// ---- which account is which ---------------------------------------------------

export interface MapSuggestion {
  lyId: string;
  accountId?: string;
  /** Why this one (or why none). */
  reason: string;
}

const isinOf = (file: RemoteLightyearFile, instrumentId: string) => instrumentKeyOf(file, instrumentId) ?? instrumentId;

/**
 * Which app account is which Lightyear account: by what they hold (the papers
 * and quantities); accounts that hold nothing, by how many transfers they have.
 * One-to-one, best score first; an account with a `lightyearId` is fixed.
 */
export function suggestAccountMap(
  file: RemoteLightyearFile,
  accounts: Account[],
  txs: Transaction[],
  instruments: Instrument[],
): MapSuggestion[] {
  const lyAccounts = file.accounts;
  const lightyear = accounts.filter((a) => a.provider === "lightyear");
  const imap = new Map(instruments.map((i) => [i.key, i]));
  const held = (a: Account) => {
    const s = computeAccountSummary(a, txs, imap, new Map(), {});
    return new Map(s.holdings.map((h) => [h.instrumentKey, h.quantity]));
  };
  const transfers = (a: Account) => txs.filter((t) => t.accountId === a.id && (t.type === "deposit" || t.type === "withdrawal")).length;
  const lyTransfers = (l: LyAccount) => l.activities.filter((x) => x.state === "COMPLETE" && ["DEPOSIT", "WITHDRAWAL", "INTERNAL_TRANSFER"].includes(x.type)).length;

  const heldBy = new Map(lightyear.map((a) => [a.id, held(a)]));
  const scores: { ly: LyAccount; app: Account; score: number }[] = [];
  for (const ly of lyAccounts)
    for (const app of lightyear) {
      const lyHeld = new Map(ly.holdings.map((h) => [isinOf(file, h.instrumentId), h.quantity]));
      const appHeld = heldBy.get(app.id)!;
      const common = [...lyHeld.keys()].filter((k) => appHeld.has(k)).length;
      const different = lyHeld.size + appHeld.size - 2 * common;
      scores.push({ ly, app, score: common * 1000 - different * 100 - Math.abs(transfers(app) - lyTransfers(ly)) });
    }
  const usedLy = new Set<string>();
  const usedApp = new Set<string>();
  const result = new Map<string, MapSuggestion>();
  for (const a of lightyear.filter((x) => x.lightyearId && lyAccounts.some((l) => l.id === x.lightyearId))) {
    usedLy.add(a.lightyearId!);
    usedApp.add(a.id);
    result.set(a.lightyearId!, { lyId: a.lightyearId!, accountId: a.id, reason: "már bekötve" });
  }
  for (const s of scores.sort((x, y) => y.score - x.score)) {
    if (usedLy.has(s.ly.id) || usedApp.has(s.app.id)) continue;
    usedLy.add(s.ly.id);
    usedApp.add(s.app.id);
    result.set(s.ly.id, { lyId: s.ly.id, accountId: s.app.id, reason: s.score >= 1000 ? "ugyanazokat a papírokat tartja" : "átutalásai száma hasonló" });
  }
  return lyAccounts.map((l) => result.get(l.id) ?? { lyId: l.id, reason: "nincs hozzá való számla az appban" });
}

// ---- the check ------------------------------------------------------------------

export interface CheckItem {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface AccountCheck {
  accountId: string;
  lyId: string;
  name: string;
  /** Every item is ok: the account may switch. */
  ok: boolean;
  items: CheckItem[];
  /** The newest activity the CSV already has (ISO): the feed adds what is after it. */
  cutoff?: string;
  counts: { matched: number; fresh: number; gaps: number; csvOnly: number };
  /** The rows the feed would add. */
  fresh: Transaction[];
  instruments: Instrument[];
}

const QTY_TOL = 1e-6;
const cashTol = (ccy: string) => (ccy === "HUF" ? 2 : 0.02);

export interface BalanceDiff {
  kind: "holding" | "cash";
  /** The paper (ticker or name) or the currency. */
  what: string;
  app: number;
  lightyear: number;
}

/** Where an account's holdings and cash differ from what the connector reports (empty = they agree). */
export function compareBalances(
  file: RemoteLightyearFile,
  ly: LyAccount,
  summary: ReturnType<typeof computeAccountSummary>,
  instruments: Map<string, Instrument>,
): BalanceDiff[] {
  const diffs: BalanceDiff[] = [];
  const haveQty = new Map(summary.holdings.map((h) => [h.instrumentKey, h.quantity]));
  const wantQty = new Map(ly.holdings.map((h) => [isinOf(file, h.instrumentId), h.quantity]));
  for (const k of new Set([...haveQty.keys(), ...wantQty.keys()])) {
    const app = haveQty.get(k) ?? 0;
    const lightyear = wantQty.get(k) ?? 0;
    if (Math.abs(app - lightyear) > QTY_TOL) diffs.push({ kind: "holding", what: instruments.get(k)?.ticker ?? instruments.get(k)?.name ?? k, app, lightyear });
  }
  const wantCash = new Map(ly.cash.map((c) => [c.currency, c.amount]));
  for (const c of new Set([...Object.keys(summary.cash), ...wantCash.keys()])) {
    const app = summary.cash[c] ?? 0;
    const lightyear = wantCash.get(c) ?? 0;
    if (Math.abs(app - lightyear) > cashTol(c)) diffs.push({ kind: "cash", what: c, app: Math.round(app * 100) / 100, lightyear });
  }
  return diffs;
}

/**
 * Would the account match Lightyear after switching? The ledger it would have
 * (the CSV rows + the activities after the cutoff) is computed with the app's
 * own computeAccountSummary, and its holdings and cash are compared with what
 * the connector reports. Nothing is changed.
 */
export function verifyAccount(
  file: RemoteLightyearFile,
  ly: LyAccount,
  app: Account,
  txs: Transaction[],
  instruments: Instrument[],
): AccountCheck {
  const mapped = activityToTransactions(file, ly, app.id);
  const csv = txs.filter((t) => t.accountId === app.id);
  const pairing = pairRows(csv, mapped.txs);
  const cutoffAt = pairing.matched.reduce((m, p) => Math.max(m, p.api.at), 0);
  const fresh = pairing.apiOnly.filter((r) => r.at > cutoffAt);
  const gaps = pairing.apiOnly.filter((r) => r.at <= cutoffAt);
  // A CSV row older than everything the connector lists is outside its window, not a miss.
  const firstAt = mapped.txs.reduce((m, r) => Math.min(m, r.at), Infinity);
  const csvOnly = pairing.csvOnly.filter((t) => Date.parse(t.date) >= firstAt - PAIR_WINDOW_MS);

  const ledger = [...csv, ...fresh.map((r) => r.tx)];
  const imap = new Map([...instruments, ...mapped.instruments].map((i) => [i.key, i]));
  const summary = computeAccountSummary(app, ledger, imap, new Map(), {});
  const items: CheckItem[] = [];

  const diffs = compareBalances(file, ly, summary, imap);
  const show = (d: BalanceDiff) => `${d.what}: ${d.app} ≠ ${d.lightyear}`;
  const badQty = diffs.filter((d) => d.kind === "holding");
  const badCash = diffs.filter((d) => d.kind === "cash");
  items.push({ label: "A papírok darabszáma egyezik a Lightyearével", ok: badQty.length === 0, detail: badQty.map(show).join("; ") || undefined });
  items.push({ label: "A készpénz egyezik a Lightyearével", ok: badCash.length === 0, detail: badCash.map(show).join("; ") || undefined });

  items.push({
    label: "Nincs hézag: minden tevékenység, ami a határ előtt van, a CSV-ben is megvan",
    ok: gaps.length === 0,
    detail: gaps.length ? `${gaps.length} tevékenység hiányzik a CSV-ből (a legrégebbi: ${new Date(Math.min(...gaps.map((g) => g.at))).toISOString()})` : undefined,
  });
  items.push({
    label: "Nincs árva CSV-tétel: mindegyiknek van párja a Lightyearben",
    ok: csvOnly.length === 0,
    detail: csvOnly.length ? `${csvOnly.length} CSV-tételnek nincs párja (pl. ${csvOnly[0].type}, ${csvOnly[0].date})` : undefined,
  });
  if (mapped.warnings.length) items.push({ label: "Ismeretlen tevékenység", ok: false, detail: mapped.warnings.join(" ") });
  if (!pairing.matched.length) items.push({ label: "Van legalább egy közös tétel a CSV és a Lightyear között", ok: ly.activities.length === 0 && csv.length === 0 });

  return {
    accountId: app.id,
    lyId: ly.id,
    name: ly.name,
    ok: items.every((i) => i.ok),
    items,
    cutoff: cutoffAt ? new Date(cutoffAt).toISOString() : undefined,
    counts: { matched: pairing.matched.length, fresh: fresh.length, gaps: gaps.length, csvOnly: csvOnly.length },
    fresh: fresh.map((r) => r.tx),
    instruments: mapped.instruments,
  };
}

// ---- the feed ---------------------------------------------------------------------

/**
 * What the feed adds: for every account that has been switched on (`lightyearId`
 * + `lightyearFrom`), its completed activities after the cutoff that the app
 * does not have yet. The ids are deterministic, so the app and the bot — and
 * every device — build the same rows.
 */
export function planFeed(
  file: RemoteLightyearFile,
  accounts: Account[],
  have: Iterable<string>,
): { transactions: Transaction[]; instruments: Instrument[] } {
  const known = new Set(have);
  const transactions: Transaction[] = [];
  const instruments = new Map<string, Instrument>();
  for (const app of accounts) {
    if (!app.lightyearId || !app.lightyearFrom) continue;
    const ly = file.accounts.find((a) => a.id === app.lightyearId);
    if (!ly) continue;
    const from = Date.parse(app.lightyearFrom);
    const mapped = activityToTransactions(file, ly, app.id);
    const fresh = mapped.txs.filter((r) => r.at > from && !known.has(r.tx.id)).map((r) => r.tx);
    transactions.push(...fresh);
    const used = new Set(fresh.map((t) => t.instrumentKey));
    for (const i of mapped.instruments) if (used.has(i.key)) instruments.set(i.key, i);
  }
  return { transactions, instruments: [...instruments.values()] };
}

/** The accounts of the connector that no account of the app can stand for (every app account is taken, or there is none). */
export function unmappedAccounts(file: RemoteLightyearFile, accounts: Account[], txs: Transaction[], instruments: Instrument[]): LyAccount[] {
  const unmapped = new Set(suggestAccountMap(file, accounts, txs, instruments).filter((s) => !s.accountId).map((s) => s.lyId));
  return file.accounts.filter((a) => unmapped.has(a.id));
}

/** The id the app gives the account it builds for a connector account: the same on every device, so two devices never make two. */
export const autoAccountId = (lyId: string) => `ly-${lyId}`;

/**
 * The app account for a connector account that has none, e.g. a new TBSZ: the
 * name decides the kind ("TBSZ 2027" → tbsz, gyűjtőév 2027), it is switched on
 * from the start (every activity comes from the connector, there is no CSV).
 */
export function newAccountFor(ly: LyAccount): Account {
  const year = /tbsz\D{0,3}(\d{4})/i.exec(ly.name)?.[1];
  return {
    id: autoAccountId(ly.id),
    name: ly.name,
    provider: "lightyear",
    kind: year ? "tbsz" : "regular",
    currency: (ly.currency as Account["currency"]) ?? "HUF",
    ...(year ? { tbszYear: Number(year) } : {}),
    lightyearId: ly.id,
    lightyearFrom: new Date(0).toISOString(),
  };
}

/** The new accounts to create now: unmapped ones the user has not deleted before. */
export function accountsToCreate(
  file: RemoteLightyearFile,
  accounts: Account[],
  txs: Transaction[],
  instruments: Instrument[],
  deleted: Record<string, string>,
): Account[] {
  return unmappedAccounts(file, accounts, txs, instruments)
    .filter((l) => !(autoAccountId(l.id) in deleted))
    .map(newAccountFor);
}
