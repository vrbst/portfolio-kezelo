import InfoTip from "./InfoTip";
import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDown, ArrowUp, BellPlus, CalendarCheck, ListTree, PiggyBank } from "lucide-react";
import {
  usePortfolio,
  useIncomeQueue,
  useLeftoverOffer,
  useLeftoverPlan,
  useLeftoverSettings,
  useMonthlyBudget,
  useMonthlyPlan,
  useToday,
} from "../lib/store";
import {
  leftoverStatusLines,
  leftoverTextLines,
  leftoverTitle,
  offerText,
  recordedLeftover,
} from "../lib/leftover";
import { CouponWarning } from "./IncomeQueue";
import {
  moveInOrder,
  planTextLines,
  type MonthlyPlan,
  type PlanLine,
} from "../lib/monthlyPlan";
import { blockedText } from "../lib/accountRules";
import { savePlanOrder } from "../lib/planPrefs";
import { formatQuantity, plannedTrade, suggestionText } from "../lib/rebalance";
import type { PlannedTrade } from "../lib/alerts";
import { effectiveMonthLabel } from "../lib/goals";
import { formatMoney } from "../lib/format";
import { AmountInput, Amt, Badge, Card } from "./ui";
import Fold from "./Fold";
import GoalsSettings from "./GoalsSettings";
import { ArrivedMoney, ExtraMoney } from "./RebalancePanel";
import PrivateText from "./PrivateText";

/** The whole plan as planned trades (goal buys, hold-cash lines, glide buys). */
function plannedTrades(plan: MonthlyPlan): PlannedTrade[] {
  const out: PlannedTrade[] = [];
  for (const l of plan.lines) {
    if (l.allocatedHuf < 1) continue;
    const n = l.need;
    if (n.holdCash) {
      out.push({ side: "hold", bucketName: n.name, amountHuf: Math.round(l.allocatedHuf) });
      continue;
    }
    out.push({
      side: "buy",
      bucketName: n.name,
      instrumentKey: n.instrumentKey,
      instrumentName: n.target,
      amountHuf: Math.round(l.trade?.amountHuf ?? l.allocatedHuf),
      quantity: l.trade?.quantity,
      costHuf: l.trade?.costHuf ? Math.round(l.trade.costHuf) : undefined,
      accountLabel: l.venue && l.venue.source !== "none" ? l.venue.label : undefined,
    });
  }
  for (const s of plan.glidePlan?.suggestions ?? []) if (s.status === "ok") out.push(plannedTrade(s));
  return out;
}

function LineRow({
  line,
  first,
  last,
  onMove,
  leftover,
  detailed,
}: {
  line: PlanLine;
  first: boolean;
  last: boolean;
  /** Omitted: the order is fixed here (the leftover split). */
  onMove?: (dir: -1 | 1) => void;
  /** The leftover split: what's still missing is the later months' job, not a shortfall. */
  leftover?: boolean;
  /** Order arrows, kind, fees and the coming account change too. */
  detailed?: boolean;
}) {
  const n = line.need;
  const done = n.needHuf < 1;
  const arrow =
    "rounded p-0.5 text-[var(--color-muted)] hover:bg-[var(--color-surface-2)] disabled:opacity-30";
  return (
    <li className={`rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm ${done ? "opacity-60" : ""}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          {detailed && onMove && (
            <span className="flex flex-col">
              <button className={arrow} disabled={first} onClick={() => onMove(-1)} title="Előrébb a sorrendben">
                <ArrowUp className="h-3 w-3" />
              </button>
              <button className={arrow} disabled={last} onClick={() => onMove(1)} title="Hátrébb a sorrendben">
                <ArrowDown className="h-3 w-3" />
              </button>
            </span>
          )}
          {(detailed || n.ahead) && (
            <Badge tone={n.ahead ? "positive" : n.kind === "savings" ? "warning" : n.kind === "refill" ? "brand" : "neutral"}>
              {n.ahead ? "Előrehozás" : n.kind === "savings" ? "Határidős cél" : n.kind === "refill" ? "Visszapótlás" : "DCA"}
            </Badge>
          )}
          <span className={`truncate font-medium ${n.kind === "savings" || n.kind === "refill" ? "priv" : ""}`}>{n.name}</span>
        </span>
        <span className="tabular-nums">
          {done ? (
            <span className="text-xs text-[var(--color-positive)]">e havi rész teljesítve ✓</span>
          ) : (
            <Amt className="font-medium">{formatMoney(line.allocatedHuf)}</Amt>
          )}
        </span>
      </div>
      {!done && line.blocked && line.venue && (
        <div className="mt-0.5 text-xs text-[var(--color-warning)]">
          Nem vehető — {blockedText(line.venue)}. Állíts be új vételi számlát
          (Beállítások → Vételi számlák); a pénz a sorrendben továbbment.
        </div>
      )}
      {!done && !line.blocked && (
        <div className="mt-0.5 flex flex-wrap justify-between gap-2 text-xs text-[var(--color-muted)]">
          <span>
            {n.holdCash
              ? "Tartsd készpénzben a céldátumig"
              : line.viaGlide
                ? "a célpálya vételeivel együtt"
                : line.trade
                  ? `${n.target} vétel`
                  : n.target}
            {line.venue && line.venue.source !== "none" && (
              <>
                {" → "}
                {line.venue.label}
                {line.venue.pending && (
                  <span className="text-[var(--color-warning)]">
                    {" "}(még nincs a nyilvántartásban — nyisd meg; az első import után ide kötődik)
                  </span>
                )}
              </>
            )}
          </span>
          <span className="tabular-nums">
            {line.trade?.quantity != null && (
              <>
                <Amt>{formatQuantity(line.trade.quantity)} db</Amt>{detailed && " · "}
              </>
            )}
            {detailed && line.trade && (
              <>
                díj ≈ <Amt>{formatMoney(line.trade.costHuf)}</Amt>
                {line.trade.fxCostHuf != null && line.trade.fxCostHuf >= 1 && (
                  <>
                    {" "}+ váltás <Amt>{formatMoney(line.trade.fxCostHuf)}</Amt>
                  </>
                )}
              </>
            )}
          </span>
        </div>
      )}
      {!done && n.holdCash && n.holdReason && (
        <div className="mt-0.5 text-xs text-[var(--color-muted)]">
          Nem vehető, ezért készpénz: {n.holdReason}
        </div>
      )}
      {detailed && line.upcoming && (
        <div className="mt-0.5 text-xs text-[var(--color-muted)]">
          {line.upcoming.from}-tól: {line.upcoming.label}
        </div>
      )}
      {n.openEnded && n.needHuf - line.allocatedHuf >= 1 && (
        <div className="mt-0.5 text-xs text-[var(--color-muted)]">
          A többi a következő hónapokban: <Amt>{formatMoney(n.needHuf - line.allocatedHuf)}</Amt>
        </div>
      )}
      {line.shortHuf >= 1 &&
        (leftover ? (
          <div className="mt-0.5 text-xs text-[var(--color-muted)]">
            A célból még hiányzik: <Amt>{formatMoney(line.shortHuf)}</Amt>
          </div>
        ) : (
          <div className="mt-0.5 text-xs text-[var(--color-negative)]">
            Alul maradt: −<Amt>{formatMoney(line.shortHuf)}</Amt> (kellene{" "}
            <Amt>{formatMoney(n.needHuf)}</Amt>)
          </div>
        ))}
    </li>
  );
}

/**
 * "E havi teendő": this month's saving split across every goal in order —
 * dated goals, DCA goals, then the glide path with whatever is left — and all
 * other money waiting to be placed. Order, fees and transfers show on demand.
 * The goal cards and reminders read the same numbers (see monthlyPlan.ts).
 */
export default function MonthlyPlanPanel() {
  const [amountRaw, setAmountRaw] = useState<string | null>(null);
  const [detailed, setDetailed] = useState(false);
  const override = amountRaw != null ? Number(amountRaw) || 0 : null;
  const { plan, needs, budgetHuf } = useMonthlyPlan(override);
  const { breakdown } = useMonthlyBudget();
  const addReminder = usePortfolio((s) => s.addReminder);
  const reminders = usePortfolio((s) => s.reminders);
  const today = useToday();

  const doneHuf = needs.reduce((s, n) => s + n.doneHuf, plan.glideDoneHuf);
  const monthLabel = effectiveMonthLabel(new Date(`${today}T12:00:00`));
  const title = `Havi terv – ${monthLabel} (${formatMoney(plan.amountHuf)})`;
  const steps = plannedTrades(plan);
  const added = reminders.some((r) => r.title === title);

  return (
    <Card className="p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <CalendarCheck className="h-5 w-5 text-[var(--color-brand)]" />
          E havi teendő
          <InfoTip>
            A havi keret sorrendben oszlik el: előbb a határidős célok e havi része, majd a rendszeres vételek, a maradék a
            célpályán. Ha nem elég, az előrébb álló kap teljesen. Az app semmit nem hajt végre.
          </InfoTip>
        </h2>
        <span className="text-sm text-[var(--color-muted)] tabular-nums">
          {monthLabel}: <Amt className="font-medium text-[var(--color-text)]">{formatMoney(budgetHuf)}</Amt>
          {doneHuf >= 1 && (
            <>
              , ebből kész <Amt>{formatMoney(doneHuf)}</Amt>
            </>
          )}{" "}
          ·{" "}
          <Link to="/forecast" className="text-[var(--color-brand)] hover:underline">
            módosítás
          </Link>
        </span>
      </div>

      {budgetHuf <= 0 && (
        <p className="mb-3 text-sm text-[var(--color-muted)]">
          Nincs felismert havi megtakarítás. Add meg az Előrejelzés oldalon.
        </p>
      )}
      {detailed && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-[var(--color-muted)]">Elosztandó</span>
          <AmountInput
            aria-label="Elosztandó összeg"
            value={String(plan.amountHuf)}
            onValueChange={(raw) => setAmountRaw(raw)}
            className="w-36 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-right tabular-nums"
          />
          <span className="text-[var(--color-muted)]">Ft</span>
          {amountRaw != null && (
            <button className="text-xs text-[var(--color-muted)] underline" onClick={() => setAmountRaw(null)}>
              vissza
            </button>
          )}
        </div>
      )}

      <PlanBody plan={plan} detailed={detailed} onMove={(key, dir) => savePlanOrder(moveInOrder(needs, key, dir))} />
      {breakdown.glideMode === "legacy" && (
        <p className="mt-2 text-xs text-[var(--color-warning)]">
          A célpálya havi összege nincs beállítva, ezért ütközik a többi céllal. Az Arány kártya szerkesztőjében adhatod meg.
        </p>
      )}
      <div className="mt-2 mb-4 flex flex-wrap gap-2">
        {steps.length > 0 && (
          <button
            className="btn-ghost text-xs"
            disabled={added}
            onClick={() =>
              void addReminder({
                severity: "info",
                title,
                detail: planTextLines(plan).join("; ") + ".",
                to: "/goals",
                plan: steps,
              })
            }
            title={
              added
                ? "Ez a terv már a teendők között van"
                : "Az egész terv egy tervezett tranzakcióként a figyelmeztetések közé (szinkron után Telegramon is)"
            }
          >
            <BellPlus className="h-4 w-4" />
            {added ? "Felvéve a teendők közé" : "Rögzítés tervezett tranzakcióként"}
          </button>
        )}
        <button className="btn-ghost text-xs" aria-pressed={detailed} onClick={() => setDetailed((v) => !v)}>
          <ListTree className="h-4 w-4" />
          {detailed ? "Egyszerű nézet" : "Sorrend, díjak, utalások"}
        </button>
      </div>

      <ArrivedMoney />
      <LeftoverSection />
      <div className="mt-4 space-y-3">
        <Fold title="Extra pénz elosztása">
          <ExtraMoney />
        </Fold>
        <Fold title="Rendszeres vételek (DCA)">
          <GoalsSettings />
        </Fold>
      </div>
    </Card>
  );
}

/** The plan's lines, the glide path, the per-account deposits and the shortfall. */
function PlanBody({
  plan,
  onMove,
  capped = true,
  detailed = false,
}: {
  plan: MonthlyPlan;
  onMove?: (key: string, dir: -1 | 1) => void;
  /** The glide path's monthly cap applies (not for the leftover). */
  capped?: boolean;
  detailed?: boolean;
}) {
  const glideSteps = plan.glidePlan?.suggestions.filter((s) => s.status === "ok") ?? [];
  // The leftover shows only what gets money; the Havi terv shows every goal.
  const leftover = !capped;
  const lines = leftover ? plan.lines.filter((l) => l.allocatedHuf >= 1) : plan.lines;
  return (
    <>
    <ul className="space-y-2">
      {lines.map((l, i) => (
        <LineRow
          key={l.need.key}
          line={l}
          first={i === 0}
          last={i === lines.length - 1}
          onMove={onMove && ((dir) => onMove(l.need.key, dir))}
          leftover={leftover}
          detailed={detailed}
        />
      ))}
      {plan.glideHuf < 1 && plan.glideDoneHuf >= 1 && (
        <li className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm opacity-60">
          <span className="font-medium">Célpálya</span>
          <span className="text-xs text-[var(--color-positive)]">e havi rész teljesítve ✓</span>
        </li>
      )}
      {plan.glideHuf >= 1 && (
        <li className="rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <span className="font-medium">Célpálya</span>
              <span className="text-xs text-[var(--color-muted)]">a maradék</span>
            </span>
            <Amt className="font-medium tabular-nums">{formatMoney(plan.glideHuf)}</Amt>
          </div>
          <div className="mt-0.5 text-xs text-[var(--color-muted)]">
            {plan.glidePlan && (
              <>
                {glideSteps.length ? (
                  <PrivateText text={glideSteps.map(suggestionText).join("; ")} amounts />
                ) : (
                  "nincs javasolt vétel"
                )}
                {detailed && glideSteps.some((s) => s.costHuf > 0) && (
                  <>
                    {" "}(díj ≈ <Amt>{formatMoney(glideSteps.reduce((a, s) => a + s.costHuf, 0))}</Amt>)
                  </>
                )}
              </>
            )}
          </div>
          {plan.glidePlan && plan.glidePlan.notes.length > 0 && (
            <ul className="mt-0.5 text-xs text-[var(--color-warning)]">
              {plan.glidePlan.notes.map((n, i) => (
                <li key={i}>• {n}</li>
              ))}
            </ul>
          )}
        </li>
      )}
      {plan.freeHuf >= 1 && (
        <li className="px-3 text-xs text-[var(--color-muted)]">
          Szabad maradék: <Amt>{formatMoney(plan.freeHuf)}</Amt>
        </li>
      )}
    </ul>
    {detailed && plan.deposits.length > 0 && (
      <div className="mt-3 rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm">
        <div className="mb-1 text-xs font-medium text-[var(--color-muted)]">
          Hová utald? (a fenti tételek számlánként, díjjal együtt)
        </div>
        <ul className="space-y-0.5">
          {plan.deposits.map((d) => (
            <li key={d.label} className="flex flex-wrap justify-between gap-2">
              <span>
                {d.label}
                {d.pending && (
                  <span className="text-xs text-[var(--color-warning)]"> — még nincs, nyisd meg</span>
                )}
                {d.items.length > 0 && (
                  <span className="text-xs text-[var(--color-muted)]">
                    {" "}= <PrivateText text={d.items.join(" + ")} />
                  </span>
                )}
              </span>
              <span className="tabular-nums">
                <Amt className="font-medium">{formatMoney(d.totalHuf)}</Amt>
                {d.fxCostHuf >= 1 && (
                  <span className="text-xs text-[var(--color-muted)]">
                    {" "}(ebből váltás <Amt>{formatMoney(d.fxCostHuf)}</Amt>)
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    )}
    {plan.shortHuf >= 1 && !leftover && (
      <p className="mt-2 text-xs text-[var(--color-negative)]">
        Nem elég a pénz minden célra — összesen <Amt>{formatMoney(plan.shortHuf)}</Amt> hiányzik
        (a sorrend szerint a hátsó célok maradtak alul).
      </p>
    )}
    </>
  );
}

/**
 * "Maradt pénz a hónapból?": the closing month's leftover, split like the
 * Havi terv — open goal parts, next month's parts pulled forward, then the
 * glide path with all the rest (see leftover.ts). The Telegram bot's
 * /maradek answers with the same numbers.
 */
function LeftoverSection() {
  const [amountRaw, setAmountRaw] = useState<string | null>(null);
  const offer = useLeftoverOffer();
  const amount = amountRaw != null ? Number(amountRaw) || 0 : (offer?.huf ?? 0);
  const { plan, leftover, budgetHuf } = useLeftoverPlan(amount);
  const settings = useLeftoverSettings();
  const addReminder = usePortfolio((s) => s.addReminder);
  const reminders = usePortfolio((s) => s.reminders);
  const today = useToday();
  const { couponGoals } = useMonthlyBudget();
  const income = useIncomeQueue();
  const recorded = recordedLeftover(reminders, leftover.month);
  const [open, setOpen] = useState(false);
  const month = leftover.month;
  const isPayday = today >= month.payday;
  const status = leftoverStatusLines(leftover, budgetHuf);
  const steps = plannedTrades(plan);
  const title = leftoverTitle(month, amount);

  return (
    <div className="mt-4 rounded-xl border border-[var(--color-border)] px-3 py-2">
      <button
        className="flex w-full items-center justify-between gap-2 text-left text-sm font-semibold"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open || isPayday}
      >
        <span className="flex items-center gap-2">
          <PiggyBank className="h-4 w-4 text-[var(--color-brand)]" />
          Maradt pénz a hónapból? — {month.label}
        </span>
        {recorded ? (
          <Badge tone="positive">rögzítve</Badge>
        ) : (
          <span className="text-xs font-normal text-[var(--color-muted)]">{open || isPayday ? "▲" : "▼"}</span>
        )}
      </button>
      {(open || isPayday) && (
        <div className="mt-2">
          <p className="mb-2 flex items-center gap-1.5 text-xs text-[var(--color-muted)]">
            {offer ? "A PocketPilotból kiszámolva; átírhatod." : "Ha kevesebbet költöttél, írd be, mennyi maradt."}
            <InfoTip>
              Előbb a hónap még hiányzó célrészei kapnak (a fenti terv
              sorrendjében)
              {settings.pullForward &&
                `, majd a ${settings.pullForwardMonths} hónapon belül esedékes határidős célok mindazt megkapják, ami a céldátumig még hiányzik (a későbbi célok csak az e havi részüket)`}
              , a maradék pedig mind a célpályán megy. Ami már teljesült vagy a
              fenti tervben rögzítve van, nem kerül újra elosztásra. A hónap
              fizetésnapja: {month.payday}.
            </InfoTip>
          </p>
          <ul className="mb-2 text-xs text-[var(--color-muted)]">
            {status.map((l) => (
              <li key={l}><PrivateText amounts text={l} /></li>
            ))}
          </ul>
          {recorded && (
            <p className="mb-2 text-xs text-[var(--color-positive)]">
              Erre a hónapra már rögzítettél maradékot: „<PrivateText amounts text={recorded.title} />”.
            </p>
          )}
          {offer && (
            <p className="mb-2 text-xs text-[var(--color-muted)]">
              <PrivateText amounts text={`${month.label}: ${offerText(offer)}`} />
            </p>
          )}
          <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <AmountInput
              value={String(amount)}
              onValueChange={(raw) => setAmountRaw(raw)}
              className="w-36 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-right tabular-nums"
            />
            <span className="text-[var(--color-muted)]">Ft maradt</span>
            {amountRaw != null && (
              <button className="text-xs text-[var(--color-muted)] underline" onClick={() => setAmountRaw(null)}>
                törlés
              </button>
            )}
          </div>
          {(amountRaw != null || amount >= 1) && (
            // Cleared to 0, not to null: that would bring the offered amount back.
            <CouponWarning goals={couponGoals} allocations={income.allocations} onPick={() => setAmountRaw(offer ? "0" : null)} />
          )}
          {amount >= 1 ? (
            <>
              <PlanBody plan={plan} capped={false} />
              {steps.length > 0 && (
                <button
                  className="btn-ghost mt-2 text-xs"
                  disabled={!!recorded}
                  onClick={() =>
                    void addReminder({
                      severity: "info",
                      title,
                      detail: leftoverTextLines(plan).join("; ") + ".",
                      to: "/goals",
                      plan: steps,
                    })
                  }
                  title={
                    recorded
                      ? "Erre a hónapra már van rögzített maradék — előbb töröld a teendők közül"
                      : "A maradék elosztása egy tervezett tranzakcióként a teendők közé (szinkron után a bot is látja)"
                  }
                >
                  <BellPlus className="h-4 w-4" />
                  {recorded ? "Már rögzítve" : "Rögzítés tervezett tranzakcióként"}
                </button>
              )}
            </>
          ) : (
            <p className="text-xs text-[var(--color-muted)]">Adj meg egy összeget a javaslathoz.</p>
          )}
        </div>
      )}
    </div>
  );
}
