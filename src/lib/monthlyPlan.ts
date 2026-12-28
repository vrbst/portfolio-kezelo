// The monthly plan ("Havi terv"): one split of this month's saving across
// every goal, in a user-settable order —
//  1. medium-term (dated) goals: this month's quota, into the goal's own
//     instrument (the maturity filter applies; with none left: hold cash);
//  2. DCA goals: this month's part, into the goal's instrument;
//  3. the glide path: whatever is left, routed like any incoming money.
// Money runs out in order: an earlier item is filled completely, a later one
// gets the rest, and every item left short says by how much. What a goal has
// already received this month is not planned again.
// With an AccountContext every buy gets its account (the instrument's account
// for new buys on the day, see accountRules): a buy into an account that takes
// no deposits is not planned — its money moves on in the order — and the plan
// sums up how much to send to each account.
// Pure: the Teendők panel, the goal cards and the Telegram bot all read it.

import type { Account, Instrument, Transaction } from "./model";
import {
  savingsMonthStates,
  type SavingsGoal,
  type SavingsMonthlyStatus,
} from "./savings";
import { computeGoalProgress, effectiveMonthKey, GOAL_TOLERANCE, type Goal, type GoalProgress } from "./goals";
import { computeRefillProgress, type RefillGoal, type RefillProgress } from "./refill";
import { buildFxHistory, histFxRate, type PriceMap } from "./portfolio";
import { instrumentTypeLabel } from "./labels";
import { formatMoney } from "./format";
import {
  DEFAULT_QTY_DECIMALS,
  isActive,
  type GlideConfig,
  type InstrumentRule,
} from "./glidePath";
import {
  costFor,
  estimateCost,
  formatQuantity,
  planCashflow,
  suggestionText,
  type AllocationState,
  type FlowTargets,
  type Position,
  type RebalancePlan,
} from "./rebalance";
import { BOND_TYPES } from "./bonds";
import {
  accountById,
  accountLabel,
  blockedText,
  feeOf,
  purchaseVenue,
  upcomingVenueChange,
  type AccountContext,
  type Venue,
} from "./accountRules";

export type PlanItemKind = "savings" | "dca" | "refill";

/** One goal's claim on this month's saving. */
export interface PlanNeed {
  /** `savings:<id>` / `dca:<id>` / `refill:<id>` — what the user's order refers to. */
  key: string;
  kind: PlanItemKind;
  /** Goal name ("Autó", "WBIT (havi DCA)"). */
  name: string;
  /** Still owed this month (HUF). */
  needHuf: number;
  /** Already covered this month (HUF) — left out of the default amount. */
  doneHuf: number;
  /** The instrument to buy; undefined = hold cash or a category goal. */
  instrumentKey?: string;
  /** Display name of where the money goes. */
  target: string;
  /** Keep the money in cash until the goal's date (nothing buyable). */
  holdCash: boolean;
  /** Where the goal's set-aside cash is kept (its latest reserve's account). */
  reserveAccountId?: string;
  /** A later month's part pulled forward (month-end leftover): its label. */
  ahead?: string;
  /** The goal's assigned instruments — held cash waits on their account. */
  assignedKeys?: string[];
  /** Why the assigned instruments can't take the buy (hold cash). */
  holdReason?: string;
  /** A refill along the glide path: its money joins the glide path's buys (not capped by its monthly amount). */
  viaGlide?: boolean;
  /**
   * Asks for everything still owed (a refill "as soon as possible"): what
   * this month can't give is the later months' job, never a shortfall.
   */
  openEnded?: boolean;
}

/** The claims of every goal, in the default order: dated goals by date, then DCA. */
export function planNeeds(
  savings: SavingsMonthlyStatus[],
  savingsDates: Map<string, string>,
  dca: GoalProgress[],
  instruments: Map<string, Instrument>,
): PlanNeed[] {
  const dated = savings
    // Saving starts in a later month: nothing to do (or tick off) yet.
    .filter((s) => !s.notStarted)
    .sort((a, b) =>
      (savingsDates.get(a.goalId) ?? "").localeCompare(savingsDates.get(b.goalId) ?? ""),
    )
    .map((s): PlanNeed => ({
      key: `savings:${s.goalId}`,
      kind: "savings",
      name: s.name,
      needHuf: s.planHuf,
      // What this month's saving already put in (the coupon share aside).
      doneHuf: Math.min(s.baseNeededHuf, Math.max(0, s.boughtHuf - s.couponHuf)),
      instrumentKey: s.buyKey,
      target: s.buyKey
        ? (instruments.get(s.buyKey)?.name ?? s.buyKey)
        : "készpénz a céldátumig",
      holdCash: s.holdCash,
      reserveAccountId: s.reserveAccountId,
      assignedKeys: s.assignedKeys,
      holdReason: s.holdReason,
    }));
  const recurring = [...dca]
    .sort((a, b) => a.goal.createdAt.localeCompare(b.goal.createdAt))
    .map((p): PlanNeed => ({
      key: `dca:${p.goal.id}`,
      kind: "dca",
      name: `${p.instrumentName} (DCA)`,
      needHuf: p.monthPartHuf,
      doneHuf: Math.min(
        p.investedThisMonthHuf,
        p.goal.amountHuf / p.goal.periodMonths,
      ),
      instrumentKey: p.goal.instrumentKey,
      target: p.goal.instrumentType
        ? `bármely ${instrumentTypeLabel[p.goal.instrumentType]}`
        : p.instrumentName,
      holdCash: false,
    }));
  return [...dated, ...recurring];
}

/** The refill goals' claims: the withdrawn money back, instead of the usual split. */
export function refillNeeds(progress: RefillProgress[], instruments: Map<string, Instrument>): PlanNeed[] {
  return progress
    .filter((p) => p.status === "refilling" || p.status === "awaiting")
    .map((p): PlanNeed => ({
      key: `refill:${p.goal.id}`,
      kind: "refill",
      name: p.goal.name,
      needHuf: p.needHuf,
      doneHuf: p.thisMonthHuf,
      instrumentKey: p.buyKey,
      target: p.buyKey ? (instruments.get(p.buyKey)?.name ?? p.buyKey) : p.targetLabel,
      holdCash: false,
      viaGlide: p.viaGlide,
      openEnded: p.goal.pace.kind === "asap",
    }));
}

/**
 * Every goal's claim this month, in the user's order — the one entry point the
 * app and the Telegram bot share, so both plan the same amounts.
 */
export function computePlanNeeds(a: {
  savingsGoals: SavingsGoal[];
  dcaGoals: Goal[];
  /** Refill goals (Visszapótlás) — after the dated goals unless the order says otherwise. */
  refills?: RefillGoal[];
  /** The glide path in force: where a refill along it may buy. */
  glide?: GlideConfig;
  accounts: Account[];
  transactions: Transaction[];
  instruments: Instrument[];
  prices: PriceMap;
  fx: Record<string, number>;
  order: string[];
  now?: Date;
}): PlanNeed[] {
  const map = new Map(a.instruments.map((i) => [i.key, i]));
  const now = a.now ?? new Date();
  const refill = a.refills?.length
    ? refillNeeds(
        computeRefillProgress({
          goals: a.refills,
          transactions: a.transactions,
          instruments: map,
          fx: a.fx,
          glide: a.glide,
          dcaGoals: a.dcaGoals,
          savingsGoals: a.savingsGoals,
          accounts: a.accounts,
          now,
        }),
        map,
      )
    : [];
  return orderNeeds(
    [
      ...refill,
      ...planNeeds(
        savingsMonthStates(a.savingsGoals, a.accounts, a.transactions, map, a.prices, a.fx, now),
        new Map(a.savingsGoals.map((g) => [g.id, g.targetDate])),
        computeGoalProgress(a.dcaGoals, a.transactions, a.instruments, a.fx, now),
        map,
      ),
    ],
    a.order,
  );
}

/**
 * `needs` in the user's order; items it doesn't list keep their default place
 * after — except a refill not placed yet: it goes right after the dated goals
 * (they have a deadline) and before everything else (it replaces the usual
 * split: DCA, glide path).
 */
export function orderNeeds(needs: PlanNeed[], order: string[]): PlanNeed[] {
  const rank = new Map(order.map((k, i) => [k, i]));
  const listed = needs
    .filter((n) => rank.has(n.key))
    .sort((a, b) => rank.get(a.key)! - rank.get(b.key)!);
  const unlisted = needs.filter((n) => !rank.has(n.key));
  const rest = [...listed, ...unlisted.filter((n) => n.kind !== "refill")];
  const at = rest.map((n) => n.kind).lastIndexOf("savings") + 1;
  return [...rest.slice(0, at), ...unlisted.filter((n) => n.kind === "refill"), ...rest.slice(at)];
}

/** Move `key` one step up (-1) or down (+1) in the plan order; returns the new order. */
export function moveInOrder(needs: PlanNeed[], key: string, dir: -1 | 1): string[] {
  const keys = needs.map((n) => n.key);
  const i = keys.indexOf(key);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= keys.length) return keys;
  [keys[i], keys[j]] = [keys[j], keys[i]];
  return keys;
}

/** The default amount: the monthly budget minus what goals already got this month. */
export function defaultPlanAmount(budgetHuf: number, needs: PlanNeed[], glideDoneHuf = 0): number {
  const done = needs.reduce((s, n) => s + n.doneHuf, glideDoneHuf);
  return Math.max(0, Math.round(budgetHuf - done));
}

/**
 * What this month already put into the glide path (HUF): the buys of its
 * instruments less their sales and redemptions — swapping one paper for
 * another is not saving. The part a DCA or refill goal counts as its own is
 * taken off, and an instrument assigned to a dated goal is that goal's: its
 * sale pays for the goal, it doesn't undo the path's buys.
 */
export function glideBoughtHuf(a: {
  glide?: GlideConfig;
  needs: PlanNeed[];
  savingsGoals: SavingsGoal[];
  transactions: Transaction[];
  fx: Record<string, number>;
  now?: Date;
}): number {
  const { glide } = a;
  if (!isActive(glide)) return 0;
  const month = effectiveMonthKey(a.now ?? new Date());
  const ofGoals = new Set(a.savingsGoals.flatMap((g) => g.instrumentKeys));
  const history = buildFxHistory(a.transactions);
  let sum = 0;
  for (const t of a.transactions) {
    const sign = t.type === "buy" ? 1 : t.type === "sell" || t.type === "redemption" ? -1 : 0;
    const key = t.instrumentKey;
    if (!sign || !key || !glide.instruments[key] || ofGoals.has(key)) continue;
    const at = new Date(t.date);
    if (Number.isNaN(at.getTime()) || effectiveMonthKey(at) !== month) continue;
    const amount = Math.abs(t.grossAmount ?? t.netAmount ?? 0);
    sum += sign * amount * (t.currency === "HUF" ? 1 : histFxRate(history, t.currency, t.date, a.fx));
  }
  const claimed = a.needs
    .filter((n) => n.kind !== "savings" && (!n.instrumentKey || glide.instruments[n.instrumentKey]))
    .reduce((s, n) => s + n.doneHuf, 0);
  return Math.max(0, sum - claimed);
}

/**
 * How much of the glide path's part of this month is done: `boughtHuf`, at
 * most its monthly amount (buying more doesn't take the other goals' money).
 * Met within the same tolerance as a DCA goal.
 */
export function glideDoneHuf(
  glide: GlideConfig | undefined,
  needs: PlanNeed[],
  budgetHuf: number,
  boughtHuf: number,
): number {
  if (!isActive(glide)) return 0;
  const others = needs.reduce((s, n) => s + n.doneHuf + Math.max(0, n.needHuf), 0);
  const part = glideShare(glide, Math.max(0, budgetHuf - others), budgetHuf);
  return boughtHuf >= part * (1 - GOAL_TOLERANCE) ? part : boughtHuf;
}

export interface PlanTrade {
  /** HUF of the instrument bought (whole units / its decimals). */
  amountHuf: number;
  /** Units; undefined when the price is unknown. */
  quantity?: number;
  costHuf: number;
  /** Currency conversion of the HUF deposit into the instrument's currency. */
  fxCostHuf?: number;
}

export interface PlanLine {
  need: PlanNeed;
  /** Money the plan gives the item (HUF). */
  allocatedHuf: number;
  /** need − allocated: how much the item was left short (0 = fully covered). */
  shortHuf: number;
  /** The buy (none for a hold-cash item, a category goal or 0 allocated). */
  trade?: PlanTrade;
  /** Where the buy goes (account-aware plans). */
  venue?: Venue;
  /** Not bought: the account takes no deposits (the money moved on). */
  blocked?: boolean;
  /** A scheduled change of the account within ~2 months. */
  upcoming?: { from: string; label: string };
  /** A refill whose money goes with the glide path's buys (see MonthlyPlan.glidePlan). */
  viaGlide?: boolean;
  /** A refill with nowhere to buy (no glide path, no instrument chosen). */
  noTarget?: boolean;
}

/**
 * Money to send to one account this month (buys + their costs): the plan's
 * lines summed up by account — not extra items on top of them.
 */
export interface PlanDeposit {
  label: string;
  /** The plan items it covers ("Autó", "Célpálya"), in plan order. */
  items: string[];
  accountId?: string;
  /** The account isn't in the ledger yet — open it first. */
  pending: boolean;
  /** Cash to set aside for a goal (hold-cash), not a buy. */
  reserve?: boolean;
  amountHuf: number;
  costHuf: number;
  fxCostHuf: number;
  totalHuf: number;
}

export interface MonthlyPlan {
  amountHuf: number;
  lines: PlanLine[];
  /** What the glide path gets (after the goals, capped by its monthly amount). */
  glideHuf: number;
  /** Already put into the glide path this month (at most its monthly amount). */
  glideDoneHuf: number;
  glidePlan: (RebalancePlan & { flow: FlowTargets }) | null;
  /** Left over and not planned (the glide path's fixed / % amount was smaller). */
  freeHuf: number;
  /** Σ shortfall of the goals left short. */
  shortHuf: number;
  /** Per account: what to send there (empty without an AccountContext). */
  deposits: PlanDeposit[];
}

export interface PlanInput {
  amountHuf: number;
  /** In plan order (see orderNeeds). */
  needs: PlanNeed[];
  /** The glide path version in force and today's state (null = off). */
  glide: GlideConfig | undefined;
  state: AllocationState | null;
  /** The monthly budget — the base of a "% of the budget" glide amount. */
  budgetHuf: number;
  /** This month's part of the glide path already done (see glideDoneHuf). */
  glideDoneHuf?: number;
  /** Every held position at MARKET value (prices, brokers) — see positionsFromSummary. */
  positions: Position[];
  instruments: Map<string, Instrument>;
  /** Accounts, limits and the accounts for new buys (omitted: not account-aware). */
  accounts?: AccountContext;
}

/** Quantity rounding for a goal's instrument: the glide rule's, else fractional ETFs, whole bonds. */
function decimalsFor(rule: InstrumentRule | undefined, inst: Instrument | undefined): number {
  if (rule) return rule.fractional ? Math.min(8, Math.max(0, Math.round(rule.qtyDecimals ?? DEFAULT_QTY_DECIMALS))) : 0;
  return inst && BOND_TYPES.has(inst.type) ? 0 : DEFAULT_QTY_DECIMALS;
}

/** The buy of `moneyHuf` into `key`: cost per costFor, taken out of the money unless "extra". */
export function planBuy(
  key: string,
  moneyHuf: number,
  glide: GlideConfig | undefined,
  positions: Position[],
  instruments: Map<string, Instrument>,
  /** Currency conversion on the way in (fraction; taken out like the cost). */
  fxPct = 0,
): PlanTrade {
  const rule = glide?.instruments[key];
  const pos: Position = positions.find((p) => p.key === key) ?? {
    key,
    name: instruments.get(key)?.name ?? key,
    valueHuf: 0,
  };
  const cost = costFor(glide, { ...pos, rule }, "buy");
  const included = glide?.buyCostMode !== "extra";
  let target = moneyHuf;
  if (included)
    target = Math.max(0, (moneyHuf - (cost?.fixedHuf ?? 0)) / (1 + (cost?.pct ?? 0) + fxPct));
  // The whole money is the buy; the units are only indicative (the price on
  // the day of the buy isn't known here, so rounding to whole units would
  // just leave a meaningless few forints over).
  const amount = target;
  let quantity: number | undefined;
  if (pos.unitPriceHuf && pos.unitPriceHuf > 0) {
    const f = 10 ** decimalsFor(rule, instruments.get(key));
    quantity = Math.floor((target / pos.unitPriceHuf) * f + 1e-9) / f;
  }
  return {
    amountHuf: amount,
    quantity,
    costHuf: estimateCost(cost, amount),
    fxCostHuf: fxPct > 0 ? amount * fxPct : undefined,
  };
}

/**
 * Conversion rate of a HUF deposit into `key` at its venue: the venue
 * broker's fxPct when the instrument trades in another currency.
 */
export function depositFxPct(
  ctx: AccountContext,
  key: string,
  venue: Venue,
  instruments: Map<string, Instrument>,
): number {
  const ccy = instruments.get(key)?.currency ?? ctx.currency.get(key) ?? "HUF";
  return ccy === "HUF" ? 0 : (feeOf(ctx, venue.provider)?.fxPct ?? 0);
}

/** The glide path's share of what the goals left: its monthly amount, at most. */
function glideShare(glide: GlideConfig, left: number, budgetHuf: number, doneHuf = 0): number {
  const spec = glide.monthlyAmount;
  if (!spec || spec.kind === "remainder") return left;
  const cap =
    spec.kind === "fixed" ? spec.huf : Math.max(0, budgetHuf) * spec.pct;
  return Math.max(0, Math.min(left, Math.round(cap - doneHuf)));
}

export function buildMonthlyPlan(input: PlanInput): MonthlyPlan {
  const { glide, state, positions, instruments } = input;
  const ctx = input.accounts;
  const venues = new Map<string, Venue>();
  const venueOf = (key: string) => {
    if (!ctx) return undefined;
    let v = venues.get(key);
    if (!v) venues.set(key, (v = purchaseVenue(ctx, key)));
    return v;
  };
  const fxOf = (key: string) => {
    const v = venueOf(key);
    return ctx && v ? depositFxPct(ctx, key, v, instruments) : 0;
  };
  // Held cash without a reserve account waits where the goal's instrument is
  // held / bought (e.g. the Kincstár for a DKJ goal), not "somewhere".
  const holdVenue = (need: PlanNeed): Venue | undefined => {
    if (!need.holdCash || need.reserveAccountId || !ctx) return undefined;
    for (const k of need.assignedKeys ?? []) {
      const v = venueOf(k);
      if (v && v.source !== "none" && !v.depositBlocked) return v;
    }
    return undefined;
  };
  let left = Math.max(0, input.amountHuf);
  /** Money too small to pay a buy's fixed fee: unplanned, and not for the later items either. */
  let crumbs = 0;
  const lines: PlanLine[] = [];
  /** Refill money that goes along the glide path (on top of its monthly amount). */
  let refillGlide = 0;
  const refillGlideNames: string[] = [];
  const glideOn = isActive(glide) && !!state;
  for (const need of input.needs) {
    // A refill with no instrument and no glide path to route it: nothing to
    // buy — it takes no money (the rest of the plan gets it) and says so.
    if (need.kind === "refill" && !need.instrumentKey && !(need.viaGlide && glideOn)) {
      lines.push({ need, allocatedHuf: 0, shortHuf: 0, noTarget: true });
      continue;
    }
    if (need.viaGlide && glideOn) {
      const give = Math.min(left, Math.max(0, need.needHuf));
      left -= give;
      refillGlide += give;
      if (give >= 1) refillGlideNames.push(need.name);
      lines.push({ need, allocatedHuf: give, shortHuf: need.openEnded ? 0 : Math.max(0, need.needHuf - give), viaGlide: true });
      continue;
    }
    const key = need.holdCash ? undefined : need.instrumentKey;
    const venue = key ? venueOf(key) : holdVenue(need);
    const upcoming = ctx && key ? upcomingVenueChange(ctx, key) : undefined;
    if (venue?.depositBlocked && need.needHuf >= 1) {
      // Nothing can go in there: the item is left short, the money moves on.
      lines.push({ need, allocatedHuf: 0, shortHuf: need.needHuf, venue, blocked: true, upcoming });
      continue;
    }
    let give = Math.min(left, Math.max(0, need.needHuf));
    left -= give;
    let trade: PlanTrade | undefined;
    if (give >= 1 && key) {
      trade = planBuy(key, give, glide, positions, instruments, fxOf(key));
      // The money doesn't even cover the fixed fee: no buy, the item stays short
      // and the money stays unplanned (it would vanish between plan and deposit).
      if (trade.amountHuf <= 0) {
        crumbs += give;
        give = 0;
        trade = undefined;
      }
    }
    lines.push({
      need,
      allocatedHuf: give,
      shortHuf: need.openEnded ? 0 : Math.max(0, need.needHuf - give),
      venue,
      upcoming,
      ...(trade ? { trade } : {}),
    });
  }
  const glideDone = input.glideDoneHuf ?? 0;
  let glideHuf = 0;
  let glidePlan: MonthlyPlan["glidePlan"] = null;
  if (isActive(glide) && state && (left >= 1 || refillGlide >= 1)) {
    const share = left >= 1 ? glideShare(glide, left, input.budgetHuf, glideDone) : 0;
    glideHuf = refillGlide + share;
    // The refill's money left `left` in the loop; freeHuf (left + crumbs −
    // glideHuf) must see it as part of the glide path's money, not missing.
    left += refillGlide;
    if (glideHuf >= 1) {
      glidePlan = planCashflow(
        glide,
        state,
        glideHuf,
        ctx ? { canBuy: (k) => !venueOf(k)!.depositBlocked, fxPct: fxOf } : {},
      );
      if (ctx) {
        for (const s of glidePlan.suggestions) {
          const v = s.instrumentKey ? venueOf(s.instrumentKey) : undefined;
          if (v?.account) s.accountId = v.account.id;
          if (v) s.accountLabel = v.label;
          if (s.instrumentKey) s.venueChange = upcomingVenueChange(ctx, s.instrumentKey);
        }
        for (const p of state.positions)
          if (p.rule.acceptsContributions && venueOf(p.key)!.depositBlocked)
            glidePlan.notes.push(
              `${p.name}: nem vehető — ${blockedText(venueOf(p.key)!)}; állíts be új vételi számlát.`,
            );
      }
    }
  }
  return {
    amountHuf: Math.max(0, input.amountHuf),
    lines,
    glideHuf,
    glideDoneHuf: glideDone,
    glidePlan,
    freeHuf: left + crumbs - glideHuf,
    shortHuf: lines.reduce((s, l) => s + l.shortHuf, 0),
    deposits: ctx
      ? planDeposits(lines, glidePlan, refillGlideNames, (k) => venueOf(k), (id) => {
          const a = accountById(ctx, id);
          return a ? accountLabel(a) : "bankszámla / máshol";
        })
      : [],
  };
}

/** What to send to each account: the buys plus their costs, by venue. */
function planDeposits(
  lines: PlanLine[],
  glidePlan: MonthlyPlan["glidePlan"],
  /** Refills whose money is in the glide path's buys. */
  glideItems: string[],
  venueOf: (key: string) => Venue | undefined,
  accountLabelOf: (id: string | undefined) => string,
): PlanDeposit[] {
  const by = new Map<string, PlanDeposit>();
  const add = (item: string, v: Venue | undefined, amount: number, cost: number, fx: number) => {
    const label = v?.label ?? "ismeretlen számla";
    const d: PlanDeposit = by.get(label) ?? {
      label,
      items: [],
      accountId: v?.account?.id,
      pending: !!v?.pending,
      amountHuf: 0,
      costHuf: 0,
      fxCostHuf: 0,
      totalHuf: 0,
    };
    d.amountHuf += amount;
    d.costHuf += cost;
    d.fxCostHuf += fx;
    d.totalHuf += amount + cost + fx;
    if (!d.items.includes(item)) d.items.push(item);
    by.set(label, d);
  };
  for (const l of lines)
    if (l.trade) add(l.need.name, l.venue, l.trade.amountHuf, l.trade.costHuf, l.trade.fxCostHuf ?? 0);
  // Hold-cash goals: the money is set aside, not bought — its own row.
  for (const l of lines) {
    if (!l.need.holdCash || l.allocatedHuf < 1) continue;
    const where =
      l.need.reserveAccountId || !l.venue
        ? accountLabelOf(l.need.reserveAccountId)
        : l.venue.label;
    const label = `${where} (félretétel)`;
    const prev = by.get(label);
    by.set(label, {
      label,
      items: [...(prev?.items ?? []), l.need.name],
      accountId: l.need.reserveAccountId ?? l.venue?.account?.id,
      pending: false,
      reserve: true,
      amountHuf: (prev?.amountHuf ?? 0) + l.allocatedHuf,
      costHuf: 0,
      fxCostHuf: 0,
      totalHuf: (prev?.totalHuf ?? 0) + l.allocatedHuf,
    });
  }
  for (const s of glidePlan?.suggestions ?? [])
    if (s.status === "ok" && s.side === "buy" && s.instrumentKey) {
      const v = venueOf(s.instrumentKey);
      for (const name of glideItems) add(name, v, 0, 0, 0);
      add("Célpálya", v, s.amountHuf, s.costHuf, s.fxCostHuf ?? 0);
    }
  return [...by.values()].sort((a, b) => b.totalHuf - a.totalHuf);
}

// ---- Text (reminder detail, Telegram) --------------------------------------

/** "Autó: DKJ D270512 206 667 Ft (210 db, díj 0 Ft)" / "… tartsd készpénzben". */
export function planLineText(l: PlanLine): string {
  const n = l.need;
  const short = l.shortHuf >= 1 ? ` — alul maradt: −${formatMoney(l.shortHuf)}` : "";
  if (n.needHuf < 1) return `${n.name}: e havi rész teljesítve ✓`;
  if (l.blocked && l.venue)
    return `${n.name}: nem vehető — ${blockedText(l.venue)}; állíts be új vételi számlát${short}${upcomingText(l)}`;
  if (l.noTarget)
    return `${n.name}: nincs hova visszapótolni — állíts be célpályát, vagy válassz papírt a visszapótláshoz`;
  if (l.allocatedHuf < 1) return `${n.name}: nem jut rá pénz${short}`;
  if (l.viaGlide)
    return `${n.name}: visszapótlás ${formatMoney(l.allocatedHuf)} a célpálya szerint (a vételek a Célpálya sorban)${short}`;
  if (n.holdCash)
    return `${n.name}: tartsd készpénzben a céldátumig ${formatMoney(l.allocatedHuf)}${venueText(l)}${n.holdReason ? ` (${n.holdReason})` : ""}${short}`;
  if (!l.trade) return `${n.name}: ${n.target} vétel ${formatMoney(l.allocatedHuf)}${short}`;
  const qty = l.trade.quantity != null ? `${formatQuantity(l.trade.quantity)} db, ` : "";
  const fx = l.trade.fxCostHuf ? `, váltás ${formatMoney(l.trade.fxCostHuf)}` : "";
  return `${n.name}: ${n.target} vétel ${formatMoney(l.trade.amountHuf)} (${qty}díj ${formatMoney(l.trade.costHuf)}${fx})${venueText(l)}${short}${upcomingText(l)}`;
}

/** " → Lightyear TBSZ 2026" (+ a warning when it isn't in the ledger yet). */
function venueText(l: PlanLine): string {
  const v = l.venue;
  if (!v || v.source === "none") return "";
  return ` → ${v.label}${v.pending ? " (még nincs a nyilvántartásban — nyisd meg)" : ""}`;
}

function upcomingText(l: PlanLine): string {
  return l.upcoming ? ` · ${l.upcoming.from}-tól: ${l.upcoming.label}` : "";
}

const GLIDE_DONE_TEXT = "Célpálya: e havi rész teljesítve ✓";

/** Every line of the plan, the glide path's buys and the leftover included. */
export function planTextLines(p: MonthlyPlan): string[] {
  const out = p.lines.map(planLineText);
  if (p.glidePlan) {
    const steps = p.glidePlan.suggestions.filter((s) => s.status === "ok");
    out.push(
      `Célpálya (${formatMoney(p.glideHuf)}, célpont: ${p.glidePlan.flow.label}): ${
        steps.length ? steps.map(suggestionText).join("; ") : "nincs javasolt vétel"
      }`,
    );
  } else if (p.glideDoneHuf >= 1) {
    out.push(GLIDE_DONE_TEXT);
  } else if (p.lines.length && p.freeHuf < 1 && p.glideHuf < 1) {
    out.push("Célpálya: a célok után nem marad rá pénz");
  }
  if (p.freeHuf >= 1) out.push(`Szabad maradék: ${formatMoney(p.freeHuf)}`);
  if (p.deposits.length)
    out.push(`Befizetések (a fentiek számlánként): ${p.deposits.map(depositText).join("; ")}`);
  return out;
}

/** "Lightyear TBSZ 2026: 150 000 Ft = Autó + Célpálya (ebből váltás 525 Ft)". */
export function depositText(d: PlanDeposit): string {
  const fx = d.fxCostHuf >= 1 ? ` (ebből váltás ${formatMoney(d.fxCostHuf)})` : "";
  const items = d.items.length ? ` = ${d.items.join(" + ")}` : "";
  return `${d.label}${d.pending ? " (még nincs — nyisd meg)" : ""}: ${formatMoney(d.totalHuf)}${items}${fx}`;
}
