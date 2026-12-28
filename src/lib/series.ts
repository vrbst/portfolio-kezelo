// ---------------------------------------------------------------------------
// Portfolio value over time: the daily value/invested series behind the
// dashboard chart. Grew out of portfolio.ts, which re-exports everything here.
// ---------------------------------------------------------------------------

import type { Account, Instrument, Transaction } from "./model";
import { isFxKey, type LiveQuote } from "./prices";
import { toLocalDay } from "./bonds";
import { addDaysIso, txDay, utcDay } from "./day";
import {
  buildFxHistory,
  computePortfolio,
  externalFlowHuf,
  histFxRate,
  isInternalTransfer,
  type PortfolioSummary,
  type PriceMap,
} from "./portfolio";

export interface ValuePoint {
  /** ISO day (YYYY-MM-DD). */
  date: string;
  /** Total portfolio value in HUF as of that day. */
  value: number;
  /** Cumulative net external capital (befektetett tőke) in HUF. */
  invested: number;
  /**
   * The same in EUR: the day's value at that day's EUR/HUF (so EUR holdings
   * stay flat), and the invested capital with every flow converted at its own
   * day's rate. Missing when no EUR rate is known.
   */
  valueEur?: number;
  investedEur?: number;
}

/** Daily history series: ascending [YYYY-MM-DD, value] per key. */
export interface ValueHistory {
  prices: Record<string, [string, number][]>;
  fx: Record<string, [string, number][]>;
}

const RECENT_DAILY_DAYS = 31;

/** The instant at the end of LOCAL day `day` (YYYY-MM-DD). */
const dayEndOf = (day: string): Date => new Date(`${day}T23:59:59.999`);

/** Last value in an ascending [date, value][] series on/before `day`. */
export function asOf(
  series: [string, number][] | undefined,
  day: string,
): number | undefined {
  if (!series || series.length === 0) return undefined;
  let v: number | undefined;
  for (const [d, x] of series) {
    if (d <= day) v = x;
    else break;
  }
  return v;
}

/** Per-day price/FX replacements for {@link valueOnDay}. */
export interface DayOverrides {
  /** instrument key -> price (instrument currency). */
  prices?: Record<string, number>;
  /** currency -> HUF per unit. */
  fx?: Record<string, number>;
}

/**
 * Builds the "value at the end of day D" marker shared by the value series and
 * {@link valueOnDay}: history closes/FX of that day (falling back to the last
 * trade price and conversion rate), bonds accrued to the day's end.
 */
function makeDayMarker(
  accounts: Account[],
  sorted: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
  history?: ValueHistory | null,
) {
  const fxHistory = buildFxHistory(sorted);
  const fxCcys = new Set([
    "EUR",
    ...Object.keys(history?.fx ?? {}),
    ...fxHistory.keys(),
  ]);
  // Per-instrument trade-price timeline (instrument currency per unit) — the
  // fallback when no market history is available.
  const priceTimeline = new Map<string, { date: string; price: number }[]>();
  for (const t of sorted) {
    if (
      (t.type === "buy" || t.type === "sell") &&
      t.instrumentKey &&
      t.pricePerUnit
    ) {
      const arr = priceTimeline.get(t.instrumentKey) ?? [];
      arr.push({ date: t.date, price: t.pricePerUnit });
      priceTimeline.set(t.instrumentKey, arr);
    }
  }
  const tradePriceAsOf = (key: string, endMs: number): number | undefined => {
    const arr = priceTimeline.get(key);
    if (!arr) return undefined;
    let p: number | undefined;
    for (const x of arr) {
      if (Date.parse(x.date) <= endMs) p = x.price;
      else break;
    }
    return p;
  };

  return (day: string, overrides?: DayOverrides) => {
    const dayEnd = dayEndOf(day);
    const endMs = dayEnd.getTime();
    const txsUpTo = sorted.filter((t) => Date.parse(t.date) <= endMs);
    const pricesAtD: PriceMap = new Map();
    for (const inst of instruments.values()) {
      const p =
        overrides?.prices?.[inst.key] ??
        asOf(history?.prices[inst.key], day) ??
        tradePriceAsOf(inst.key, endMs);
      if (p != null) pricesAtD.set(inst.key, p);
    }
    const fxAtD: Record<string, number> = { ...fx };
    for (const ccy of fxCcys)
      fxAtD[ccy] =
        asOf(history?.fx[ccy], day) ??
        histFxRate(fxHistory, ccy, dayEnd.toISOString(), fx);
    Object.assign(fxAtD, overrides?.fx ?? {});
    // Value the holdings at the SAME instant used as the transaction cutoff
    // (end of the local `day`). Bond accrued interest resets on the coupon
    // boundary; a coupon tx is stored at the value date's local midnight, so it
    // lands in cash as of `dayEnd`. Valuing accrual at an earlier instant would
    // be BEFORE that boundary, so the bond would still carry a full period of
    // accrued interest while the coupon is already in cash → the coupon
    // double-counts for one sample (a phantom spike on the coupon day).
    // Aligning both to `dayEnd` keeps them consistent.
    const summary = computePortfolio(
      accounts,
      txsUpTo,
      instruments,
      pricesAtD,
      fxAtD,
      dayEnd,
    );
    return { summary, fx: fxAtD };
  };
}

/**
 * The full portfolio summary at the end of each requested day, marked exactly
 * like the value series (history closes/FX, trade-price fallback, bonds
 * accrued to the day's end) — plus the FX used, for converting cash. Shares
 * one marker across all days, so a long list of samples stays cheap to set up.
 */
export function summariesOnDays(
  accounts: Account[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
  history: ValueHistory | null | undefined,
  days: string[],
): { day: string; summary: PortfolioSummary; fx: Record<string, number> }[] {
  const sorted = [...txs].sort((a, b) => a.date.localeCompare(b.date));
  const mark = makeDayMarker(accounts, sorted, instruments, fx, history);
  return days.map((day) => ({ day, ...mark(day) }));
}

/** {@link summariesOnDays} for a single day. */
export function summaryOnDay(
  accounts: Account[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
  history: ValueHistory | null | undefined,
  day: string,
): { summary: PortfolioSummary; fx: Record<string, number> } {
  return summariesOnDays(accounts, txs, instruments, fx, history, [day])[0];
}

/**
 * Portfolio value and invested capital at the end of one day, marked exactly
 * like the value series — optionally with some prices/FX replaced (e.g. the
 * live feed's previous closes, so a daily change compares like with like).
 */
export function valueOnDay(
  accounts: Account[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  fx: Record<string, number>,
  history: ValueHistory | null | undefined,
  day: string,
  overrides?: DayOverrides,
): { value: number; invested: number } {
  const sorted = [...txs].sort((a, b) => a.date.localeCompare(b.date));
  const { summary } = makeDayMarker(
    accounts,
    sorted,
    instruments,
    fx,
    history,
  )(day, overrides);
  return { value: summary.totalValueHuf, invested: summary.netDepositedHuf };
}

/**
 * Portfolio value over time, reconstructed from the transactions.
 *  - With `history` (daily ETF closes + EUR/HUF from the GitHub Action) each
 *    sample day is marked to the real market close and FX of that day → a
 *    genuine daily curve, sampled weekly.
 *  - Without history we fall back to the price embedded in the most recent
 *    trade on/before the day and the conversion-rate FX, sampled at trade days.
 * Bonds use their accrued value on the day. The final point uses live prices so
 * it matches the dashboard total.
 */
export function buildValueSeries(
  accounts: Account[],
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  history?: ValueHistory | null,
  now: Date = new Date(),
  bridge = true,
): ValuePoint[] {
  if (txs.length === 0) return [];
  const sorted = [...txs].sort((a, b) => a.date.localeCompare(b.date));
  const hasHistory =
    !!history && Object.values(history.prices).some((s) => s.length > 0);
  const markDay = makeDayMarker(accounts, sorted, instruments, fx, history);

  // Bridge money in transit between the user's own accounts. A withdrawal from
  // one account is often funded into another a few days later (e.g. treasury →
  // bank → Lightyear), with no shared reference. Match an external outflow to
  // the first later external inflow of about the SAME amount within a short
  // window; for the in-transit interval the amount is added back so the chart
  // doesn't show a phantom dip while the money is between accounts. Unrelated
  // flows (a 90k withdrawal, then a 200k deposit a week later) are NOT paired —
  // that would hide the withdrawal and shrink the deposit's step.
  const TRANSIT_DAYS = 4;
  const AMOUNT_TOLERANCE = 0.02;
  const flowFxHistory = buildFxHistory(sorted);
  const flows = sorted
    .filter(
      (t) =>
        !t.internal && // skip sub-ledger mirror entries (e.g. bond settlements)
        !isInternalTransfer(t) &&
        (t.type === "deposit" || t.type === "withdrawal"),
    )
    .map((t) => {
      const huf = externalFlowHuf(t, fx, flowFxHistory);
      return {
        day: txDay(t.date),
        amt: t.type === "deposit" ? huf : -huf,
      };
    });
  const pending: { day: string; amt: number }[] = [];
  const bridges: { from: string; to: string; amt: number }[] = [];
  for (const ev of flows) {
    // Too old to be a transfer — treat as real spending.
    while (
      pending.length &&
      (Date.parse(ev.day) - Date.parse(pending[0].day)) / 86_400_000 >
        TRANSIT_DAYS
    )
      pending.shift();
    if (ev.amt < 0) {
      pending.push({ day: ev.day, amt: -ev.amt });
      continue;
    }
    const i = pending.findIndex(
      (o) => Math.abs(ev.amt - o.amt) <= AMOUNT_TOLERANCE * o.amt,
    );
    if (i < 0) continue;
    const [o] = pending.splice(i, 1);
    if (o.day < ev.day)
      bridges.push({ from: o.day, to: ev.day, amt: Math.min(o.amt, ev.amt) });
  }
  const inTransitOn = (day: string) =>
    bridges.reduce((s, b) => (b.from <= day && day < b.to ? s + b.amt : s), 0);

  const todayIso = toLocalDay(now.getTime());
  const tradeDays = [...new Set(sorted.map((t) => txDay(t.date)))].sort();
  // With history, sample at a fixed cadence from the first trade so hovering is
  // smooth: daily for up to ~a year, thinning for longer spans (≤ ~370 points).
  // Trade days are always included so events land exactly on the line.
  const dayset = new Set(tradeDays);
  if (hasHistory) {
    // Calendar arithmetic on UTC midnights of the day strings (no DST drift).
    const startMs = Date.parse(tradeDays[0]);
    const endMs = Date.parse(todayIso);
    const spanDays = (endMs - startMs) / 86_400_000;
    const stepDays = spanDays <= 370 ? 1 : Math.ceil(spanDays / 370);
    for (let t = startMs; t <= endMs; t += stepDays * 86_400_000)
      dayset.add(utcDay(t));
    for (
      let t = Math.max(startMs, endMs - RECENT_DAILY_DAYS * 86_400_000);
      t <= endMs;
      t += 86_400_000
    )
      dayset.add(utcDay(t));
  }
  const days = [...dayset].filter((d) => d <= todayIso).sort();

  const points: ValuePoint[] = [];
  // EUR invested capital accumulates the HUF change of each step at that
  // step's rate (a deposit years ago keeps its EUR worth of the time).
  let investedEur = 0;
  let prevInvestedHuf = 0;
  const withEur = (p: ValuePoint, rate: number | undefined): ValuePoint => {
    if (!rate || rate <= 0) return p;
    investedEur += (p.invested - prevInvestedHuf) / rate;
    prevInvestedHuf = p.invested;
    return { ...p, valueEur: p.value / rate, investedEur };
  };
  // Today is the live point below, so it is not marked from history first.
  for (const day of days.filter((d) => d !== todayIso)) {
    const { summary: s, fx: fxD } = markDay(day);
    const transit = bridge ? inTransitOn(day) : 0;
    points.push(
      withEur(
        {
          date: day,
          value: s.totalValueHuf + transit,
          invested: s.netDepositedHuf + transit,
        },
        fxD["EUR"],
      ),
    );
  }

  // Final point: today, at live prices / FX (matches the dashboard total).
  const live = computePortfolio(accounts, sorted, instruments, prices, fx, now);
  const transitToday = bridge ? inTransitOn(todayIso) : 0;
  const livePoint = withEur(
    {
      date: todayIso,
      value: live.totalValueHuf + transitToday,
      invested: live.netDepositedHuf + transitToday,
    },
    fx["EUR"],
  );
  points.push(livePoint);
  return points;
}

/**
 * The last `points` values of a single account's value curve — the data behind
 * the account-card sparklines. Bridge is off (inter-account transit only matters
 * for the whole-portfolio curve). Returns [] with fewer than 2 samples.
 */
export function accountValueSpark(
  account: Account,
  txs: Transaction[],
  instruments: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  history?: ValueHistory | null,
  points = 24,
): number[] {
  const s = buildValueSeries(
    [account],
    txs,
    instruments,
    prices,
    fx,
    history,
    new Date(),
    false,
  );
  return s.length >= 2 ? s.slice(-points).map((p) => p.value) : [];
}

export interface DayChange {
  /**
   * HUF market move between the last two samples — deposits/withdrawals in
   * that window are netted out, so a transfer never reads as a daily gain.
   */
  abs: number;
  /** Fraction vs the earlier sample (undefined if it was 0). */
  pct?: number;
  /**
   * The same move in EUR terms (fraction): today's value at today's EUR/HUF vs
   * yesterday's at yesterday's, flows netted out — the HUF figure plus the
   * forint's own move. Undefined without an EUR rate.
   */
  eurPct?: number;
  /** "ma" when the samples are ≤1 day apart, else the gap ("3 nap"). */
  note: string;
  /** What the move is made of (FX, security prices, bond accrual, rest). */
  breakdown?: DayBreakdownItem[];
}

/** One component of the daily move (HUF), for the hero card's popup. */
export interface DayBreakdownItem {
  kind: "fx" | "price" | "bond" | "trade" | "other";
  label: string;
  /** HUF contribution to the day's move. */
  abs: number;
  /** The driver's own change (e.g. EUR/HUF rate, ETF price), as a fraction. */
  pct?: number;
  /** Per-instrument lines (the security-price component). */
  children?: { label: string; abs: number; pct?: number }[];
}

/** HUF value per instrument (all accounts summed). */
function holdingValues(s: PortfolioSummary): Map<string, number> {
  const out = new Map<string, number>();
  for (const a of s.accounts)
    for (const h of a.holdings)
      out.set(
        h.instrumentKey,
        (out.get(h.instrumentKey) ?? 0) + (h.marketValueHuf ?? 0),
      );
  return out;
}

const TRADE_LABEL: Partial<Record<Transaction["type"], string>> = {
  buy: "Vétel",
  sell: "Eladás",
  interest: "Kamat",
  dividend: "Osztalék",
  redemption: "Lejárat",
};

/** "Eladás: D270217"; several kinds in one day: "Vétel, eladás: …". */
function tradeLabel(txs: Transaction[], name: string): string {
  const kinds = [...new Set(txs.map((t) => TRADE_LABEL[t.type] ?? "Egyéb tétel"))];
  return `${kinds.map((k, i) => (i ? k.toLowerCase() : k)).join(", ")}: ${name}`;
}

/**
 * Splits the daily move into its drivers by re-marking TODAY's holdings step by
 * step, from yesterday's marks to today's:
 *   yesterday's prices/FX, valued at yesterday's end
 *   → valued now            (bond accrual: the day's interest)
 *   → today's prices        (security price moves, per instrument)
 *   → today's FX            (currency moves on securities and cash).
 * Today's own trades and payments come next, one line per security: what the
 * booking itself changed (a T-bill sold below its accreted value, a buy's fee,
 * a coupon). Whatever is still unexplained is the "other" line, so the items always add up to `total`.
 */
export function dayChangeBreakdown(
  accounts: Account[],
  transactions: Transaction[],
  instMap: Map<string, Instrument>,
  prices: PriceMap,
  fx: Record<string, number>,
  history: ValueHistory | null | undefined,
  prevDay: string,
  overrides: DayOverrides,
  total: number,
  now: Date = new Date(),
): DayBreakdownItem[] {
  const prevPrices: PriceMap = new Map(prices);
  for (const inst of instMap.values()) {
    const p =
      overrides.prices?.[inst.key] ?? asOf(history?.prices[inst.key], prevDay);
    if (p != null) prevPrices.set(inst.key, p);
  }
  const prevFx: Record<string, number> = { ...fx };
  for (const [ccy, series] of Object.entries(history?.fx ?? {})) {
    const r = asOf(series, prevDay) ?? fx[ccy];
    if (r != null) prevFx[ccy] = r;
  }
  Object.assign(prevFx, overrides.fx ?? {});
  const prevEnd = dayEndOf(prevDay);
  const mark = (p: PriceMap, f: Record<string, number>, at: Date) =>
    computePortfolio(accounts, transactions, instMap, p, f, at);
  const a = mark(prevPrices, prevFx, prevEnd);
  const b = mark(prevPrices, prevFx, now);
  const c = mark(prices, prevFx, now);
  const d = mark(prices, fx, now);
  const [va, vb, vc, vd] = [a, b, c, d].map(holdingValues);

  const isBond = (key: string) => {
    const t = instMap.get(key)?.type;
    return t === "gov_bond" || t === "tbill";
  };

  let bondAbs = 0;
  let bondBase = 0;
  const priceLines: { label: string; abs: number; pct?: number }[] = [];
  let priceBase = 0;
  const priceKeys = new Set<string>();
  const fxByCcy = new Map<string, number>();
  const addFx = (ccy: string, v: number) =>
    fxByCcy.set(ccy, (fxByCcy.get(ccy) ?? 0) + v);

  for (const [key, vD] of vd) {
    const vA = va.get(key) ?? 0;
    if (isBond(key)) {
      bondAbs += vD - vA;
      bondBase += vA;
      continue;
    }
    const inst = instMap.get(key);
    const abs = (vc.get(key) ?? 0) - vA; // B−A is 0 for non-bonds
    const p0 = prevPrices.get(key);
    const p1 = prices.get(key);
    if (Math.abs(abs) >= 0.5)
      priceLines.push({
        label: inst?.ticker || inst?.name || key,
        abs,
        pct: p0 && p1 != null ? p1 / p0 - 1 : undefined,
      });
    priceBase += vb.get(key) ?? 0;
    priceKeys.add(key);
    const ccy = inst?.currency ?? "HUF";
    if (ccy !== "HUF") addFx(ccy, vD - (vc.get(key) ?? 0));
  }
  // FX move on foreign-currency cash.
  for (const acc of d.accounts)
    for (const [ccy, amt] of Object.entries(acc.cash)) {
      if (ccy === "HUF" || !amt) continue;
      addFx(ccy, amt * ((fx[ccy] ?? 1) - (prevFx[ccy] ?? fx[ccy] ?? 1)));
    }

  const items: DayBreakdownItem[] = [];
  for (const [ccy, abs] of fxByCcy) {
    const r0 = prevFx[ccy];
    const r1 = fx[ccy];
    if (Math.abs(abs) < 0.5 && r0 === r1) continue;
    items.push({
      kind: "fx",
      label: `${ccy}/HUF árfolyam`,
      abs,
      pct: r0 && r1 ? r1 / r0 - 1 : undefined,
    });
  }
  if (priceLines.length) {
    priceLines.sort((x, y) => Math.abs(y.abs) - Math.abs(x.abs));
    const abs = priceLines.reduce((s, l) => s + l.abs, 0);
    items.push({
      kind: "price",
      label: [...priceKeys].every((k) => instMap.get(k)?.type === "etf")
        ? "ETF-árfolyamok"
        : "Tőzsdei árfolyamok",
      abs,
      pct: priceBase > 0 ? abs / priceBase : undefined,
      children: priceLines.length > 1 ? priceLines : undefined,
    });
  }
  if (Math.abs(bondAbs) >= 0.5)
    items.push({
      kind: "bond",
      label: "Állampapír-hozam",
      abs: bondAbs,
      pct: bondBase > 0 ? bondAbs / bondBase : undefined,
    });
  // Today's bookings per security: yesterday's marks with and without them
  // (invested money netted out, so the cash of a sale is not a loss).
  const net = (s: PortfolioSummary) => s.totalValueHuf - s.netDepositedHuf;
  const booked = new Map<string, Transaction[]>();
  for (const t of transactions)
    if (t.instrumentKey && Date.parse(t.date) > prevEnd.getTime() && Date.parse(t.date) <= now.getTime())
      booked.set(t.instrumentKey, [...(booked.get(t.instrumentKey) ?? []), t]);
  for (const [key, txs] of booked) {
    const without = computePortfolio(accounts, transactions.filter((t) => !txs.includes(t)), instMap, prevPrices, prevFx, prevEnd);
    const abs = net(a) - net(without);
    if (Math.abs(abs) < 1) continue;
    const inst = instMap.get(key);
    items.push({ kind: "trade", label: tradeLabel(txs, inst?.ticker || inst?.name || key), abs });
  }
  const explained = items.reduce((s, it) => s + it.abs, 0);
  const rest = total - explained;
  if (Math.abs(rest) >= 1)
    items.push({ kind: "other", label: "Egyéb (tranzakciók, díjak…)", abs: rest });
  return items;
}

/**
 * The "ma" delta: today's live value vs. the end of yesterday, flows netted out.
 *
 * Yesterday is re-marked with the live feed's own previous closes (securities
 * and EUR/HUF) instead of the history file: the live EUR/HUF is Yahoo's
 * intraday rate while the history carries the ECB fixing, and the two can
 * differ by a few tenths of a percent — noise the size of a whole day's move.
 * Without live quotes it falls back to the last two series samples.
 */
/**
 * Yesterday's marks for today's move, from the live quotes: the previous
 * close — but only for a quote that traded TODAY. On a weekend, a holiday or
 * before the open the live price is the last session's close and its
 * previous close is the session before: that is the last session's move, not
 * today's, so such a quote counts as unchanged (its own price). Null when no
 * live quote applies (the series' last two samples are used instead).
 */
export function liveDayOverrides(
  liveQuotes: Record<string, LiveQuote>,
  isHeld: (key: string) => boolean,
  today: string,
): DayOverrides | null {
  const tradedToday = (q: LiveQuote) =>
    q.marketTime == null || toLocalDay(q.marketTime) === today;
  const prices: Record<string, number> = {};
  for (const [key, q] of Object.entries(liveQuotes))
    if (isHeld(key) && q.prevClose != null) prices[key] = tradedToday(q) ? q.prevClose : q.price;
  const fx: Record<string, number> = {};
  for (const [key, q] of Object.entries(liveQuotes))
    if (isFxKey(key) && !isHeld(key) && q.prevClose != null)
      fx[key] = tradedToday(q) ? q.prevClose : q.price;
  if (Object.keys(fx).length === 0 && Object.keys(prices).length === 0) return null;
  return { prices, fx: Object.keys(fx).length > 0 ? fx : undefined };
}

/**
 * Day move in EUR as a fraction of yesterday's EUR value. Today's flows are
 * converted at today's rate (they happen today), so only the market move and
 * the EUR/HUF change remain.
 */
export function eurDayPct(
  last: { value: number; invested: number },
  prev: { value: number; invested: number },
  eurNow: number | undefined,
  eurPrev: number | undefined,
): number | undefined {
  if (!eurNow || !eurPrev || !prev.value) return undefined;
  const prevEur = prev.value / eurPrev;
  const abs =
    last.value / eurNow - prevEur - (last.invested - prev.invested) / eurNow;
  return abs / prevEur;
}

export function computeDayChange(
  series: ValuePoint[],
  accounts: Account[],
  transactions: Transaction[],
  instruments: Instrument[],
  prices: PriceMap,
  fx: Record<string, number>,
  history: ValueHistory | null | undefined,
  liveQuotes: Record<string, LiveQuote>,
): DayChange | null {
  if (series.length < 2) return null;
  const last = series[series.length - 1];

  const instMap = new Map(instruments.map((i) => [i.key, i]));
  const overrides = liveDayOverrides(liveQuotes, (k) => instMap.has(k), last.date);
  if (overrides) {
    const prevDay = addDaysIso(last.date, -1);
    const prev = valueOnDay(
      accounts,
      transactions,
      instMap,
      fx,
      history,
      prevDay,
      overrides,
    );
    // value − invested on both sides: flows (and the in-transit bridge the
    // series adds to both) cancel out.
    const abs = last.value - last.invested - (prev.value - prev.invested);
    return {
      abs,
      pct: prev.value ? abs / prev.value : undefined,
      eurPct: eurDayPct(
        last,
        prev,
        fx["EUR"],
        overrides.fx?.EUR ?? asOf(history?.fx["EUR"], prevDay) ?? fx["EUR"],
      ),
      note: "ma",
      breakdown: dayChangeBreakdown(
        accounts,
        transactions,
        instMap,
        prices,
        fx,
        history,
        prevDay,
        overrides,
        abs,
      ),
    };
  }

  const prev = series[series.length - 2];
  const abs = last.value - prev.value - (last.invested - prev.invested);
  const gap = Math.round(
    (Date.parse(last.date) - Date.parse(prev.date)) / 86_400_000,
  );
  return {
    abs,
    pct: prev.value ? abs / prev.value : undefined,
    eurPct: eurDayPct(
      last,
      prev,
      fx["EUR"],
      asOf(history?.fx["EUR"], prev.date) ?? fx["EUR"],
    ),
    note: gap <= 1 ? "ma" : `${gap} nap`,
    breakdown: dayChangeBreakdown(
      accounts,
      transactions,
      instMap,
      prices,
      fx,
      history,
      prev.date,
      {},
      abs,
    ),
  };
}
