import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { cashflowSuggestion } from "../lib/cashflow";
import {
  useCashflowSettings,
  useEffectiveCashflow,
  useGlideVersions,
  useMonthlyBudget,
  usePortfolio,
  usePortfolioSummary,
  useRefills,
  useValueSeries,
} from "../lib/store";
import {
  assumptionsFrom,
  deflateResult,
  detectRecurringSavings,
  heldInstruments,
  inflationFactor,
  loadForecastSettings,
  loadForecastSnapshots,
  medianEndValue,
  monthsUntil,
  probAtLeast,
  projectMonteCarlo,
  recordForecastSnapshot,
  requiredMonthlySaving,
  saveForecastSettings,
  snapshotReady,
  storedRefillExpenses,
  type ForecastSettings,
} from "../lib/forecast";
import { planFromGlide } from "../lib/forecastPlan";
import { latestConfig } from "../lib/glidePath";
import { PREFS_EVENT } from "../lib/prefs";
import { useEffectiveForecast } from "../lib/useEffectiveForecast";
import { loadActiveSavingsGoals, savingsGoalExpenses } from "../lib/savings";
import { formatMoney } from "../lib/format";
import { todayLocal, txDay } from "../lib/day";
import ForecastAssumptions from "../components/ForecastAssumptions";
import ForecastChart, { type HistoryPoint } from "../components/ForecastChart";
import ForecastTrackRecord from "../components/ForecastTrackRecord";
import Fold from "../components/Fold";
import InfoTip from "../components/InfoTip";
import { AmountInput, Amt, Card, EmptyState, PageHeader } from "../components/ui";

const YEAR_MS = 365.25 * 24 * 3600 * 1000;
const FIELD = "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm";
const MONTH_NAMES = [
  "január", "február", "március", "április", "május", "június",
  "július", "augusztus", "szeptember", "október", "november", "december",
];

/** "2036-09" → "2036. szeptember" */
const monthName = (key: string) => `${key.slice(0, 4)}. ${MONTH_NAMES[+key.slice(5, 7) - 1]}`;

/** A forecast is not precise to the forint: whole millions, one decimal below ten. */
const millions = (huf: number) =>
  `${(huf / 1e6).toLocaleString("hu-HU", { maximumFractionDigits: Math.abs(huf) < 10e6 ? 1 : 0 })} M Ft`;

/** YYYY-MM, `years` from this month. */
const monthIn = (years: number) => {
  const today = todayLocal();
  return `${+today.slice(0, 4) + years}${today.slice(4, 7)}`;
};

/** The stored settings, saved on a real edit only (a mount or a sync pull must not look like a newer edit). */
function useForecastSettings() {
  const [settings, setSettings] = useState<ForecastSettings>(loadForecastSettings);
  const skipPersist = useRef(true);
  useEffect(() => {
    if (skipPersist.current) {
      skipPersist.current = false;
      return;
    }
    saveForecastSettings(settings);
  }, [settings]);
  useEffect(() => {
    const onPrefs = (e: Event) => {
      if ((e as CustomEvent<{ source?: string }>).detail?.source !== "remote") return;
      skipPersist.current = true;
      setSettings(loadForecastSettings());
    };
    window.addEventListener(PREFS_EVENT, onPrefs);
    return () => window.removeEventListener(PREFS_EVENT, onPrefs);
  }, []);
  return [settings, (patch: Partial<ForecastSettings>) => setSettings((s) => ({ ...s, ...patch }))] as const;
}

/** A pref that is re-read on every pref change. */
function usePref<T>(load: () => T): T {
  const [value, setValue] = useState(load);
  useEffect(() => {
    const on = () => setValue(load());
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, [load]);
  return value;
}

/**
 * One question, one answer: how much there will be on a chosen date, in
 * today's forint, and how likely the target is. Three inputs drive it; the
 * assumptions and the record of earlier forecasts are folded away.
 */
export default function Forecast() {
  const summary = usePortfolioSummary();
  const transactions = usePortfolio((s) => s.transactions);
  const fx = usePortfolio((s) => s.fx);
  const pricesSettled = usePortfolio((s) => s.pricesSettled);
  const [settings, update] = useForecastSettings();

  // Typing stays quick: the simulation follows a moment later.
  const calm = useDeferredValue(settings);
  const { effective, estimate, status } = useEffectiveForecast(calm);

  const detected = useMemo(() => detectRecurringSavings(transactions, fx), [transactions, fx]);
  const cashflowMonths = useEffectiveCashflow();
  const cashflowSettings = useCashflowSettings();
  const cashflowHint = useMemo(
    () => cashflowSuggestion(cashflowMonths, cashflowSettings),
    [cashflowMonths, cashflowSettings],
  );

  // Dated money leaving: own entries, the medium-term goals, planned withdrawals.
  const savingsGoals = usePref(loadActiveSavingsGoals);
  const { savings } = useMonthlyBudget();
  const refills = useRefills();
  const derivedExpenses = useMemo(
    () => [
      ...savingsGoalExpenses(savingsGoals, savings),
      ...(refills.length ? storedRefillExpenses(summary, transactions) : []),
    ],
    [savingsGoals, savings, refills, summary, transactions],
  );
  const expenses = useMemo(() => [...calm.expenses, ...derivedExpenses], [calm.expenses, derivedExpenses]);

  const versions = useGlideVersions();
  const plan = useMemo(() => planFromGlide(latestConfig(versions), heldInstruments(summary)), [versions, summary]);
  const assumptions = useMemo(
    () => assumptionsFrom(effective, calm.monthlySavingOverride ?? detected.monthlyHuf, plan),
    [effective, calm.monthlySavingOverride, detected, plan],
  );

  const inflation = effective.inflationPct;
  const sigma = effective.mcSigma;
  const result = useMemo(
    () => deflateResult(projectMonteCarlo(summary, assumptions, expenses, { sigma }), inflation),
    [summary, assumptions, expenses, sigma, inflation],
  );
  const months = assumptions.months;
  const end = result.points[months];
  const then = inflationFactor(inflation, months);
  const targetHuf = calm.targetHuf ?? 0;
  const chance = targetHuf > 0 ? probAtLeast(result, months, targetHuf) : null;
  const required = useMemo(() => {
    if (targetHuf <= 0) return null;
    const nominalTarget = targetHuf * inflationFactor(inflation, months);
    return requiredMonthlySaving(
      (monthlySavingHuf) => medianEndValue(summary, { ...assumptions, monthlySavingHuf }, expenses, { sigma }),
      nominalTarget,
    );
  }, [targetHuf, inflation, months, summary, assumptions, expenses, sigma]);

  // The past leading into the forecast, a forint of the past raised to today's.
  const valueSeries = useValueSeries();
  const startTs = result.points[0]?.ts;
  const history = useMemo<HistoryPoint[]>(() => {
    if (startTs == null) return [];
    const from = new Date(startTs);
    from.setMonth(from.getMonth() - Math.max(12, Math.round(months / 4)));
    const byMonth = new Map<string, HistoryPoint>();
    for (const p of valueSeries) {
      const [y, m, d] = txDay(p.date).split("-").map(Number);
      const ts = new Date(y, m - 1, d).getTime();
      if (ts < from.getTime() || ts >= startTs) continue;
      byMonth.set(`${y}-${m}`, { ts, actual: p.value * Math.pow(1 + inflation, (startTs - ts) / YEAR_MS) });
    }
    return [...byMonth.values()];
  }, [valueSeries, startTs, months, inflation]);

  const hasData = transactions.length > 0 && summary.totalValueHuf > 0;

  // Once a month the nominal forecast is stored, to be compared with reality
  // later. Not while the returns or the prices are still loading: a wrong
  // snapshot would stay for the whole month.
  const snapshots = usePref(loadForecastSnapshots);
  const month = todayLocal().slice(0, 7);
  useEffect(() => {
    if (!hasData || status === "loading" || status === "missing") return;
    if (!snapshotReady(summary, pricesSettled)) return;
    if (snapshots.some((s) => s.month === month && !s.dropped)) return;
    const nominal = projectMonteCarlo(summary, { ...assumptions, months: 24 }, expenses, { sigma });
    recordForecastSnapshot(nominal, { summary, pricesSettled });
  }, [hasData, status, pricesSettled, summary, assumptions, expenses, sigma, snapshots, month]);

  const [savingDraft, setSavingDraft] = useState<string | null>(null);

  if (!hasData) {
    return (
      <div>
        <PageHeader title="Előrejelzés" />
        <EmptyState
          title="Még nincs mit előrevetíteni"
          description="Importáld a kivonataidat, és megbecsüljük, mennyi lesz a vagyonod."
          action={
            <Link to="/import" className="btn-primary mt-2">
              Importálás indítása
            </Link>
          }
        />
      </div>
    );
  }

  const saving = settings.monthlySavingOverride ?? detected.monthlyHuf;
  const dateMissing = !(monthsUntil(settings.targetMonth) > 0);
  const shownMonth = dateMissing ? end.month : settings.targetMonth;
  const shortMonth = result.shortfall.real ?? result.shortfall.pess;

  return (
    <div>
      <PageHeader
        title="Előrejelzés"
        info="Ezer lehetséges jövőt számol végig a mostani vagyonodból, a kötvényeid ismert kamatából és a havi megtakarításodból, a célpályád szerint. Minden összeg mai forintban értendő. Becslés, nem ígéret."
      />

      <Card className="mt-4 p-5">
        <div data-testid="forecast-answer">
          <p className="text-sm text-[var(--color-muted)]">{monthName(end.month)}, mai pénzben</p>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-3">
            <span className="text-3xl font-semibold tabular-nums">
              kb. <Amt>{millions(end.real)}</Amt>
            </span>
            <span className="flex items-center gap-1.5 text-sm text-[var(--color-muted)] tabular-nums">
              valószínűleg <Amt>{`${millions(end.pess)} – ${millions(end.opt)}`}</Amt>
              <InfoTip>10 lehetséges jövőből 8 ebbe a sávba esik; egy alá, egy fölé.</InfoTip>
            </span>
          </p>
          {inflation > 0 && (
            <p data-testid="forecast-nominal" className="mt-1 flex items-center gap-1.5 text-sm text-[var(--color-muted)] tabular-nums">
              <span>
                Akkori forintban kb. <Amt>{millions(end.real * then)}</Amt>
              </span>
              <InfoTip>
                Ennyi forint lenne akkor a számláidon. Az évi {(inflation * 100).toLocaleString("hu-HU", { maximumFractionDigits: 1 })}% infláció
                miatt ez annyit ér, mint ma a fenti összeg.
              </InfoTip>
            </p>
          )}
          {chance != null && (
            <p className="mt-2 text-sm">
              A <Amt>{millions(targetHuf)}</Amt> esélye <strong>kb. {Math.round(chance * 100)}%</strong>.{" "}
              {required == null ? (
                "Havi megtakarítással ez nem érhető el."
              ) : required <= assumptions.monthlySavingHuf ? (
                <span className="text-[var(--color-positive)]">A mostani havi összeggel jó úton vagy.</span>
              ) : (
                <>
                  Fele-fele esélyhez havi <Amt className="font-semibold">{formatMoney(required)}</Amt> kellene.
                </>
              )}
            </p>
          )}
        </div>

        <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
            <span className="flex items-center gap-1.5">
              Havi megtakarítás (Ft)
              <InfoTip>
                {settings.monthlySavingOverride != null
                  ? "Kézzel megadott összeg; ez a Célok oldal havi kerete is. A ↺ visszaállítja a befizetéseidből felismert értéket."
                  : `Az utolsó ${detected.monthsUsed} lezárt hónap átlagos nettó befizetése, az egyszeri nagy tételek nélkül. Ez a Célok oldal havi kerete is.`}
              </InfoTip>
            </span>
            <span className="flex items-center gap-1">
              <AmountInput
                aria-label="Havi megtakarítás"
                className={`${FIELD} w-full text-right tabular-nums text-[var(--color-text)]`}
                value={savingDraft ?? String(Math.round(saving))}
                onValueChange={(digits) => {
                  setSavingDraft(digits);
                  if (digits !== "") update({ monthlySavingOverride: Number(digits) });
                }}
                onBlur={() => setSavingDraft(null)}
              />
              {settings.monthlySavingOverride != null && (
                <button
                  className="btn-ghost"
                  title="Vissza a felismert értékhez"
                  onClick={() => update({ monthlySavingOverride: null })}
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              )}
            </span>
          </div>
          <div className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
            <span>Mikor?</span>
            <input
              type="month"
              aria-label="Mikor?"
              min={todayLocal().slice(0, 7)}
              className={`${FIELD} text-[var(--color-text)]`}
              value={shownMonth}
              onChange={(e) => update({ targetMonth: e.target.value })}
            />
            <span className="flex gap-1">
              {[5, 10, 20, 30].map((y) => (
                <button
                  key={y}
                  type="button"
                  aria-pressed={shownMonth === monthIn(y)}
                  className={`rounded-md px-2 py-0.5 ${shownMonth === monthIn(y) ? "bg-[var(--color-brand)]/20 text-[var(--color-text)]" : "hover:text-[var(--color-text)]"}`}
                  onClick={() => update({ targetMonth: monthIn(y) })}
                >
                  {y} év
                </button>
              ))}
            </span>
          </div>
          <div className="flex flex-col gap-1 text-xs text-[var(--color-muted)]">
            <span>Célösszeg, mai Ft (elhagyható)</span>
            <AmountInput
              aria-label="Célösszeg"
              className={`${FIELD} text-right tabular-nums text-[var(--color-text)]`}
              value={settings.targetHuf ? String(settings.targetHuf) : ""}
              onValueChange={(digits) => update({ targetHuf: digits ? Number(digits) : null })}
            />
          </div>
        </div>

        {shortMonth && (
          <p className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 p-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-warning)]" />
            {monthName(shortMonth)} körül elfogyhat a kötvényeken kívüli pénzed (az esetek{" "}
            {Math.round((result.shortfallProb ?? 0) * 100)}%-ában).
          </p>
        )}

        <div className="mt-5">
          <ForecastChart points={result.points} history={history} events={result.events} targetHuf={targetHuf || null} inflation={inflation} />
        </div>
      </Card>

      <div className="mt-4 space-y-4">
        <Fold
          card
          title="Feltevések"
          hint={
            <span className="tabular-nums">
              hozam {(effective.annualReturn.real * 100).toLocaleString("hu-HU", { maximumFractionDigits: 1 })}% · infláció{" "}
              {(inflation * 100).toLocaleString("hu-HU", { maximumFractionDigits: 1 })}%
            </span>
          }
        >
          <ForecastAssumptions
            settings={settings}
            effective={{ ...settings, annualReturn: effective.annualReturn, mcSigma: effective.mcSigma }}
            estimate={estimate}
            status={status}
            plan={plan}
            goalExpenses={derivedExpenses}
            cashflowHint={cashflowHint ?? null}
            onChange={update}
          />
        </Fold>
        <Fold card title="Bejött eddig?">
          <ForecastTrackRecord snapshots={snapshots} month={month} valueHuf={summary.totalValueHuf} />
        </Fold>
      </div>
    </div>
  );
}
