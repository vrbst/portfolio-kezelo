import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Plus, Trash2 } from "lucide-react";
import type { ForecastSettings, PlannedExpense, ReinvestTarget } from "../lib/forecast";
import type { ForecastPlan } from "../lib/forecastPlan";
import type { OutlookReturnEstimate } from "../lib/outlookReturns";
import type { ForecastReturnStatus } from "../lib/useEffectiveForecast";
import { formatMoney } from "../lib/format";
import ForecastReturnSource from "./ForecastReturnSource";
import ObligationsEditor from "./ObligationsEditor";
import InfoTip from "./InfoTip";
import { AmountInput, Badge } from "./ui";

const FIELD = "rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1.5 text-sm";

const REINVEST_OPTIONS: { value: ReinvestTarget; label: string }[] = [
  { value: "growth", label: "Növekedési eszközbe (pl. VWCE)" },
  { value: "bond", label: "Új állampapírba" },
  { value: "cash", label: "Készpénzben marad" },
];

/**
 * A "% / év" field over a fraction. While typing it shows the raw text; only a
 * parseable value within the limit is committed, so clearing the field never
 * zeroes the setting.
 */
function PctRow({
  label,
  tip,
  value,
  onCommit,
  min = -Infinity,
  readOnly,
}: {
  label: string;
  tip?: ReactNode;
  value: number;
  onCommit: (fraction: number) => void;
  min?: number;
  readOnly?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="flex flex-1 items-center gap-1.5 text-[var(--color-muted)]">
        {label}
        {tip && <InfoTip>{tip}</InfoTip>}
      </span>
      <input
        type="number"
        step={0.5}
        aria-label={`${label} (% / év)`}
        readOnly={readOnly}
        className={`${FIELD} w-20 text-right tabular-nums ${readOnly ? "opacity-70" : ""}`}
        value={(readOnly ? null : draft) ?? String(+(value * 100).toFixed(1))}
        onChange={(e) => {
          const v = e.target.value;
          setDraft(v);
          const p = Number(v.replace(",", "."));
          if (v.trim() !== "" && Number.isFinite(p) && p >= min) onCommit(p / 100);
        }}
        onBlur={() => setDraft(null)}
      />
      <span className="text-[var(--color-muted)]">%</span>
    </div>
  );
}

function newId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `exp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  }
}

/** Dated one-off expenses; the ones coming from the goals are read-only here. */
function Expenses({
  own,
  derived,
  onChange,
}: {
  own: PlannedExpense[];
  derived: PlannedExpense[];
  onChange: (next: PlannedExpense[]) => void;
}) {
  const [date, setDate] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const huf = Number(amount);
  const valid = !!date && Number.isFinite(huf) && huf > 0;
  function add() {
    if (!valid) return;
    onChange(
      [...own, { id: newId(), date, amountHuf: huf, note: note.trim() || undefined }].sort((a, b) =>
        a.date.localeCompare(b.date),
      ),
    );
    setDate("");
    setAmount("");
    setNote("");
  }
  const row = (e: PlannedExpense, end: ReactNode) => (
    <li key={e.id} className="flex items-center gap-2 text-sm">
      <span className="whitespace-nowrap text-[var(--color-muted)] tabular-nums">{e.date}</span>
      <span className="amt whitespace-nowrap font-medium tabular-nums">{formatMoney(e.amountHuf)}</span>
      {e.note && <span className="priv min-w-0 truncate text-xs text-[var(--color-muted)]">{e.note}</span>}
      <span className="ml-auto">{end}</span>
    </li>
  );
  return (
    <div>
      <h3 className="text-sm font-medium">Tervezett kiadások</h3>
      {own.length + derived.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {own.map((e) =>
            row(
              e,
              <button
                className="text-[var(--color-muted)] hover:text-[var(--color-negative)]"
                onClick={() => onChange(own.filter((x) => x.id !== e.id))}
                title="Törlés"
                aria-label="Kiadás törlése"
              >
                <Trash2 className="h-4 w-4" />
              </button>,
            ),
          )}
          {derived.map((e) => row(e, <Badge tone="brand">cél</Badge>))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <input type="date" aria-label="Kiadás napja" className={FIELD} value={date} onChange={(e) => setDate(e.target.value)} />
        <AmountInput
          placeholder="Összeg (Ft)"
          aria-label="Kiadás összege"
          className={`${FIELD} w-28 text-right tabular-nums`}
          value={amount}
          onValueChange={setAmount}
        />
        <input
          type="text"
          placeholder="Megjegyzés"
          aria-label="Kiadás megjegyzése"
          className={`${FIELD} min-w-0 flex-1`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <button className="btn-ghost" onClick={add} disabled={!valid} aria-label="Kiadás hozzáadása">
          <Plus className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

/** Everything the forecast assumes, in one folded place. */
export default function ForecastAssumptions({
  settings,
  effective,
  estimate,
  status,
  plan,
  goalExpenses,
  cashflowHint,
  onChange,
}: {
  settings: ForecastSettings;
  effective: ForecastSettings;
  estimate: OutlookReturnEstimate | null;
  status: ForecastReturnStatus;
  plan: ForecastPlan | undefined;
  goalExpenses: PlannedExpense[];
  cashflowHint: { amount: number; months: number } | null;
  onChange: (patch: Partial<ForecastSettings>) => void;
}) {
  const derived = status === "ready";
  const w = settings.withdrawal;
  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-2">
      <div className="space-y-2">
        <h3 className="text-sm font-medium">Hozam és infláció</h3>
        <PctRow
          key={settings.returnSource}
          label="Várható hozam"
          tip="A részvények, ETF-ek és kripto átlagos évi növekedése. A meglévő kötvényeid a saját ismert kamatukkal számolnak."
          value={effective.annualReturn.real}
          readOnly={derived}
          onCommit={(real) =>
            onChange({
              // The two outer numbers only matter to the outlook estimate: keep their distance.
              annualReturn: {
                pess: settings.annualReturn.pess + real - settings.annualReturn.real,
                real,
                opt: settings.annualReturn.opt + real - settings.annualReturn.real,
              },
            })
          }
        />
        <PctRow
          key={`${settings.returnSource}-sigma`}
          label="Ingadozás (szórás)"
          tip="Ebből lesz a valószínű sáv. Világ-részvényindexnél 15% körül szokásos."
          value={effective.mcSigma}
          min={0}
          readOnly={derived}
          onCommit={(mcSigma) => onChange({ mcSigma })}
        />
        <PctRow
          label="Később vett állampapír kamata"
          value={settings.reinvestBondRate}
          min={0}
          onCommit={(reinvestBondRate) => onChange({ reinvestBondRate })}
        />
        <PctRow label="Infláció" value={settings.inflationPct} min={0} onCommit={(inflationPct) => onChange({ inflationPct })} />
        <ForecastReturnSource
          mode={settings.returnSource}
          status={status}
          estimate={estimate}
          onChange={(returnSource) => onChange({ returnSource })}
        />
        <p className="pt-1 text-xs text-[var(--color-muted)]">
          {plan ? (
            <>
              A beérkező pénz a <Link to="/goals" className="underline">célpályád</Link> szerint oszlik el, a lejáró kötvények
              is. Adót nem von le.
            </>
          ) : (
            "Adót nem von le."
          )}
        </p>
        {!plan && (
          <label className="flex flex-wrap items-center gap-2 text-sm">
            <span className="flex-1 text-[var(--color-muted)]">Kamat és lejáró kötvény hova megy</span>
            <select
              className={FIELD}
              value={settings.reinvestTarget}
              onChange={(e) => onChange({ reinvestTarget: e.target.value as ReinvestTarget })}
            >
              {REINVEST_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Havi megtakarítás</h3>
        <PctRow
          label="Emelés az infláción felül"
          tip="A havi összeg az inflációval magától nő. Itt azt add meg, ha ennél is többet tennél félre évről évre."
          value={settings.savingGrowth}
          min={-50}
          onCommit={(savingGrowth) => onChange({ savingGrowth })}
        />
        {cashflowHint && (
          <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="cashflow-hint">
            <span className="flex-1 text-[var(--color-muted)]">
              A <Link to="/cashflow" className="underline">Pénzáramlás</Link> szerint marad ({cashflowHint.months} lezárt hónap)
            </span>
            {cashflowHint.amount > 0 ? (
              <>
                <span className="amt tabular-nums">{formatMoney(cashflowHint.amount)}</span>
                {settings.monthlySavingOverride === cashflowHint.amount ? (
                  <span className="text-xs text-[var(--color-muted)]">átvéve</span>
                ) : (
                  <button className="btn-ghost" onClick={() => onChange({ monthlySavingOverride: cashflowHint.amount })}>
                    Átveszem
                  </button>
                )}
              </>
            ) : (
              <span>nincs szabad keret</span>
            )}
          </div>
        )}
        <ObligationsEditor value={settings.obligations} onChange={(obligations) => onChange({ obligations })} />
      </div>

      <Expenses own={settings.expenses} derived={goalExpenses} onChange={(expenses) => onChange({ expenses })} />

      <div>
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <input
            type="checkbox"
            checked={w.enabled}
            onChange={(e) => onChange({ withdrawal: { ...w, enabled: e.target.checked } })}
          />
          Rendszeres kivét
          <InfoTip>Ettől a hónaptól havonta ennyit veszel ki, a félretétel pedig megszűnik. Az összeg az inflációval nő.</InfoTip>
        </label>
        {w.enabled && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <input
              type="month"
              aria-label="Kivét kezdete"
              className={FIELD}
              value={w.start}
              onChange={(e) => onChange({ withdrawal: { ...w, start: e.target.value } })}
            />
            <AmountInput
              placeholder="Havi összeg"
              aria-label="Kivét havi összege"
              className={`${FIELD} w-32 text-right tabular-nums`}
              value={w.monthlyHuf ? String(w.monthlyHuf) : ""}
              onValueChange={(d) => onChange({ withdrawal: { ...w, monthlyHuf: d ? Number(d) : 0 } })}
            />
            <span className="text-[var(--color-muted)]">Ft / hó</span>
          </div>
        )}
      </div>
    </div>
  );
}
