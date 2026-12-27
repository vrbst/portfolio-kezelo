import { useMemo, useState } from "react";
import { Trash2 } from "lucide-react";
import { dropForecastSnapshot, outOfBand, usableForecastSnapshots, type ForecastSnapshot } from "../lib/forecast";
import { formatDate, formatMoney } from "../lib/format";
import { Amt, Badge } from "./ui";

const monthText = (m: string) => `${m.slice(0, 4)}. ${m.slice(5, 7)}.`;

/** What the forecasts saved in earlier months expected for now, against the actual value (nominal). */
export default function ForecastTrackRecord({
  snapshots,
  month,
  valueHuf,
}: {
  snapshots: ForecastSnapshot[];
  /** The running month (YYYY-MM). */
  month: string;
  valueHuf: number;
}) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const usable = useMemo(() => usableForecastSnapshots(snapshots), [snapshots]);
  const current = usable.find((s) => s.month === month);
  const rows = usable
    .filter((s) => s.month < month)
    .flatMap((s) => {
      const p = s.points.find((x) => x[0] === month);
      return p ? [{ month: s.month, pess: p[1], real: p[2], opt: p[3] }] : [];
    })
    .reverse()
    .slice(0, 6);

  const drop = (m: string, label: string) =>
    confirm === m ? (
      <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs">
        <button
          type="button"
          className="rounded px-1.5 py-0.5 text-[var(--color-negative)]"
          onClick={() => {
            setFailed(!dropForecastSnapshot(m));
            setConfirm(null);
          }}
        >
          Törlés
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 text-[var(--color-muted)]" onClick={() => setConfirm(null)}>
          Mégse
        </button>
      </span>
    ) : (
      <button
        type="button"
        title="Hibás mentés törlése"
        aria-label={label}
        className="rounded p-1 text-[var(--color-muted)] hover:text-[var(--color-negative)]"
        onClick={() => setConfirm(m)}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    );

  return (
    <div className="text-sm">
      {rows.length === 0 ? (
        <p className="text-[var(--color-muted)]">Jövő hónaptól itt látod, mennyire jött be az előrejelzés.</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r) => {
            const diff = valueHuf - r.real;
            return (
              <li key={r.month} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
                <span className="text-[var(--color-muted)]">{monthText(r.month)}</span>
                <span>
                  mára várt <Amt>{formatMoney(r.real)}</Amt>
                </span>
                <span className={diff >= 0 ? "text-[var(--color-positive)]" : "text-[var(--color-negative)]"}>
                  {diff >= 0 ? "+" : ""}
                  <Amt>{formatMoney(diff)}</Amt>
                </span>
                {outOfBand(valueHuf, r) && <Badge tone="warning">sávon kívül</Badge>}
                <span className="ml-auto">{drop(r.month, `A(z) ${monthText(r.month)} mentés törlése`)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {current && (
        <p className="mt-3 flex flex-wrap items-center gap-x-1.5 text-xs text-[var(--color-muted)]">
          E havi mentés: {formatDate(current.createdAt)}, <Amt>{formatMoney(current.startValueHuf)}</Amt>
          {drop(current.month, "Az e havi mentés törlése és újrakészítése")}
        </p>
      )}
      {failed && (
        <p className="mt-2 text-xs text-[var(--color-negative)]" role="alert">
          A mentést nem sikerült törölni (a böngésző tárhelye nem írható).
        </p>
      )}
    </div>
  );
}
