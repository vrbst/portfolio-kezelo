// The tools of the read-only MCP server (scripts/mcp/server.ts): pure functions
// of the bot's Context, so they are tested on the invented portfolio.
//
// The data that may leave (owner's decision, 2026-12-08, see CLAUDE.md "MCP"):
// the goals and the Államkincstár (treasury) positions, read only. Never: account
// numbers / names / ids, transaction ids, raw rows, references, reserve notes,
// coupon ids, the brokers' (Lightyear) items, the PocketPilot cash flow, tokens.
// Every output is built field by field (no spreading of app objects), so a new
// field in the app can not leak by accident.

import type { Context } from "../notify/data";
import { formatMoney } from "../../src/lib/format";
import { PERIOD_LABEL } from "../../src/lib/goals";
import { maturityDay, savingsMonthStates } from "../../src/lib/savings";
import { BOND_TYPES, currentRate, futureBondCashflows, nextCouponDate } from "../../src/lib/bonds";
import { toLocalDay, txDay } from "../../src/lib/day";

export class ToolError extends Error {}

export const MAX_TEXT = 80;
const MAX_MONTHS = 24;
const DEFAULT_MONTHS = 12;
const MAX_SCHEDULE_ITEMS = 200;

/** Free text from the data reaches the model as a tool result: no control characters, one line, ≤ 80. */
export function sanitizeText(value: unknown): string {
  const s = String(value ?? "")
    .replace(/[\t\n\r\v\f\u2028\u2029]/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(s).slice(0, MAX_TEXT).join("");
}

const huf = (n: number | undefined | null) => (Number.isFinite(n) ? Math.round(n as number) : 0);
const money = (n: number | undefined | null) => formatMoney(huf(n));
const pct = (fraction: number | undefined) => Math.round((Number.isFinite(fraction) ? (fraction as number) : 0) * 1000) / 10;
const dayOrNull = (s: string | undefined) => (s ? txDay(s) : null);

type Schema = { type: "object"; properties: Record<string, unknown>; additionalProperties: false };
export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint: true };
}

const NO_ARGS: Schema = { type: "object", properties: {}, additionalProperties: false };

export const TOOLS: ToolDef[] = [
  {
    name: "goals",
    description:
      "The active savings goals: name, target amount and date, the assigned instruments and cash, progress today, the projected value on the target date and the shortfall. thisMonth: the current pay-day month's quota (fixed for the month), what is already saved in it, what is still left and whether it is done. nextMonthsMonthlyHuf: the monthly saving needed in the months after this one, this month's saving already counted. When asked how much to save per month, answer with nextMonthsMonthlyHuf once thisMonth.done, and do not present thisMonth.quotaHuf as still due. Amounts are whole HUF, each with a formatted text. Percentages are 0-100.",
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: "dca_goals",
    description:
      "The recurring investment goals (a fixed HUF amount per month / quarter / half year / year into an instrument or an instrument type): this period's target, invested amount, remainder and whether it is met.",
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: "treasury_holdings",
    description:
      "The Hungarian State Treasury (Államkincstár) positions: series name, type (gov_bond or tbill), face value, first and last buy day, maturity, coupon rate and interval, next coupon day, invested amount, current value, value if redeemed today and unrealized profit (whole HUF).",
    inputSchema: NO_ARGS,
    annotations: { readOnlyHint: true },
  },
  {
    name: "treasury_summary",
    description:
      "The treasury positions summed by type (count, face value, value, invested) and the schedule of the coming coupon payments and maturities by month.",
    inputSchema: {
      type: "object",
      properties: {
        months: {
          type: "integer",
          minimum: 1,
          maximum: MAX_MONTHS,
          description: `How many months ahead the schedule covers, from the current month (default ${DEFAULT_MONTHS}).`,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
];

/** The arguments must be an object with only the declared keys. */
function checkArgs(args: unknown, allowed: string[]): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) throw new ToolError("The arguments must be an object.");
  for (const k of Object.keys(args)) if (!allowed.includes(k)) throw new ToolError(`Unknown argument "${sanitizeText(k)}".`);
  return args as Record<string, unknown>;
}

function goals(ctx: Context) {
  const months = new Map(
    savingsMonthStates(
      ctx.savings.map((p) => p.goal),
      ctx.summary.accounts.map((a) => a.account),
      ctx.transactions,
      ctx.instMap,
      ctx.prices,
      ctx.fx,
      ctx.at,
    ).map((s) => [s.goalId, s]),
  );
  return {
    asOf: toLocalDay(ctx.at.getTime()),
    currency: "HUF",
    goals: ctx.savings.map((p) => {
      const s = months.get(p.goal.id);
      const remaining = s?.planHuf ?? 0;
      const coupon = Math.max(0, (s?.missingHuf ?? 0) - remaining);
      const next = p.reached ? 0 : p.plannedMonthlyHuf;
      return {
      name: sanitizeText(p.goal.name),
      targetHuf: huf(p.targetHuf),
      targetHufText: money(p.targetHuf),
      targetDate: p.goal.targetDate.slice(0, 10),
      daysLeft: p.daysLeft,
      assignedValueHuf: huf(p.assignedValueHuf),
      assignedValueHufText: money(p.assignedValueHuf),
      projectedHuf: huf(p.projectedHuf),
      projectedHufText: money(p.projectedHuf),
      progressPct: pct(p.progressPct),
      projectedPct: pct(p.projectedPct),
      gapHuf: huf(p.gapHuf),
      gapHufText: money(p.gapHuf),
      reached: p.reached,
      assignedInstruments: p.goal.instrumentKeys.flatMap((key) => {
        const inst = ctx.instMap.get(key);
        return inst ? [{ name: sanitizeText(inst.name), type: inst.type }] : [];
      }),
      includesAllFreeCoupons: p.goal.includeCoupons === true,
      couponsCountedHuf: huf(p.couponsHuf),
      couponsCountedHufText: money(p.couponsHuf),
      setAsideCashHuf: huf(p.reservedHuf),
      setAsideCashHufText: money(p.reservedHuf),
      maturedCashHuf: huf(p.autoCashHuf),
      maturedCashHufText: money(p.autoCashHuf),
      monthsLeft: p.monthsLeft,
      savingStartsOn: p.savingStartsOn ?? null,
      thisMonth: {
        label: sanitizeText(s?.monthLabel),
        quotaHuf: huf(p.reached ? 0 : p.monthlyNeededHuf),
        quotaHufText: money(p.reached ? 0 : p.monthlyNeededHuf),
        savedHuf: huf(s?.boughtHuf),
        savedHufText: money(s?.boughtHuf),
        remainingHuf: huf(remaining),
        remainingHufText: money(remaining),
        couponToReinvestHuf: huf(coupon),
        couponToReinvestHufText: money(coupon),
        done: s?.done ?? true,
      },
      nextMonthsMonthlyHuf: huf(next),
      nextMonthsMonthlyHufText: money(next),
      };
    }),
  };
}

function dcaGoals(ctx: Context) {
  return {
    asOf: toLocalDay(ctx.at.getTime()),
    currency: "HUF",
    goals: ctx.goalProgress.map((p) => ({
      instrumentName: sanitizeText(p.instrumentName),
      period: PERIOD_LABEL[p.goal.periodMonths],
      periodLabel: sanitizeText(p.periodLabel),
      targetHuf: huf(p.targetHuf),
      targetHufText: money(p.targetHuf),
      investedHuf: huf(p.investedHuf),
      investedHufText: money(p.investedHuf),
      remainingHuf: huf(p.remainingHuf),
      remainingHufText: money(p.remainingHuf),
      ratioPct: pct(p.ratio),
      done: p.done,
      monthPartHuf: huf(p.monthPartHuf),
      monthPartHufText: money(p.monthPartHuf),
    })),
  };
}

interface Row {
  accountId: string;
  instrumentKey: string;
  name: string;
  type: string;
  face: number;
  firstBuyDay: string | null;
  lastBuyDay: string | null;
  maturity: string | null;
  couponRate: number | null;
  couponIntervalMonths: number | null;
  nextCouponDay: string | null;
  investedHuf: number;
  valueHuf: number;
  redeemableHuf: number;
  unrealizedPlHuf: number;
  needsTerms: boolean;
}

/** The internal rows (they carry the ids the schedule needs); only `publicRow` leaves. */
function treasuryRows(ctx: Context): Row[] {
  const rows: Row[] = [];
  for (const acc of ctx.summary.accounts) {
    if (acc.account.kind !== "treasury") continue;
    for (const h of acc.holdings) {
      const inst = h.instrument;
      if (!inst || !BOND_TYPES.has(inst.type) || !(h.quantity > 1e-9)) continue;
      const buys = ctx.transactions
        .filter((t) => t.accountId === acc.account.id && t.instrumentKey === h.instrumentKey && t.type === "buy")
        .map((t) => txDay(t.date))
        .sort();
      const rate = currentRate(inst.bond, ctx.at);
      const value = h.marketValueHuf ?? 0;
      rows.push({
        accountId: acc.account.id,
        instrumentKey: h.instrumentKey,
        name: sanitizeText(inst.name),
        type: inst.type,
        face: h.quantity,
        firstBuyDay: buys[0] ?? null,
        lastBuyDay: buys[buys.length - 1] ?? null,
        maturity: maturityDay(inst) ?? null,
        couponRate: rate ?? null,
        couponIntervalMonths: rate ? (inst.bond?.couponIntervalMonths ?? 12) : null,
        nextCouponDay: dayOrNull(nextCouponDate(inst.bond, ctx.at)),
        investedHuf: h.costBasisHuf,
        valueHuf: value,
        redeemableHuf: h.redeemableValueHuf ?? value,
        unrealizedPlHuf: h.unrealizedPlHuf ?? value - h.costBasisHuf,
        needsTerms: h.bondNeedsData === true,
      });
    }
  }
  return rows.sort((a, b) => (a.maturity ?? "9999").localeCompare(b.maturity ?? "9999") || a.name.localeCompare(b.name));
}

function treasuryHoldings(ctx: Context) {
  return {
    asOf: toLocalDay(ctx.at.getTime()),
    currency: "HUF",
    holdings: treasuryRows(ctx).map((r) => ({
      name: r.name,
      type: r.type,
      face: huf(r.face),
      firstBuyDay: r.firstBuyDay,
      lastBuyDay: r.lastBuyDay,
      maturity: r.maturity,
      couponRate: r.couponRate,
      couponIntervalMonths: r.couponIntervalMonths,
      nextCouponDay: r.nextCouponDay,
      investedHuf: huf(r.investedHuf),
      investedHufText: money(r.investedHuf),
      valueHuf: huf(r.valueHuf),
      valueHufText: money(r.valueHuf),
      redeemableHuf: huf(r.redeemableHuf),
      redeemableHufText: money(r.redeemableHuf),
      unrealizedPlHuf: huf(r.unrealizedPlHuf),
      unrealizedPlHufText: money(r.unrealizedPlHuf),
      needsTerms: r.needsTerms,
    })),
  };
}

function treasurySummary(ctx: Context, months: number) {
  const rows = treasuryRows(ctx);
  const byType = ["gov_bond", "tbill"].flatMap((type) => {
    const of = rows.filter((r) => r.type === type);
    if (!of.length) return [];
    const sum = (f: (r: Row) => number) => of.reduce((s, r) => s + f(r), 0);
    return [
      {
        type,
        count: of.length,
        face: huf(sum((r) => r.face)),
        valueHuf: huf(sum((r) => r.valueHuf)),
        valueHufText: money(sum((r) => r.valueHuf)),
        investedHuf: huf(sum((r) => r.investedHuf)),
        investedHufText: money(sum((r) => r.investedHuf)),
      },
    ];
  });

  const today = toLocalDay(ctx.at.getTime());
  const y = Number(today.slice(0, 4));
  const m0 = Number(today.slice(5, 7)) - 1 + months;
  const end = `${y + Math.floor(m0 / 12)}-${String((m0 % 12) + 1).padStart(2, "0")}`; // first month NOT covered
  const accounts = new Set(rows.map((r) => r.accountId));
  const nameOf = new Map(rows.map((r) => [r.instrumentKey, r.name]));
  const flows = futureBondCashflows(ctx.summary, ctx.at, ctx.transactions).filter(
    (c) => c.accountId && accounts.has(c.accountId) && txDay(c.date).slice(0, 7) < end,
  );
  const schedule = new Map<string, { month: string; couponHuf: number; maturityHuf: number; items: unknown[] }>();
  let shown = 0;
  for (const c of flows) {
    const month = txDay(c.date).slice(0, 7);
    const entry = schedule.get(month) ?? { month, couponHuf: 0, maturityHuf: 0, items: [] };
    schedule.set(month, entry);
    if (c.kind === "coupon") entry.couponHuf += c.amountHuf;
    else entry.maturityHuf += c.amountHuf;
    if (shown < MAX_SCHEDULE_ITEMS) {
      shown++;
      entry.items.push({
        day: c.date,
        kind: c.kind,
        name: nameOf.get(c.instrumentKey ?? "") ?? "",
        amountHuf: huf(c.amountHuf),
        amountHufText: money(c.amountHuf),
      });
    }
  }
  return {
    asOf: today,
    currency: "HUF",
    totalValueHuf: huf(rows.reduce((s, r) => s + r.valueHuf, 0)),
    totalValueHufText: money(rows.reduce((s, r) => s + r.valueHuf, 0)),
    totalInvestedHuf: huf(rows.reduce((s, r) => s + r.investedHuf, 0)),
    totalInvestedHufText: money(rows.reduce((s, r) => s + r.investedHuf, 0)),
    byType,
    scheduleMonths: months,
    schedule: [...schedule.values()].map((e) => ({
      month: e.month,
      couponHuf: huf(e.couponHuf),
      couponHufText: money(e.couponHuf),
      maturityHuf: huf(e.maturityHuf),
      maturityHufText: money(e.maturityHuf),
      totalHufText: money(e.couponHuf + e.maturityHuf),
      items: e.items,
    })),
  };
}

export function runTool(name: string, args: unknown, ctx: Context): unknown {
  switch (name) {
    case "goals":
      checkArgs(args, []);
      return goals(ctx);
    case "dca_goals":
      checkArgs(args, []);
      return dcaGoals(ctx);
    case "treasury_holdings":
      checkArgs(args, []);
      return treasuryHoldings(ctx);
    case "treasury_summary": {
      const a = checkArgs(args, ["months"]);
      const months = a.months ?? DEFAULT_MONTHS;
      if (typeof months !== "number" || !Number.isInteger(months) || months < 1 || months > MAX_MONTHS)
        throw new ToolError(`"months" must be an integer from 1 to ${MAX_MONTHS}.`);
      return treasurySummary(ctx, months);
    }
    default:
      throw new ToolError("Unknown tool.");
  }
}
