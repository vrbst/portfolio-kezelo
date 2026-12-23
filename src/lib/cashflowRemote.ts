// The cash flow PocketPilot hands over: cashflow/pocketpilot.json of the sync
// repo, written on the owner's PC after the bank refreshes
// (scripts/notify/cashflow/). Payday months with their items (day, category,
// forints, account — no partner, no note), the running month partial, and the
// rows to or from a broker. Pure functions: the app, the bot and the writing
// job share them.

import {
  mergeCashflow,
  monthSums,
  reconcileSkips,
  type CashflowItem,
  type CashflowMonth,
  type CashflowSkip,
} from "./cashflow";
import { isBrokerFlow, type BrokerFlow } from "./brokerFlows";
import { isMonthStarts, type MonthStarts } from "./monthStarts";

export const REMOTE_CASHFLOW_PATH = "cashflow/pocketpilot.json";
/** 2: months may be partial (`through`), and the broker rows; 1 is still read. */
const VERSION = 2;

/** [id, day, month index, 1 = income, category index, account index, forints, 1 = pending] */
type Fields = [string, string, number, 0 | 1, number, number, number];
type Row = [...Fields, 1?];

/** `through`: the day the data reaches; unset = the whole month. */
export interface RemoteMonth {
  month: string;
  end: string;
  through?: string;
  /** Forints put aside in the month, net; missing in older files. */
  saved?: number;
  /** Forints on the bank accounts together at the close; only on the last closed month. */
  free?: number;
}

export interface RemoteCashflowFile {
  version: 1 | typeof VERSION;
  /** ISO instant of the export: the months' importedAt. */
  generatedAt: string;
  months: RemoteMonth[];
  categories: string[];
  accounts: string[];
  items: Row[];
  broker?: BrokerFlow[];
  /** First days the owner chose for a month; missing in older files. */
  monthStarts?: MonthStarts;
}

export interface RemoteCashflow {
  generatedAt: string;
  months: CashflowMonth[];
  items: CashflowItem[];
  brokerFlows: BrokerFlow[];
  monthStarts: MonthStarts;
}

export function buildRemoteCashflow(
  generatedAt: string,
  months: RemoteMonth[],
  items: Omit<CashflowItem, "note">[],
  broker: BrokerFlow[] = [],
  monthStarts: MonthStarts = {},
): RemoteCashflowFile {
  const categories: string[] = [];
  const accounts: string[] = [];
  const index = (list: string[], value: string) => {
    const at = list.indexOf(value);
    return at >= 0 ? at : list.push(value) - 1;
  };
  const monthAt = new Map(months.map((m, i) => [m.month, i]));
  return {
    version: VERSION,
    generatedAt,
    months: months.map(({ month, end, through, saved, free }) => ({
      month,
      end,
      ...(through && through < end ? { through } : {}),
      ...(saved !== undefined ? { saved } : {}),
      ...(free !== undefined ? { free } : {}),
    })),
    categories,
    accounts,
    items: items.map((i): Row => {
      const at = monthAt.get(i.month);
      if (at === undefined) throw new Error(`Tétel ismeretlen hónapban: ${i.month}`);
      const row: Fields = [i.id, i.day, at, i.kind === "income" ? 1 : 0, index(categories, i.category), index(accounts, i.account), i.huf];
      return i.pending ? [...row, 1] : row;
    }),
    broker,
    ...(Object.keys(monthStarts).length ? { monthStarts } : {}),
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The months and items of a stored file; throws on a damaged or newer one. */
export function parseRemoteCashflow(text: string): RemoteCashflow {
  const bad = () => new Error("A PocketPilot pénzáramlás-fájlja hibás vagy újabb verziójú.");
  const f = JSON.parse(text) as Partial<RemoteCashflowFile> | null;
  const { generatedAt, months, categories, accounts, items: rows, broker = [], monthStarts = {} } = f ?? {};
  if (
    (f?.version !== 1 && f?.version !== VERSION) ||
    typeof generatedAt !== "string" ||
    !Array.isArray(months) ||
    !Array.isArray(categories) ||
    !Array.isArray(accounts) ||
    !Array.isArray(rows) ||
    !months.every((m) => MONTH.test(m?.month) && DAY.test(m?.end) && (m.through === undefined || DAY.test(m.through)) && (m.saved === undefined || Number.isFinite(m.saved)) && (m.free === undefined || Number.isFinite(m.free))) ||
    !Array.isArray(broker) ||
    !broker.every(isBrokerFlow) ||
    !isMonthStarts(monthStarts)
  )
    throw bad();
  const items = rows.map((r): CashflowItem => {
    if (!Array.isArray(r)) throw bad();
    const [id, day, m, income, c, a, huf, pending] = r;
    const month = months[m]?.month;
    const category = categories[c];
    const account = accounts[a];
    if (
      typeof id !== "string" ||
      !DAY.test(day) ||
      !month ||
      typeof category !== "string" ||
      typeof account !== "string" ||
      !Number.isFinite(huf)
    )
      throw bad();
    return {
      id,
      month,
      day,
      kind: income === 1 ? "income" : "expense",
      category,
      huf,
      account,
      note: "",
      ...(pending === 1 ? { pending: true } : {}),
    };
  });
  const byMonth = new Map(months.map((m) => [m.month, m]));
  return {
    generatedAt,
    items,
    brokerFlows: broker,
    monthStarts,
    months: monthSums(items).map((m): CashflowMonth => {
      const { end, through = end, saved, free } = byMonth.get(m.month)!;
      return { ...m, ...(saved !== undefined ? { saved } : {}), ...(free !== undefined ? { free } : {}), through, end, importedAt: generatedAt, source: "pocketpilot" };
    }),
  };
}

/**
 * Skips made on other ids (the 1Money items) move to the item with the same
 * month, side, category and amount. Equal items are interchangeable for the
 * sums, so each skip takes the next free one.
 */
export function remapSkips(skips: CashflowSkip[], items: CashflowItem[]): CashflowSkip[] {
  const ids = new Set(items.map((i) => i.id));
  const taken = new Set(skips.filter((s) => ids.has(s.id)).map((s) => s.id));
  return skips.map((s) => {
    if (ids.has(s.id)) return s;
    const match = items.find(
      (i) =>
        !taken.has(i.id) &&
        i.month === s.month &&
        i.kind === s.kind &&
        i.category === s.category &&
        Math.abs(i.huf - s.huf) < 0.5,
    );
    if (!match) return s;
    taken.add(match.id);
    return { ...s, id: match.id, huf: match.huf };
  });
}

/**
 * What the file changes on top of the stored data: its months that are not older
 * than the stored copy (a later 1Money import keeps its month), their items, and
 * the skips moved to them.
 */
export function planRemoteCashflow(remote: RemoteCashflow, stored: CashflowMonth[], skips: CashflowSkip[]) {
  const have = new Map(stored.map((m) => [m.month, m.importedAt ?? ""]));
  const taken = remote.months.filter((m) => m.importedAt >= (have.get(m.month) ?? ""));
  const covered = taken.map((m) => m.month);
  const monthSet = new Set(covered);
  const items = remote.items.filter((i) => monthSet.has(i.month));
  const { kept, dropped } = reconcileSkips(remapSkips(skips, items), items, covered);
  return { months: mergeCashflow(stored, taken), covered, items, skips: kept, dropped: dropped.length };
}
