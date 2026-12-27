import { useMemo, useState } from "react";
import { BellPlus } from "lucide-react";
import {
  usePortfolio,
  useGlideVersions,
  useGlideState,
  useIncomeQueue,
  useMonthlyBudget,
  useToday,
  useAccountContext,
  useValuedInstruments,
} from "../lib/store";
import IncomeQueue, { CouponWarning } from "./IncomeQueue";
import { latestConfig, type GlideConfig } from "../lib/glidePath";
import type { AccountContext } from "../lib/accountRules";
import {
  allocationState,
  applyShock,
  bandRule,
  formatQuantity,
  freeCashHuf,
  incomingBuyOptions,
  placeIncoming,
  planCashflow,
  planSummary,
  plannedTrade,
  suggestionText,
  type AllocationState,
  type BandStatus,
  type RebalancePlan,
  type Suggestion,
} from "../lib/rebalance";
import { formatMoney } from "../lib/format";
import { AmountInput, Amt, Badge } from "./ui";
import { PctInput } from "./GlidePathEditor";

const pct = (v: number) =>
  `${(v * 100).toLocaleString("hu-HU", { maximumFractionDigits: 1 })}%`;

const SIDE: Record<Suggestion["side"], { label: string; tone: "positive" | "warning" | "neutral" }> = {
  buy: { label: "Vétel", tone: "positive" },
  sell: { label: "Eladás", tone: "warning" },
  redirect: { label: "Átirányítás", tone: "neutral" },
  transfer: { label: "Utalás", tone: "neutral" },
};

const STATUS_LABEL: Record<BandStatus, string> = {
  within: "sávon belül",
  below: "sáv alatt",
  above: "sáv fölött",
  empty: "nincs adat",
};

function SuggestionList({
  plan,
  empty,
  targetNote,
}: {
  plan: RebalancePlan;
  empty: string;
  /** Extra text after the weight-after (the targets it compares to). */
  targetNote?: (s: Suggestion) => string | null;
}) {
  if (plan.suggestions.length === 0)
    return (
      <div className="text-sm text-[var(--color-muted)]">
        {plan.notes.length ? plan.notes.join(" ") : empty}
      </div>
    );
  return (
    <div>
      <ul className="space-y-2">
        {plan.suggestions.map((s, i) => {
          const ok = s.status === "ok";
          return (
            <li
              key={i}
              className={`rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm ${ok ? "" : "opacity-60"}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Badge tone={ok ? SIDE[s.side].tone : "neutral"}>{SIDE[s.side].label}</Badge>
                  <span className="truncate">
                    {s.side === "redirect"
                      ? s.redirectIn
                        ? "Jövőbeli befizetések ide"
                        : "Jövőbeli befizetések máshová"
                      : s.side === "transfer"
                        ? `${s.fromLabel ?? "?"} → ${s.toLabel ?? "?"}`
                        : (s.instrumentName ?? "—")}
                  </span>
                  <span className="text-xs text-[var(--color-muted)]">
                    {s.side === "transfer" ? "" : s.bucketName}
                    {s.accountLabel && s.side !== "transfer" && ` · ${s.accountLabel}`}
                    {s.side === "buy" && s.venueChange && ` · ${s.venueChange.from}-tól: ${s.venueChange.label}`}
                  </span>
                </span>
                <span className="tabular-nums">
                  <Amt className="font-medium">{formatMoney(s.amountHuf)}</Amt>
                  {s.quantity != null && s.quantity !== s.amountHuf && (
                    <span className="text-xs text-[var(--color-muted)]"> · <Amt>{formatQuantity(s.quantity)} db</Amt></span>
                  )}
                </span>
              </div>
              <div className="mt-0.5 flex flex-wrap justify-between gap-2 text-xs text-[var(--color-muted)]">
                <span>
                  {ok
                    ? s.reason
                    : s.status === "account-locked"
                      ? `Nem hajtható végre — ${s.reason}`
                      : `Nem javasolt — ${s.reason}`}
                </span>
                <span className="tabular-nums">
                  {s.costHuf > 0 && (
                    <>
                      költség ≈ <Amt>{formatMoney(s.costHuf)}</Amt> ·{" "}
                    </>
                  )}
                  {s.fxCostHuf != null && s.fxCostHuf >= 1 && (
                    <>
                      váltás ≈ <Amt>{formatMoney(s.fxCostHuf)}</Amt> ·{" "}
                    </>
                  )}
                  {s.weightAfter != null && `utána ${pct(s.weightAfter)}`}
                  {targetNote?.(s) && ` · ${targetNote(s)}`}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      {plan.notes.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-[var(--color-warning)]">
          {plan.notes.map((n, i) => (
            <li key={i}>• {n}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What the plan moves and costs: totals, the cost split, the transfers. */
function PlanSummaryBox({ plan }: { plan: RebalancePlan }) {
  const s = planSummary(plan);
  if (s.sellHuf + s.buyHuf + s.transferHuf < 1 && s.blocked.length === 0) return null;
  const row = (label: string, v: number) =>
    v >= 1 && (
      <li className="flex justify-between gap-2">
        <span>{label}</span>
        <Amt className="tabular-nums">{formatMoney(v)}</Amt>
      </li>
    );
  return (
    <div className="mt-3 rounded-xl border border-[var(--color-border)] px-3 py-2 text-xs">
      <div className="mb-1 font-medium text-[var(--color-muted)]">Összesítés</div>
      <ul className="space-y-0.5">
        {row("Eladások", s.sellHuf)}
        {row("Vételek", s.buyHuf)}
        {row("Utalások számlák között", s.transferHuf)}
        {row("Tranzakciós díj", s.tradeCostHuf)}
        {row("Idő előtti visszaváltás", s.redemptionCostHuf)}
        {row("Devizaváltás", s.fxCostHuf)}
        {row("Utalási díj", s.transferCostHuf)}
        <li className="flex justify-between gap-2 border-t border-[var(--color-border)] pt-0.5 font-medium">
          <span>Összes költség</span>
          <Amt className="tabular-nums">{formatMoney(s.totalCostHuf)}</Amt>
        </li>
      </ul>
      {s.transfers.length > 0 && (
        <>
          <div className="mt-2 mb-0.5 font-medium text-[var(--color-muted)]">Utalások</div>
          <ul className="space-y-0.5">
            {s.transfers.map((t, i) => (
              <li key={i} className="flex flex-wrap justify-between gap-2">
                <span>
                  {t.fromLabel} → {t.toLabel}
                </span>
                <Amt className="tabular-nums">{formatMoney(t.amountHuf)}</Amt>
              </li>
            ))}
          </ul>
        </>
      )}
      {s.blocked.length > 0 && (
        <p className="mt-2 text-[var(--color-warning)]">
          {s.blocked.length} lépés a számlakorlátok miatt nem hajtható végre (fent halványan, indoklással).
        </p>
      )}
    </div>
  );
}

/** Saves the plan's suggested ("ok") steps as ONE reminder. Never executes. */
function SaveAsReminder({ plan, title }: { plan: RebalancePlan; title: string }) {
  const addReminder = usePortfolio((s) => s.addReminder);
  const reminders = usePortfolio((s) => s.reminders);
  const steps = plan.suggestions.filter((s) => s.status === "ok");
  if (steps.length === 0) return null;
  const added = reminders.some((r) => r.title === title);
  const save = () =>
    void addReminder({
      severity: "info",
      title,
      detail: steps.map(suggestionText).join("; ") + ".",
      to: "/goals",
      plan: steps.map(plannedTrade),
    });
  return (
    <button
      className="btn-ghost mt-2 text-xs"
      onClick={save}
      disabled={added}
      title={
        added
          ? "Ez a terv már a teendők között van"
          : "Tervezett tranzakcióként a figyelmeztetések közé (szinkron után Telegramon is)"
      }
    >
      <BellPlus className="h-4 w-4" />
      {added ? "Felvéve a teendők közé" : "Rögzítés tervezett tranzakcióként"}
    </button>
  );
}

/** Instrument display names for positions assigned but not held (key only). */
function useNamed(state: AllocationState | null): AllocationState | null {
  const instruments = useValuedInstruments();
  return useMemo(() => {
    if (!state) return null;
    const names = new Map(instruments.map((i) => [i.key, i.name]));
    return {
      ...state,
      positions: state.positions.map((p) =>
        p.name === p.key && names.has(p.key) ? { ...p, name: names.get(p.key)! } : p,
      ),
    };
  }, [state, instruments]);
}

/** The glide path in force with today's state and the shared inputs of its plans. */
function useGlide() {
  const versions = useGlideVersions();
  const cfg = latestConfig(versions);
  const state = useNamed(useGlideState(versions));
  const accounts = useAccountContext();
  // Free cash = cash balances outside every bucket (the source of new money).
  const freeCash = useMemo(() => (state ? freeCashHuf(state) : 0), [state]);
  return { cfg, state, accounts, freeCash };
}

/** Coupons, dividends and redemptions waiting to be split; nothing while there are none. */
export function ArrivedMoney() {
  const income = useIncomeQueue();
  if (income.allocations.length === 0) return null;
  return <IncomeQueue allocations={income.allocations} since={income.since} />;
}

/**
 * Extra money typed in by hand (a bonus, a one-off deposit), split along the
 * glide path. The monthly saving has its own plan and the coupons their own
 * list: entered here too they would be spent twice.
 */
export function ExtraMoney() {
  const { cfg, state, accounts } = useGlide();
  const today = useToday();
  const { couponGoals } = useMonthlyBudget();
  const [amountRaw, setAmountRaw] = useState("");
  const amount = Number(amountRaw) || 0;
  // Each buy goes to its account for new buys (none into one that takes no deposits).
  const plan = useMemo(() => {
    if (!cfg || !state) return null;
    return placeIncoming(planCashflow(cfg, state, amount, incomingBuyOptions(accounts)), accounts);
  }, [cfg, state, amount, accounts]);
  if (!plan) return <p className="text-sm text-[var(--color-muted)]">Előbb állíts be célpályát az Arány kártyán.</p>;
  return (
    <div>
      <div className="mb-3 flex items-center gap-2 text-sm">
        <AmountInput
          aria-label="Extra pénz"
          value={amountRaw}
          onValueChange={setAmountRaw}
          placeholder="Összeg"
          className="w-36 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-right tabular-nums"
        />
        <span className="text-[var(--color-muted)]">Ft (bónusz, egyszeri befizetés)</span>
      </div>
      {amount > 0 && (
        <>
          <CouponWarning goals={couponGoals} allocations={[]} onPick={() => setAmountRaw("")} />
          <SuggestionList plan={plan} empty="Ehhez az összeghez nincs javaslat." />
          <SaveAsReminder plan={plan} title={`Célpálya – ${formatMoney(amount)} elosztása (${today})`} />
        </>
      )}
    </div>
  );
}

/** What to do about the weights: one line when all is well, else the steps back into the band. */
export function BandTodo() {
  const { cfg, state, accounts, freeCash } = useGlide();
  const today = useToday();
  const [useCash, setUseCash] = useState(true);
  const plan = useMemo(
    () => (cfg && state ? bandRule(cfg, state, useCash ? freeCash : 0, accounts) : null),
    [cfg, state, useCash, freeCash, accounts],
  );
  if (!cfg || !state || !plan) return null;
  const out = state.buckets.filter((b) => b.status === "below" || b.status === "above");
  if (out.length === 0)
    return (
      <p className="text-sm">
        <span className="font-medium text-[var(--color-positive)]">Rendben, nincs teendő.</span>{" "}
        <span className="text-[var(--color-muted)]">A havi pénz viszi a cél felé.</span>
      </p>
    );
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-[var(--color-warning)]">
        {out.map((b) => `${b.bucket.name}: ${STATUS_LABEL[b.status]}`).join(", ")} — ezt érdemes tenni:
      </p>
      <SuggestionList plan={plan} empty="Nincs javasolt lépés." />
      {freeCash >= cfg.minTradeHuf && (
        <label className="mt-2 flex items-center gap-2 text-xs">
          <input type="checkbox" checked={useCash} onChange={(e) => setUseCash(e.target.checked)} />
          A szabad készpénz (<Amt>{formatMoney(freeCash)}</Amt>) is felhasználható
        </label>
      )}
      <PlanSummaryBox plan={plan} />
      <SaveAsReminder plan={plan} title={`Célpálya – sávkorrekció (${today})`} />
    </div>
  );
}

/** What-if: shock a bucket by ±X% and see the weights and the steps it would need. */
export function WeightSimulation() {
  const { cfg, state, accounts, freeCash } = useGlide();
  const [shocks, setShocks] = useState<Record<string, number | undefined>>({});
  const sim = useMemo(() => simulate(cfg, state, shocks, freeCash, accounts), [cfg, state, shocks, freeCash, accounts]);
  if (!cfg || !state) return null;
  return (
    <div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-sm">
            <thead>
              <tr className="text-left text-xs text-[var(--color-muted)]">
                <th className="py-1 pr-2 font-medium">Csoport</th>
                <th className="py-1 pr-2 font-medium">Változás</th>
                <th className="py-1 pr-2 text-right font-medium">Most</th>
                <th className="py-1 pr-2 text-right font-medium">Utána</th>
                <th className="py-1 font-medium">Állapot utána</th>
              </tr>
            </thead>
            <tbody>
              {state.buckets.map((b) => {
                const after = sim?.state.buckets.find((x) => x.bucket.id === b.bucket.id);
                return (
                  <tr key={b.bucket.id} className="border-t border-[var(--color-border)]">
                    <td className="py-1.5 pr-2">{b.bucket.name}</td>
                    <td className="py-1.5 pr-2">
                      <span className="flex items-center gap-1">
                        <PctInput
                          value={shocks[b.bucket.id]}
                          onChange={(v) => setShocks((s) => ({ ...s, [b.bucket.id]: v }))}
                          className="w-16"
                          placeholder="0"
                        />
                        <span className="text-xs text-[var(--color-muted)]">%</span>
                      </span>
                    </td>
                    <td className="py-1.5 pr-2 text-right tabular-nums">{pct(b.weight)}</td>
                    <td className="py-1.5 pr-2 text-right tabular-nums">{after ? pct(after.weight) : "—"}</td>
                    <td className="py-1.5">
                      {after && (
                        <Badge tone={after.status === "within" ? "positive" : after.status === "empty" ? "neutral" : "warning"}>
                          {STATUS_LABEL[after.status]}
                        </Badge>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {sim && (
          <div className="mt-3">
            <p className="mb-2 text-xs font-medium text-[var(--color-muted)]">Szükséges lépések a szimulált helyzetben</p>
            <SuggestionList plan={sim.plan} empty="A szimulált helyzetben minden csoport a sávján belül marad." />
            <PlanSummaryBox plan={sim.plan} />
          </div>
        )}
    </div>
  );
}

/** The shocked state and its band-rule plan; null while no shock is entered. */
function simulate(
  cfg: GlideConfig | undefined,
  state: AllocationState | null,
  shocks: Record<string, number | undefined>,
  cash: number,
  accounts: AccountContext,
): { state: AllocationState; plan: RebalancePlan } | null {
  if (!cfg || !state) return null;
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(shocks))
    if (v != null && Number.isFinite(v) && v !== 0) clean[k] = v;
  if (Object.keys(clean).length === 0) return null;
  const held = [...state.positions.filter((p) => p.valueHuf !== 0), ...state.unassigned];
  const shocked = allocationState(cfg, applyShock(cfg, held, clean), state.day);
  return { state: shocked, plan: bandRule(cfg, shocked, cash, accounts) };
}
