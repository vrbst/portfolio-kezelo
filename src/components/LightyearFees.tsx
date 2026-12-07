import { useState } from "react";
import { Amt } from "./ui";
import { usePortfolio } from "../lib/store";
import { buildFxHistory, histFxRate } from "../lib/portfolio";
import { collectFees, feeReport, feeYears } from "../lib/fees";
import { txDay } from "../lib/day";
import { formatMoney } from "../lib/format";
import type { RemoteLightyearFile } from "../lib/lightyearRemote";
import type { Currency } from "../lib/model";

/** What Lightyear charged this year, from the connector's activities (the conversion fee hides in the cost otherwise). */
export function LightyearFees({ file }: { file: RemoteLightyearFile }) {
  const transactions = usePortfolio((s) => s.transactions);
  const fx = usePortfolio((s) => s.fx);
  const entries = collectFees(file);
  const years = feeYears(entries);
  const [picked, setPicked] = useState<number | undefined>();
  const year = picked ?? years[0];
  if (!entries.length || year === undefined) return null;
  const history = buildFxHistory(transactions);
  const report = feeReport(entries, year, (ccy, at) => histFxRate(history, ccy as Currency, txDay(at), fx));
  return (
    <div className="mt-5 rounded-xl border border-[var(--color-border)] p-4">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="font-medium">Díjak</h3>
        <select className="input" value={year} onChange={(e) => setPicked(Number(e.target.value))}>
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        <span className="ml-auto text-lg font-semibold">
          <Amt>{formatMoney(report.totalHuf, "HUF")}</Amt>
        </span>
      </div>
      <ul className="space-y-1 text-sm">
        {report.byKind.map((k) => (
          <li key={k.kind} className="flex justify-between gap-3">
            <span>
              {k.label} <span className="text-[var(--color-muted)]">({k.count} db)</span>
            </span>
            <Amt>{formatMoney(k.huf, "HUF")}</Amt>
          </li>
        ))}
      </ul>
    </div>
  );
}
