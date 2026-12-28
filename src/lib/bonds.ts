// ---------------------------------------------------------------------------
// Bond math: coupon schedules, accrued interest, projected cashflows and the
// redeemable value of a bond position. Grew out of portfolio.ts, which
// re-exports everything here — both import paths work.
// ---------------------------------------------------------------------------

import type { BondTerms, Instrument, Transaction } from "./model";
import type { PortfolioSummary } from "./portfolio";
import { isWorkday } from "./huCalendar";
import { localDayMs, toLocalDay, txDay } from "./day";
import { quantityAfterSales, storedPlannedSales, type PlannedSale } from "./refillStore";

export const BOND_TYPES = new Set(["gov_bond", "tbill"]);

const clamp01 = (n: number) => Math.min(Math.max(n, 0), 1);

export const DEFAULT_BOND_SALE_COST = 0.01; // FixMÁP early-sale cost (1% of par)

/**
 * Parse a bond date to LOCAL midnight ms. Coupon boundaries are date-only, so
 * everything must compare at day granularity in one timezone — mixing UTC-parsed
 * dates with a local `now` would slip boundaries by the UTC offset (and wrongly
 * accrue a whole period on the coupon day).
 */
const parseDayMs = localDayMs;

/**
 * `ms` + `months` calendar months, the day clamped to the target month's end
 * (Jan 31 + 1 → Feb 28). A bare setMonth overflows instead (Mar 31 + 3 → Jul 1).
 */
function addMonths(ms: number, months: number): number {
  const d = new Date(ms);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d.getTime();
}

/**
 * The k-th coupon date of a schedule (k = 0 is `first`). Always stepped from
 * `first`, never from the previous coupon: chaining would carry one clamped
 * month-end forward for good (Mar 31 → Jun 30 → Sep 30 → Dec 30, not Dec 31).
 */
export function couponAt(first: number, interval: number, k: number): number {
  return addMonths(first, k * interval);
}

// Local-midnight ms -> "YYYY-MM-DD"; lives in day.ts, re-exported for old imports.
export { toLocalDay };

/**
 * Elszámolási vágás órája (helyi idő): eddig az aznapi, utána a következő nap.
 * Hét–Csüt 16:00, de pénteken 15:00 (akkor hamarabb frissül az árfolyam).
 */
const BOND_CUTOFF_HOUR = 16;
const BOND_CUTOFF_HOUR_FRIDAY = 15;

/**
 * Az állampapír (el)számolási napja, local-midnight granularitással.
 *  - Hétköznap a vágás ELŐTT: az aznapi nappal számolunk.
 *  - Hétköznap a vágás UTÁN: a következő elszámolási nap (Hét–Csüt → másnap,
 *    Péntek → következő hétfő).
 *  - A vágás órája Hét–Csüt 16:00, pénteken 15:00.
 *  - Hétvégén (Szo/Vas) és munkaszüneti napon bármikor: a következő elszámolási nap
 *    (hétfő vagy ünnep utáni munkanap; a MobilKincstár is így).
 */
export function bondValuationMs(ms: number): number {
  const hour = new Date(ms).getHours();
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0); // local midnight
  const cutoff = d.getDay() === 5 ? BOND_CUTOFF_HOUR_FRIDAY : BOND_CUTOFF_HOUR;

  // Non-settlement day (weekend, public holiday, swapped rest day) or past the
  // cutoff: roll forward to the next settlement day. Hétköznap a vágás előtt
  // marad az aznapi.
  if (!isSettlementDay(d) || hour >= cutoff) {
    do d.setDate(d.getDate() + 1);
    while (!isSettlementDay(d));
  }
  return d.getTime();
}

/** Mon–Fri working day (holidays and swapped rest days excluded; a swapped working Saturday is not a settlement day). */
function isSettlementDay(d: Date): boolean {
  const dow = d.getDay();
  return dow >= 1 && dow <= 5 && isWorkday(d);
}

/**
 * Accrued-interest fraction of par for a fixed-rate bond from its (user-supplied)
 * coupon schedule. Walks the coupon dates forward from `firstCouponDate` by the
 * interval to the latest boundary on/before `now`, then accrues linearly.
 * Returns undefined when there is not enough data (→ value at par).
 *
 * Inside a REGULAR period the accrual is a share of that period's coupon —
 * `rate × interval/12 × elapsed/periodDays` — not `rate × days/365`. The coupon
 * is a fixed amount per period (see couponAmountHuf), so the accrual has to reach
 * exactly that amount on the coupon date: a 92-day quarter of a 7% bond pays
 * 1.75%, while days/365 would climb to 1.7644% and then drop back. Checked
 * against MobilKincstár: FixMÁP 2031/Q1 on 2026-08-31 (39 of 92 days into the
 * 07-23 → 10-23 quarter) shows 0.7418% = 1.75% × 39/92 exactly.
 *
 * Before the first coupon it accrues from the issue date on `rate × days/365`:
 * that stub period's coupon is a prorated amount MÁK rounds separately, and the
 * observed daily accrual there does follow the /365 basis.
 */
export function rateOn(bond: BondTerms | undefined, ms: number): number | undefined {
  let rate = bond?.couponRate;
  const periods = bond?.rates;
  if (periods?.length) {
    const sorted = [...periods].sort((a, b) => a.from.localeCompare(b.from));
    let hit: number | undefined;
    for (const p of sorted) if (parseDayMs(p.from) <= ms) hit = p.rate;
    rate = hit ?? rate ?? sorted[0].rate;
  }
  return rate != null && rate > 0 ? rate : undefined;
}

export const currentRate = (bond: BondTerms | undefined, now: Date = new Date()) =>
  rateOn(bond, now.getTime());

export function hasCouponTerms(bond: BondTerms | undefined): bond is BondTerms {
  return !!bond && !bond.capitalizing && rateOn(bond, Infinity) != null;
}

function capitalizedAccrued(bond: BondTerms, nowMs: number): number | undefined {
  const issue = parseDayMs(bond.issueDate);
  if (!Number.isFinite(issue)) return undefined;
  const matMs = parseDayMs(bond.maturity);
  if (Number.isFinite(matMs) && nowMs > matMs) nowMs = matMs;
  if (nowMs <= issue) return 0;
  let factor = 1;
  for (let k = 0; k < 100; k++) {
    const start = couponAt(issue, 12, k);
    const end = couponAt(issue, 12, k + 1);
    const r = rateOn(bond, start);
    if (r == null) return undefined;
    if (end <= nowMs) {
      factor *= 1 + r;
      continue;
    }
    factor *= 1 + r * ((nowMs - start) / (end - start));
    break;
  }
  return factor - 1;
}

export function redemptionHuf(bond: BondTerms | undefined, face: number): number {
  if (!bond?.capitalizing) return face;
  const accrued = capitalizedAccrued(bond, parseDayMs(bond.maturity));
  return face * (1 + (accrued ?? 0));
}

export function fixedBondAccrued(
  bond: BondTerms | undefined,
  nowMs: number,
): number | undefined {
  if (bond?.capitalizing) return capitalizedAccrued(bond, nowMs);
  if (!hasCouponTerms(bond)) return undefined;
  const interval =
    bond?.couponIntervalMonths && bond.couponIntervalMonths > 0
      ? bond.couponIntervalMonths
      : 12;
  const first = parseDayMs(bond?.firstCouponDate);
  const issue = parseDayMs(bond?.issueDate);

  // Accrual stops at maturity: a matured-but-not-yet-redeemed bond must not
  // keep growing phantom interest until the redemption is imported.
  const matMs = parseDayMs(bond?.maturity);
  if (Number.isFinite(matMs) && nowMs > matMs) nowMs = matMs;
  // On/after the maturity day the maturity coupon still counts as accrued
  // (the period ends AT maturity), until the redemption import settles it:
  // otherwise the value drops by a coupon between the afternoon cutoff and
  // the import. The presumed coupon skips the maturity coupon on purpose.
  const atMaturity = Number.isFinite(matMs) && nowMs >= matMs;

  let anchorMs: number;
  // End of the regular period that starts at anchorMs.
  let periodEndMs = NaN;
  // A regular period runs coupon → coupon; the stub before the first coupon runs
  // from issuance and is prorated on days/365 instead.
  let regularPeriod = true;
  if (Number.isFinite(first) && nowMs >= first) {
    let k = 0;
    while (k < 600) {
      const next = couponAt(first, interval, k + 1);
      if (!Number.isFinite(next) || next > nowMs) break;
      if (atMaturity && next >= matMs) break;
      k++;
    }
    anchorMs = couponAt(first, interval, k);
    periodEndMs = couponAt(first, interval, k + 1);
  } else if (Number.isFinite(issue)) {
    anchorMs = issue; // first coupon not due yet — accrue from issuance
    regularPeriod = false;
  } else if (Number.isFinite(first)) {
    anchorMs = first;
    regularPeriod = false;
  } else {
    return undefined;
  }

  const rate = rateOn(bond, anchorMs);
  if (rate == null) return undefined;
  const days = (nowMs - anchorMs) / 86_400_000;
  if (days <= 0) return 0;
  if (regularPeriod) {
    const periodDays = (periodEndMs - anchorMs) / 86_400_000;
    if (periodDays > 0) {
      const periodCoupon = (rate * interval) / 12;
      return periodCoupon * Math.min(days / periodDays, 1);
    }
  }
  return (rate * days) / 365;
}

/**
 * Expected coupon payment (HUF) for the coupon falling on `couponDateIso`. Uses
 * the ACTUAL period length (period start → coupon date) / 365, so the first
 * coupon after issuance — a possibly short/long stub period — is correct, not a
 * full regular period.
 */
export function couponAmountHuf(
  bond: BondTerms | undefined,
  faceValue: number,
  couponDateIso: string | undefined,
): number | undefined {
  const d = parseDayMs(couponDateIso);
  if (!hasCouponTerms(bond) || !Number.isFinite(d)) return undefined;
  const interval =
    bond.couponIntervalMonths && bond.couponIntervalMonths > 0
      ? bond.couponIntervalMonths
      : 12;
  // A regular coupon is a FIXED amount per period (interval/12 of the annual
  // coupon), e.g. an exact quarter — the holder gets the whole period at the
  // coupon date, the accrued paid at purchase squares it up. The SERIES' first
  // coupon is a stub from issuance, prorated by actual days/365.
  const isFirst =
    !!bond?.firstCouponDate &&
    couponDateIso?.slice(0, 10) === bond.firstCouponDate.slice(0, 10);
  if (isFirst) {
    // Exact value if the user supplied it (the stub day-count isn't recoverable
    // to the forint); else estimate from actual days since issuance.
    if (bond?.firstCouponHuf != null && bond.firstCouponHuf > 0)
      return bond.firstCouponHuf;
    const issue = parseDayMs(bond?.issueDate);
    if (Number.isFinite(issue)) {
      // Whole calendar days — round so a DST hour between the two dates doesn't
      // shave a fraction off the count.
      const days = Math.round((d - issue) / 86_400_000);
      if (days <= 0) return undefined;
      return faceValue * (rateOn(bond, issue) ?? 0) * (days / 365);
    }
  }
  return faceValue * (rateOn(bond, addMonths(d, -interval)) ?? 0) * (interval / 12);
}

export interface PresumedCoupon {
  instrumentKey: string;
  /** Nominal coupon day (ISO day). */
  date: string;
  amountHuf: number;
}

/** A presumed coupon older than this is dropped: a never-imported one is stale. */
export const PRESUMED_COUPON_DAYS = 45;

/**
 * The coupon that has just rolled out of the accrued interest but whose
 * `interest` booking has not been imported yet. The valuation day passes the
 * coupon day (see bondValuationMs) before the statement arrives, so without
 * this the position would lose a whole coupon until the import. Returned as
 * cash-to-be: the caller counts it as HUF cash, and it vanishes by itself as
 * soon as a matching `interest` tx (within COUPON_CREDITED_DAYS) is imported.
 *
 * `qtyChanges` are the position's face-value changes over time (buys +, sales
 * and redemptions −). The coupon is paid on the face held BEFORE the coupon
 * day, so later top-ups / sales don't change it, and a position opened on or
 * after the coupon day earned nothing. The maturity-day coupon is left to the
 * redemption reminder (accrual does not restart there). HUF bonds only: the
 * amount is a forint figure.
 */
export function presumedCoupon(
  inst: Instrument | undefined,
  valuationMs: number,
  interestDaysMs: number[],
  qtyChanges: { ms: number; qty: number }[],
): PresumedCoupon | undefined {
  const bond = inst?.bond;
  if (!inst || inst.currency !== "HUF" || !hasCouponTerms(bond)) return undefined;
  const first = parseDayMs(bond.firstCouponDate);
  if (!Number.isFinite(first) || valuationMs < first) return undefined;
  const interval =
    bond.couponIntervalMonths && bond.couponIntervalMonths > 0
      ? bond.couponIntervalMonths
      : 12;
  let latest = first;
  for (let k = 1; k < 600; k++) {
    const cur = couponAt(first, interval, k);
    if (!Number.isFinite(cur) || cur > valuationMs) break;
    latest = cur;
  }
  const matMs = parseDayMs(bond.maturity ?? inst.maturity);
  if (Number.isFinite(matMs) && latest >= matMs) return undefined;
  const faceQty = qtyChanges.reduce((s, c) => (c.ms < latest ? s + c.qty : s), 0);
  if (faceQty <= 1e-9) return undefined;
  if (latest < valuationMs - PRESUMED_COUPON_DAYS * 86_400_000) return undefined;
  const credited = interestDaysMs.some(
    (ms) => Math.abs(ms - latest) <= COUPON_CREDITED_DAYS * 86_400_000,
  );
  if (credited) return undefined;
  const date = toLocalDay(latest);
  const amountHuf = couponAmountHuf(bond, faceQty, date);
  if (!amountHuf || amountHuf <= 0) return undefined;
  return { instrumentKey: inst.key, date, amountHuf };
}

/** Next coupon date strictly after `now` from the series terms, or undefined. */
export function nextCouponDate(
  bond: BondTerms | undefined,
  now: Date = new Date(),
): string | undefined {
  const first = parseDayMs(bond?.firstCouponDate);
  if (!Number.isFinite(first) || bond?.capitalizing) return undefined;
  const interval =
    bond?.couponIntervalMonths && bond.couponIntervalMonths > 0
      ? bond.couponIntervalMonths
      : 12;
  const nowDay = new Date(now);
  nowDay.setHours(0, 0, 0, 0);
  let k = 0;
  let cur = first;
  while (cur <= nowDay.getTime()) cur = couponAt(first, interval, ++k);
  const mat = parseDayMs(bond?.maturity);
  if (Number.isFinite(mat) && cur > mat) return undefined; // redeemed by then
  return toLocalDay(cur);
}

export interface Cashflow {
  /** ISO day (YYYY-MM-DD). */
  date: string;
  kind: "coupon" | "maturity";
  title: string;
  /** Expected HUF inflow on that day. */
  amountHuf: number;
  accountId?: string;
  /** The bond paying it. */
  instrumentKey?: string;
}

/** A credited coupon may be booked a day or two off the schedule date. */
export const COUPON_CREDITED_DAYS = 7;

/**
 * Local calendar day of a stored transaction timestamp. The importers store an
 * ISO instant built from local midnight, so east of UTC its UTC day is the day
 * before — slicing the string (what parseDayMs does for bare bond dates) would
 * be off by one. Bond schedule dates are bare YYYY-MM-DD and go the other path.
 */
const txDayMs = localDayMs;

/** instrument key → local days on which an `interest` payment was booked. */
function creditedCouponDays(
  transactions: Transaction[],
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const t of transactions) {
    if (t.type !== "interest" || !t.instrumentKey) continue;
    const ms = txDayMs(t.date);
    if (!Number.isFinite(ms)) continue;
    out.set(t.instrumentKey, [...(out.get(t.instrumentKey) ?? []), ms]);
  }
  return out;
}

/**
 * Projected future bond cash inflows from today: every remaining coupon up to
 * maturity, plus the redemption (face value) at maturity. Assumes the current
 * face holding is kept to maturity. Used by the calendar view.
 *
 * `transactions` (optional) drops coupons that have ALREADY been credited. The
 * Államkincstár books a coupon on its nominal date but pays out a day earlier,
 * so on the eve of a coupon the money is already in the account (and often
 * reinvested) while the schedule still calls it "future" — counting both would
 * double it in the savings-goal projection and the cashflow forecast.
 */
export function futureBondCashflows(
  summary: PortfolioSummary,
  now: Date = new Date(),
  transactions: Transaction[] = [],
  /**
   * Sales not in the ledger yet (a refill goal's withdrawal, see
   * refillStore): coupons and the redemption after the sale day are paid on
   * the smaller face. Default: the stored refill goals'.
   */
  sales: PlannedSale[] = storedPlannedSales(transactions),
): Cashflow[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const nowMs = today.getTime();
  const credited = creditedCouponDays(transactions);
  // Presumed (not yet imported) coupons are already counted as cash.
  const presumed = new Set(
    (summary.presumedCoupons ?? []).map((p) => `${p.instrumentKey}|${p.date}`),
  );
  const out: Cashflow[] = [];

  for (const acc of summary.accounts) {
    const accountId = acc.account.id;
    for (const h of acc.holdings) {
      const inst = h.instrument;
      if (!inst || !BOND_TYPES.has(inst.type)) continue;
      const face = h.quantity;
      const bond = inst.bond;
      const matMs = parseDayMs(bond?.maturity ?? inst.maturity);

      // Remaining coupons (fixed-rate bonds with series terms).
      const first = parseDayMs(bond?.firstCouponDate);
      if (Number.isFinite(first) && hasCouponTerms(bond)) {
        const interval =
          bond.couponIntervalMonths && bond.couponIntervalMonths > 0
            ? bond.couponIntervalMonths
            : 12;
        for (let k = 0; k < 600; k++) {
          const cur = couponAt(first, interval, k);
          if (!Number.isFinite(cur)) break;
          if (Number.isFinite(matMs) && cur > matMs) break;
          if (cur > nowMs) {
            const paidDays = credited.get(inst.key);
            const alreadyPaid = paidDays?.some(
              (ms) => Math.abs(ms - cur) <= COUPON_CREDITED_DAYS * 86_400_000,
            );
            const iso = toLocalDay(cur);
            const amt = couponAmountHuf(
              bond,
              quantityAfterSales(inst.key, accountId, face, iso, sales),
              iso,
            );
            if (
              !alreadyPaid &&
              !presumed.has(`${inst.key}|${iso}`) &&
              amt &&
              amt > 0
            )
              out.push({
                date: iso,
                kind: "coupon",
                title: `${inst.name} — kamat`,
                amountHuf: amt,
                accountId,
                instrumentKey: inst.key,
              });
          }
        }
      }

      // Redemption at maturity (face value back).
      const matFace = Number.isFinite(matMs)
        ? quantityAfterSales(inst.key, accountId, face, toLocalDay(matMs), sales)
        : face;
      if (Number.isFinite(matMs) && matMs > nowMs && matFace > 0) {
        out.push({
          date: toLocalDay(matMs),
          kind: "maturity",
          title: `${inst.name} — lejárat`,
          amountHuf: redemptionHuf(bond, matFace),
          accountId,
          instrumentKey: inst.key,
        });
      }
    }
  }

  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export interface CashflowMonth {
  /** YYYY-MM. */
  key: string;
  couponHuf: number;
  maturityHuf: number;
  totalHuf: number;
  items: Cashflow[];
}

export interface CashflowForecast {
  months: CashflowMonth[];
  couponHuf: number;
  maturityHuf: number;
  totalHuf: number;
}

/**
 * Rolling forward forecast of bond inflows: every coupon + maturity redemption
 * from today through `months` ahead, bucketed by calendar month. Answers "mennyi
 * pénz jön be és mikor?" with a per-month breakdown and totals.
 */
export function bondCashflowForecast(
  summary: PortfolioSummary,
  now: Date = new Date(),
  months = 12,
  /** Drops coupons already credited (see futureBondCashflows). */
  transactions: Transaction[] = [],
): CashflowForecast {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const horizonMs = new Date(
    start.getFullYear(),
    start.getMonth() + months,
    start.getDate(),
  ).getTime();

  const byKey = new Map<string, CashflowMonth>();
  for (const cf of futureBondCashflows(summary, now, transactions)) {
    const ms = parseDayMs(cf.date);
    if (!Number.isFinite(ms) || ms > horizonMs) continue;
    const key = txDay(cf.date).slice(0, 7);
    let b = byKey.get(key);
    if (!b) {
      b = { key, couponHuf: 0, maturityHuf: 0, totalHuf: 0, items: [] };
      byKey.set(key, b);
    }
    if (cf.kind === "coupon") b.couponHuf += cf.amountHuf;
    else b.maturityHuf += cf.amountHuf;
    b.totalHuf += cf.amountHuf;
    b.items.push(cf);
  }

  const monthsOut = [...byKey.values()].sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  const couponHuf = monthsOut.reduce((s, b) => s + b.couponHuf, 0);
  const maturityHuf = monthsOut.reduce((s, b) => s + b.maturityHuf, 0);
  return {
    months: monthsOut,
    couponHuf,
    maturityHuf,
    totalHuf: couponHuf + maturityHuf,
  };
}

export interface BondImportReminder {
  kind: "coupon" | "maturity";
  instrumentKey: string;
  name: string;
  accountId?: string;
  /** Nominal event date (ISO day). Actual credit is ~earlyDays earlier. */
  date: string;
  amountHuf?: number;
}

/**
 * Bond events that have (almost certainly) already paid out — the credit lands
 * ~1 day before the nominal date — but for which no matching transaction has
 * been imported yet. Nudges the user to re-import. Covers:
 *  - coupons (no `interest` tx near the latest due coupon), and
 *  - maturity (still holding the bond past maturity, no `redemption` tx).
 * Only recent events count (lookback window) so it never nags about history.
 */
export function bondImportReminders(
  summary: PortfolioSummary,
  transactions: Transaction[],
  now: Date = new Date(),
  opts: {
    earlyDays?: number;
    lookbackDays?: number;
    maturityLookbackDays?: number;
  } = {},
): BondImportReminder[] {
  const earlyDays = opts.earlyDays ?? 1;
  const lookbackDays = opts.lookbackDays ?? 45;
  const maturityLookbackDays = opts.maturityLookbackDays ?? 90;
  const dayMs = 86_400_000;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const todayMs = today.getTime();
  const lookbackMs = todayMs - lookbackDays * dayMs;
  const matLookbackMs = todayMs - maturityLookbackDays * dayMs;

  // Index imported dates per instrument for a fast "already got it?" test.
  const interestByInst = new Map<string, number[]>();
  const redemptionByInst = new Map<string, number[]>();
  for (const t of transactions) {
    if (!t.instrumentKey) continue;
    const target =
      t.type === "interest"
        ? interestByInst
        : t.type === "redemption"
          ? redemptionByInst
          : null;
    if (!target) continue;
    const ms = parseDayMs(t.date);
    if (!Number.isFinite(ms)) continue;
    const arr = target.get(t.instrumentKey) ?? [];
    arr.push(ms);
    target.set(t.instrumentKey, arr);
  }

  const out: BondImportReminder[] = [];
  for (const acc of summary.accounts) {
    for (const h of acc.holdings) {
      const inst = h.instrument;
      if (!inst || !BOND_TYPES.has(inst.type)) continue;
      const bond = inst.bond;
      const matMs = parseDayMs(bond?.maturity ?? inst.maturity);

      // --- Coupon (fixed-rate series with terms) ---
      const first = parseDayMs(bond?.firstCouponDate);
      if (Number.isFinite(first) && hasCouponTerms(bond)) {
        const interval =
          bond.couponIntervalMonths && bond.couponIntervalMonths > 0
            ? bond.couponIntervalMonths
            : 12;
        let latest = NaN;
        for (let k = 0; k < 600; k++) {
          const cur = couponAt(first, interval, k);
          if (!Number.isFinite(cur)) break;
          if (Number.isFinite(matMs) && cur > matMs) break;
          if (cur - earlyDays * dayMs <= todayMs) latest = cur;
          else break;
        }
        if (Number.isFinite(latest) && latest >= lookbackMs) {
          const interests = interestByInst.get(inst.key) ?? [];
          if (!interests.some((ms) => Math.abs(ms - latest) <= 7 * dayMs)) {
            out.push({
              kind: "coupon",
              instrumentKey: inst.key,
              name: inst.name,
              accountId: acc.account.id,
              date: toLocalDay(latest),
              amountHuf: couponAmountHuf(bond, h.quantity, toLocalDay(latest)),
            });
          }
        }
      }

      // --- Maturity (still holding it past maturity, no redemption imported) ---
      if (
        Number.isFinite(matMs) &&
        matMs - earlyDays * dayMs <= todayMs &&
        matMs >= matLookbackMs &&
        h.quantity > 0
      ) {
        const reds = redemptionByInst.get(inst.key) ?? [];
        if (!reds.some((ms) => Math.abs(ms - matMs) <= 14 * dayMs)) {
          out.push({
            kind: "maturity",
            instrumentKey: inst.key,
            name: inst.name,
            accountId: acc.account.id,
            date: toLocalDay(matMs),
            amountHuf: redemptionHuf(bond, h.quantity),
          });
        }
      }
    }
  }
  return out;
}

export interface BondValue {
  /**
   * The position's HUF value as the portfolio counts it: face + what it has
   * earned so far, WITHOUT the early-redemption cost. This is the hold-to-
   * maturity view — the fee is only paid if you actually sell early, so
   * subtracting it from the portfolio total would understate what you own.
   */
  value: number;
  /**
   * What you would actually receive by redeeming TODAY: `value` minus the
   * early-sale cost of a fixed-rate bond before maturity. Equal to `value` for
   * discount T-bills and at/after maturity. Shown alongside the value in the
   * account / holdings views.
   */
  redeemableValue: number;
  /** Fixed-rate series terms are missing → valued at par. */
  needsData: boolean;
}

/**
 * Current HUF value of a bond position (face = quantity), more accurate than par:
 *  - Discount T-bill (zero coupon): accretes linearly from the average purchase
 *    price toward par (100%) by maturity. At/after maturity it is par.
 *  - Fixed-rate bond (FixMÁP…): par + accrued coupon from the user-supplied
 *    series terms. Falls back to par (`needsData`) when terms are missing.
 *
 * Two numbers come back: `value` (nominal + accrued, what the portfolio totals
 * use) and `redeemableValue` (minus the early-sale cost, what you'd get today).
 */
export function bondMarketValue(
  inst: Instrument | undefined,
  faceQty: number,
  cost: number,
  avgBuyMs: number,
  nowMs: number,
): BondValue {
  const matMs = parseDayMs(inst?.bond?.maturity ?? inst?.maturity);
  const both = (value: number, needsData: boolean): BondValue => ({
    value,
    redeemableValue: value,
    needsData,
  });

  if (inst?.type === "tbill") {
    // No early-sale cost on a discount T-bill: the accreted value IS what you
    // get back, so value and redeemable value coincide.
    if (!Number.isFinite(matMs) || nowMs >= matMs) return both(faceQty, false); // par at/after maturity
    const avgPrice = faceQty > 0 ? cost / faceQty : 1;
    const span = matMs - avgBuyMs;
    const frac = span > 0 ? clamp01((nowMs - avgBuyMs) / span) : 1;
    return both(faceQty * (avgPrice + (1 - avgPrice) * frac), false);
  }

  const accrued = fixedBondAccrued(inst?.bond, nowMs);
  if (accrued == null) return both(faceQty, true); // par fallback
  const value = faceQty * (1 + accrued);
  // Early-sale cost applies only if you redeem before maturity — it never
  // reduces `value`, just the amount realisable today.
  const beforeMaturity = !Number.isFinite(matMs) || nowMs < matMs;
  const saleCost = beforeMaturity
    ? (inst?.bond?.saleCostPct ?? DEFAULT_BOND_SALE_COST)
    : 0;
  return {
    value,
    redeemableValue: value - faceQty * saleCost,
    needsData: false,
  };
}

/** Selling enough of a fixed-rate bond on a day to get a set amount of cash. */
export interface BondSaleForCash {
  /** Face to sell (HUF, whole units, rounded up). */
  faceHuf: number;
  /** Accrued interest paid on top of the price (part of the proceeds). */
  accruedHuf: number;
  /** Early-redemption cost (FixMÁP: 1% of the face). */
  saleCostHuf: number;
  /** What lands on the cash account: face + accrued − cost (≥ the cash asked for). */
  proceedsHuf: number;
  /** How much the portfolio's value drops: face + accrued (the cost included). */
  valueDropHuf: number;
  /** Accrued interest as a fraction of the face on the settlement day. */
  accruedPct: number;
  /** The settlement day (YYYY-MM-DD) the figures are for. */
  settlementDay: string;
}

/**
 * The face of `inst` to sell on `day` (YYYY-MM-DD; settled on that working day,
 * a weekend rolls to Monday) for `cashHuf` in hand: the Kincstár pays the face
 * plus the accrued interest, less the early-redemption cost — so right after a
 * coupon more face is needed than right before the next one. Undefined for a
 * bond without coupon terms (or not a bond).
 */
export function bondSaleForCash(
  inst: Instrument | undefined,
  cashHuf: number,
  day: string,
): BondSaleForCash | undefined {
  if (!inst || !BOND_TYPES.has(inst.type) || !(cashHuf > 0)) return undefined;
  const settle = bondValuationMs(Date.parse(`${day.slice(0, 10)}T12:00:00`));
  if (!Number.isFinite(settle)) return undefined;
  const per = bondMarketValue(inst, 1, 1, settle, settle);
  if (per.needsData) return undefined;
  const perFace = per.redeemableValue;
  if (!(perFace > 0)) return undefined;
  const faceHuf = Math.ceil(cashHuf / perFace - 1e-9);
  const accruedPct = per.value - 1;
  const saleCostHuf = faceHuf * (per.value - per.redeemableValue);
  const accruedHuf = faceHuf * accruedPct;
  return {
    faceHuf,
    accruedHuf,
    saleCostHuf,
    proceedsHuf: faceHuf + accruedHuf - saleCostHuf,
    valueDropHuf: faceHuf + accruedHuf,
    accruedPct,
    settlementDay: toLocalDay(settle),
  };
}
