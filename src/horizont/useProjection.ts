import { useEffect, useState } from "react";
import { inflationFactor, probAtLeast, projectFromSettings, type ForecastPayout, type ForecastPoint } from "../lib/forecast";
import { useOutlookFile } from "../lib/outlookStore";
import { savingsGoalExpenses } from "../lib/savings";
import { useGlideVersions, useMonthlyBudget, usePortfolio, usePortfolioSummary, useRefills, useSavingsGoals } from "../lib/store";

export interface Projection {
  points: ForecastPoint[];
  payouts: ForecastPayout[];
  end: ForecastPoint;
  /** The middle value at the end in that day's own forint; null without inflation. */
  endNominal: number | null;
  /** Annual inflation the points were deflated with (fraction). */
  inflation: number;
  /** Target in today's forint (0: none set) and its chance (0..1). */
  targetHuf: number;
  chance: number | null;
}

/**
 * The app's one forecast (projectFromSettings, the same call the bot makes),
 * computed when the browser is idle: a thousand simulated futures take long
 * enough to break an animation. `ready` false: wait, the inputs are still moving.
 */
export function useProjection(ready: boolean): Projection | null {
  const summary = usePortfolioSummary();
  const transactions = usePortfolio((s) => s.transactions);
  const fx = usePortfolio((s) => s.fx);
  const outlook = useOutlookFile();
  const goals = useSavingsGoals();
  const { savings } = useMonthlyBudget();
  // Read from storage by the calculation itself: they only trigger it here.
  const refills = useRefills();
  const glide = useGlideVersions();
  const [out, setOut] = useState<Projection | null>(null);

  useEffect(() => {
    if (!ready || outlook === undefined || !transactions.length || !(summary.totalValueHuf > 0)) return;
    const run = () => {
      const { settings, assumptions, result } = projectFromSettings(
        summary,
        transactions,
        fx,
        savingsGoalExpenses(goals, savings),
        {},
        new Date(),
        outlook,
      );
      const targetHuf = settings.targetHuf ?? 0;
      const end = result.points[assumptions.months];
      setOut({
        points: result.points,
        payouts: result.payouts,
        end,
        endNominal: settings.inflationPct > 0 ? end.real * inflationFactor(settings.inflationPct, assumptions.months) : null,
        inflation: settings.inflationPct,
        targetHuf,
        chance: targetHuf > 0 ? probAtLeast(result, assumptions.months, targetHuf) : null,
      });
    };
    // Safari has no requestIdleCallback.
    if (!("requestIdleCallback" in window)) {
      const id = setTimeout(run, 1500);
      return () => clearTimeout(id);
    }
    const id = requestIdleCallback(run, { timeout: 4000 });
    return () => cancelIdleCallback(id);
  }, [ready, summary, transactions, fx, outlook, goals, savings, refills, glide]);

  return out;
}
