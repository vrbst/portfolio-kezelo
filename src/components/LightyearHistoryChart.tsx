import { useMemo } from "react";
import { CartesianGrid, Line, LineChart, ReferenceDot, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { CHART } from "../lib/skin";
import { formatCompact, formatDate, formatMoney } from "../lib/format";
import { formatTimeTick, timeTicks } from "../lib/timeAxis";
import { usePortfolio } from "../lib/store";
import type { HistoryPoint } from "../lib/lightyearHistory";

const MASK = "•••";

/** The app's value of an account against Lightyear's own, day by day; the days over the tolerance are dotted. */
export function LightyearHistoryChart({ points }: { points: HistoryPoint[] }) {
  const privacy = usePortfolio((s) => s.privacy);
  const data = useMemo(() => points, [points]);
  if (data.length < 2) return null;
  const min = data[0].ts;
  const max = data[data.length - 1].ts;
  const { ticks, daily } = timeTicks(min, max);
  return (
    <div className="mb-3 mt-2 w-full" data-testid="lightyear-history-chart">
      <div className="h-44">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 8, left: 8, bottom: 0 }}>
          <CartesianGrid stroke={CHART.grid} vertical={false} />
          <XAxis
            dataKey="ts"
            type="number"
            domain={[min, max]}
            ticks={ticks}
            tickFormatter={(v) => formatTimeTick(Number(v), daily)}
            tick={{ fill: CHART.axis, fontSize: 11 }}
            stroke={CHART.grid}
          />
          <YAxis tickFormatter={(v) => (privacy ? MASK : formatCompact(v))} tick={{ fill: CHART.axis, fontSize: 11 }} stroke={CHART.grid} width={52} />
          <Tooltip
            cursor={{ stroke: CHART.cursor, strokeWidth: 1 }}
            content={({ active, payload }) => {
              const p = payload?.[0]?.payload as HistoryPoint | undefined;
              if (!active || !p) return null;
              return (
                <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-xs shadow-xl">
                  <div className="mb-1 text-[var(--color-muted)]">{formatDate(p.date)}</div>
                  <div className="amt">Lightyear: {privacy ? MASK : formatMoney(p.lightyear, "HUF")}</div>
                  <div className="amt">App: {p.app === undefined ? "—" : privacy ? MASK : formatMoney(p.app, "HUF")}</div>
                </div>
              );
            }}
          />
          <Line type="monotone" dataKey="lightyear" stroke={CHART.alt} strokeWidth={2} strokeDasharray="4 4" dot={false} name="Lightyear" isAnimationActive={false} />
          <Line type="monotone" dataKey="app" stroke={CHART.brand} strokeWidth={2.5} dot={false} connectNulls name="App" isAnimationActive={false} />
          {data
            .filter((p) => p.off && p.app !== undefined)
            .map((p) => (
              <ReferenceDot key={p.date} x={p.ts} y={p.app} r={4} fill={CHART.negative} stroke="none" />
            ))}
        </LineChart>
      </ResponsiveContainer>
      </div>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--color-muted)]">
        <span style={{ color: CHART.brand }}>— App</span>
        <span style={{ color: CHART.alt }}>- - Lightyear</span>
        <span style={{ color: CHART.negative }}>● 1%-nál nagyobb eltérés</span>
      </div>
    </div>
  );
}
