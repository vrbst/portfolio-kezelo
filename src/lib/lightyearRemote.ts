// What the Lightyear connector hands over: broker/lightyear.json of the sync
// repo, written on the owner's PC by the `lightyear-sync` job
// (scripts/notify/lightyear/). Per account: the cash, the holdings (quantities
// only: no prices or values, so the file changes when something HAPPENS, not
// with every quote) and the raw activity list (orders, conversions, deposits,
// transfers… with their fees). Pure functions: the app, the bot and the job
// share them. The activity → transaction mapping comes with the migration.

export const REMOTE_LIGHTYEAR_PATH = "broker/lightyear.json";
const VERSION = 1;

export interface LyMoney {
  amount: number;
  currency: string;
}

/** One entry of the connector's listActivity, as it comes (the fields we rely on are typed, the rest is kept). */
export interface LyActivity {
  type: string;
  state?: string;
  /** When it happened (UTC instant); `bookedTime` is when it last booked on the account. */
  time: string;
  bookedTime?: string;
  /** Cash that moved: signed, in the currency that moved. Missing until the activity completes. */
  amount?: LyMoney;
  instrumentId?: string;
  details?: Record<string, unknown>;
}

export interface LyInstrument {
  symbol?: string;
  name?: string;
  isin?: string;
  type?: string;
  currency?: string;
}

export interface LyCash {
  currency: string;
  amount: number;
}

export interface LyHolding {
  instrumentId: string;
  symbol?: string;
  name?: string;
  isin?: string;
  type?: string;
  currency?: string;
  quantity: number;
}

export interface LyAccount {
  /** The connector's account id (a UUID). */
  id: string;
  name: string;
  currency: string;
  cash: LyCash[];
  holdings: LyHolding[];
  activities: LyActivity[];
}

export interface RemoteLightyearFile {
  version: typeof VERSION;
  /** ISO instant of the last run that changed something. */
  generatedAt: string;
  accounts: LyAccount[];
  /** By instrument id: what the activities refer to. */
  instruments: Record<string, LyInstrument>;
  /**
   * By account id: the value of the account at the close of each day, [day, value
   * in the account currency] — Lightyear's own, to check the app's value curve
   * against. Grows by a day a day; the first runs fill it backwards in chunks.
   */
  history?: Record<string, [string, number][]>;
}

/** Stored + new daily values: by day, the new one wins; oldest first. */
export function mergeHistory(stored: [string, number][] | undefined, fetched: [string, number][]): [string, number][] {
  const byDay = new Map<string, number>(stored ?? []);
  for (const [day, value] of fetched) byDay.set(day, value);
  return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The identity of an activity: what is fixed from the moment it exists. Its
 * state, amount and booking change as it completes, so they are not in it: a
 * later fetch of the same activity REPLACES the stored one.
 */
function baseKey(a: LyActivity): string {
  const d = a.details ?? {};
  const ccy = (m: unknown) => (m && typeof m === "object" ? String((m as LyMoney).currency ?? "") : "");
  return [a.type, a.time, a.instrumentId ?? "", d.side ?? "", d.requestedQuantity ?? "", ccy(d.fromAmount), ccy(d.toAmount)].join("|");
}

/** Keys of a list; two entries that agree in everything fixed (not seen in practice) get a #n so neither is lost. */
export function activityKeys(list: LyActivity[]): string[] {
  const seen = new Map<string, number>();
  return list.map((a) => {
    const k = baseKey(a);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n ? `${k}#${n}` : k;
  });
}

/** Stored + freshly fetched: by key, the fetched one wins; newest first, ties by key (a stable order). */
export function mergeActivities(stored: LyActivity[], fetched: LyActivity[]): LyActivity[] {
  const byKey = new Map<string, LyActivity>();
  for (const list of [stored, fetched]) activityKeys(list).forEach((k, i) => byKey.set(k, list[i]));
  return [...byKey.entries()]
    .sort(([ka, a], [kb, b]) => (a.time < b.time ? 1 : a.time > b.time ? -1 : ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([, a]) => a);
}

/** The cash and holdings of a getBalances answer: every portfolio's positions of one instrument added up. */
export function normalizeBalances(raw: unknown): { cash: LyCash[]; holdings: LyHolding[] } {
  const bad = () => new Error("A Lightyear egyenleg-válasza ismeretlen alakú.");
  const b = raw as { cash?: unknown; portfolios?: unknown } | null;
  if (!b || !Array.isArray(b.cash) || !Array.isArray(b.portfolios)) throw bad();
  const cash = b.cash.map((c: { currency?: unknown; amount?: unknown }) => {
    if (typeof c?.currency !== "string" || !Number.isFinite(c.amount)) throw bad();
    return { currency: c.currency, amount: c.amount as number };
  });
  const byId = new Map<string, LyHolding>();
  for (const p of b.portfolios as { positions?: unknown }[]) {
    if (!Array.isArray(p?.positions)) throw bad();
    for (const pos of p.positions as Record<string, unknown>[]) {
      const id = pos.instrumentId;
      if (typeof id !== "string" || !Number.isFinite(pos.quantity)) throw bad();
      const have = byId.get(id);
      if (have) have.quantity += pos.quantity as number;
      else
        byId.set(id, {
          instrumentId: id,
          ...(typeof pos.symbol === "string" ? { symbol: pos.symbol } : {}),
          ...(typeof pos.name === "string" ? { name: pos.name } : {}),
          ...(typeof pos.isin === "string" ? { isin: pos.isin } : {}),
          ...(typeof pos.type === "string" ? { type: pos.type } : {}),
          ...(typeof pos.currency === "string" ? { currency: pos.currency } : {}),
          quantity: pos.quantity as number,
        });
    }
  }
  return {
    cash: cash.sort((x, y) => (x.currency < y.currency ? -1 : 1)),
    holdings: [...byId.values()].sort((x, y) => (x.instrumentId < y.instrumentId ? -1 : 1)),
  };
}

export function buildRemoteLightyear(
  generatedAt: string,
  accounts: LyAccount[],
  instruments: Record<string, LyInstrument>,
  history?: Record<string, [string, number][]>,
): RemoteLightyearFile {
  return {
    version: VERSION,
    generatedAt,
    accounts: [...accounts].sort((a, b) => (a.id < b.id ? -1 : 1)),
    instruments: Object.fromEntries(Object.entries(instruments).sort(([a], [b]) => (a < b ? -1 : 1))),
    ...(history && Object.keys(history).length ? { history: Object.fromEntries(Object.entries(history).sort(([a], [b]) => (a < b ? -1 : 1))) } : {}),
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));

/** A stored file; throws on a damaged or newer one. */
export function parseRemoteLightyear(text: string): RemoteLightyearFile {
  const bad = () => new Error("A Lightyear-fájl hibás vagy újabb verziójú.");
  const f = JSON.parse(text) as Partial<RemoteLightyearFile> | null;
  if (!isObj(f) || f.version !== VERSION || !isTime(f.generatedAt) || !Array.isArray(f.accounts) || !isObj(f.instruments)) throw bad();
  for (const a of f.accounts as unknown[]) {
    if (!isObj(a) || typeof a.id !== "string" || typeof a.name !== "string" || typeof a.currency !== "string") throw bad();
    if (!Array.isArray(a.cash) || !a.cash.every((c) => isObj(c) && typeof c.currency === "string" && Number.isFinite(c.amount))) throw bad();
    if (!Array.isArray(a.holdings) || !a.holdings.every((h) => isObj(h) && typeof h.instrumentId === "string" && Number.isFinite(h.quantity))) throw bad();
    if (!Array.isArray(a.activities) || !a.activities.every((x) => isObj(x) && typeof x.type === "string" && isTime(x.time))) throw bad();
  }
  if (f.history !== undefined) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!isObj(f.history) || !Object.values(f.history).every((h) => Array.isArray(h) && h.every((p) => Array.isArray(p) && day.test(p[0]) && Number.isFinite(p[1])))) throw bad();
  }
  return f as RemoteLightyearFile;
}

/** Equal apart from the run's time? Then there is nothing to upload. */
export function sameLightyear(stored: string | null, file: RemoteLightyearFile): boolean {
  if (!stored) return false;
  try {
    return JSON.stringify({ ...parseRemoteLightyear(stored), generatedAt: "" }) === JSON.stringify({ ...file, generatedAt: "" });
  } catch {
    return false;
  }
}
