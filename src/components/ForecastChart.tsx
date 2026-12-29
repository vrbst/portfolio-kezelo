import { useMemo } from "react";
import {
  ComposedChart,
  Area,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  ReferenceLine,
  ReferenceDot,
} from "recharts";
import {
  EVENT_COLORS,
  inflationFactor,
  type ForecastEvent,
  type ForecastPoint,
} from "../lib/forecast";
import { formatMoney, formatCompact } from "../lib/format";
import { usePortfolio } from "../lib/store";
import { CHART } from "../lib/skin";

const MASK = "•••";

const tooltipStyle = {
  background: "var(--color-surface)",
  border: "1px solid var(--color-border)",
  borderRadius: 12,
  color: "var(--color-text)",
} as const;

/** A past month-end value, already in today's forint. */
export interface HistoryPoint {
  ts: number;
  actual: number;
}

function formatYear(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("hu-HU", {
    year: "numeric",
    month: "short",
  }).format(d);
}

/** Year-start timestamps across the series, thinned to at most `maxLabels`. */
function yearTicks(tss: number[], maxLabels = 8): number[] {
  const ticks: number[] = [];
  let lastYear = -1;
  for (const ts of tss) {
    const y = new Date(ts).getFullYear();
    if (y !== lastYear) {
      ticks.push(ts);
      lastYear = y;
    }
  }
  const step = Math.max(1, Math.ceil(ticks.length / maxLabels));
  return ticks.filter((_, i) => i % step === 0);
}

interface Row {
  ts: number;
  actual?: number;
  real?: number;
  band?: [number, number];
  /** The middle value in that month's own forint. */
  nominal?: number;
  events?: ForecastEvent[];
}

/**
 * The forecast in one picture: the past value running into the middle line,
 * the likely band around it and the target as a horizontal line. A thin dashed
 * line carries the same middle value in each month's own forint. Dated events
 * sit as dots on the line, named in the tooltip. Amounts are masked in
 * privacy mode.
 */
export default function ForecastChart({
  points,
  history = [],
  events = [],
  targetHuf,
  inflation = 0,
}: {
  points: ForecastPoint[];
  history?: HistoryPoint[];
  events?: ForecastEvent[];
  targetHuf?: number | null;
  /** Annual inflation the points were deflated with (fraction). */
  inflation?: number;
}) {
  const privacy = usePortfolio((s) => s.privacy);
  const fmt = (v: number) => (privacy ? MASK : formatMoney(v));

  const { data, dots } = useMemo(() => {
    const byMonth = new Map<string, ForecastEvent[]>();
    for (const e of events) byMonth.set(e.month, [...(byMonth.get(e.month) ?? []), e]);
    const rows: Row[] = history.map((h) => ({ ts: h.ts, actual: h.actual }));
    const dots: { ts: number; y: number; color: string }[] = [];
    points.forEach((p, i) => {
      const evs = byMonth.get(p.month);
      rows.push({
        ts: p.ts,
        real: p.real,
        band: [p.pess, p.opt],
        ...(inflation > 0 ? { nominal: p.real * inflationFactor(inflation, i) } : {}),
        events: evs,
        // Joins the past line to the start of the forecast.
        ...(i === 0 && history.length ? { actual: p.real } : {}),
      });
      if (evs) dots.push({ ts: p.ts, y: p.real, color: EVENT_COLORS[evs[0].kind] });
    });
    return { data: rows.sort((a, b) => a.ts - b.ts), dots };
  }, [points, history, events, inflation]);

  const min = data[0]?.ts ?? 0;
  const max = data[data.length - 1]?.ts ?? 0;
  const now = points[0]?.ts;

  return (
    <>
      <div className="h-72 w-full" data-testid="forecast-chart">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
            <CartesianGrid stroke={CHART.grid} vertical={false} />
            <XAxis
              dataKey="ts"
              type="number"
              domain={[min, max]}
              ticks={yearTicks(data.map((d) => d.ts))}
              tickFormatter={formatYear}
              tick={{ fill: CHART.axis, fontSize: 12 }}
              stroke={CHART.grid}
            />
            <YAxis
              tickFormatter={(v) => (privacy ? MASK : formatCompact(v))}
              tick={{ fill: CHART.axis, fontSize: 12 }}
              stroke={CHART.grid}
              width={52}
            />
            <Tooltip
              content={({ active, payload }) => {
                const row = payload?.[0]?.payload as Row | undefined;
                if (!active || !row) return null;
                return (
                  <div style={tooltipStyle} className="px-3 py-2 text-xs">
                    <div className="mb-1 font-medium">{formatYear(row.ts)}</div>
                    {row.real == null ? (
                      <div>Tényleges: {fmt(row.actual!)}</div>
                    ) : (
                      <>
                        <div className="font-semibold">Középérték: {fmt(row.real)}</div>
                        {row.band && (
                          <div className="text-[var(--color-chart-axis)]">
                            Valószínű sáv: {fmt(row.band[0])} – {fmt(row.band[1])}
                          </div>
                        )}
                        {row.nominal != null && row.nominal !== row.real && (
                          <div className="text-[var(--color-chart-axis)]">Akkori forintban: {fmt(row.nominal)}</div>
                        )}
                      </>
                    )}
                    {row.events?.map((e, i) => (
                      <div key={i} className="mt-1 flex items-center gap-1.5" style={{ color: EVENT_COLORS[e.kind] }}>
                        <span className="inline-block h-2 w-2 rounded-full" style={{ background: EVENT_COLORS[e.kind] }} />
                        <span className="priv">{e.label}</span>
                      </div>
                    ))}
                  </div>
                );
              }}
            />
            <Area
              type="monotone"
              dataKey="band"
              stroke="none"
              fill={CHART.brand}
              fillOpacity={0.16}
              dot={false}
              activeDot={false}
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="actual"
              connectNulls
              stroke={CHART.text}
              strokeOpacity={0.7}
              strokeWidth={1.5}
              dot={false}
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="nominal"
              stroke={CHART.text}
              strokeOpacity={0.75}
              strokeWidth={1.5}
              strokeDasharray="5 4"
              dot={false}
              isAnimationActive={false}
              className="forecast-nominal-line"
            />
            <Line type="monotone" dataKey="real" stroke={CHART.brand} strokeWidth={2.5} dot={false} isAnimationActive={false} />
            {targetHuf ? (
              <ReferenceLine
                y={targetHuf}
                stroke={CHART.highlight}
                strokeDasharray="6 4"
                ifOverflow="extendDomain"
                label={{ value: inflation > 0 ? "cél, mai pénzben" : "cél", position: "insideTopLeft", fill: CHART.highlight, fontSize: 12 }}
              />
            ) : null}
            {history.length > 0 && now != null && (
              <ReferenceLine
                x={now}
                stroke={CHART.axis}
                strokeDasharray="2 4"
                label={{ value: "ma", position: "insideBottomLeft", fill: CHART.axis, fontSize: 11 }}
              />
            )}
            {dots.map((d) => (
              <ReferenceDot key={d.ts} x={d.ts} y={d.y} r={3.5} fill={d.color} stroke={CHART.surface} strokeWidth={1.5} />
            ))}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      {inflation > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]" data-testid="forecast-legend">
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="w-5 border-t-2" style={{ borderColor: CHART.brand }} />
            mai pénzben, a valószínű sávval
          </span>
          <span className="flex items-center gap-1.5">
            <span aria-hidden className="w-5 border-t-2 border-dashed" style={{ borderColor: CHART.text }} />
            akkori forintban
          </span>
        </div>
      )}
    </>
  );
}
