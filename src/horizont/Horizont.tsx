import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Link } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import "@fontsource-variable/unbounded";
import "./horizont.css";
import HeadlineStatus from "../components/HeadlineStatus";
import PrivacyToggle from "../components/PrivacyToggle";
import UpdatePrompt from "../components/UpdatePrompt";
import { futureBondCashflows } from "../lib/bonds";
import { localDayMs } from "../lib/day";
import { upcomingEvents } from "../lib/events";
import { formatMoney, formatPercent } from "../lib/format";
import { HeadlineKeeper, useHeadline, useLiveHeadline } from "../lib/headline";
import type { ValuePoint } from "../lib/series";
import { usePlannedSales, usePortfolio, usePortfolioSummary, useSavingsGoals, useValueSeries } from "../lib/store";
import { useAppRuntime } from "../lib/useAppRuntime";
import { DAY, SCALES, valueAt, viewFor, type Scale } from "./camera";
import { futureLine } from "./futureLine";
import { buildMarks, clusterMarks, type Cluster } from "./marks";
import { MonthPanel, PathPanel, TodayPanel, YearPanel } from "./panels";
import { Scene, type Geometry, type PastPoint, type Rgb } from "./scene";
import { useProjection } from "./useProjection";

const INFO: Record<Scale, { name: string; question: string; tint: Rgb }> = {
  ma: { name: "Ma", question: "Mi a dolgom ma?", tint: [255, 172, 112] },
  honap: { name: "Hónap", question: "Hova megy az e havi pénz?", tint: [122, 222, 196] },
  ev: { name: "Év", question: "Mi jön egy éven belül?", tint: [255, 150, 160] },
  palya: { name: "Pálya", question: "Célba érek?", tint: [158, 178, 255] },
};
const KIND = { goal: "cél", target: "cél", coupon: "kamat", maturity: "lejárat", tbsz: "TBSZ" } as const;

const dateFmt = new Intl.DateTimeFormat("hu-HU", { year: "numeric", month: "long", day: "numeric" });
const monthFmt = new Intl.DateTimeFormat("hu-HU", { year: "numeric", month: "long" });
const dayFmt = new Intl.DateTimeFormat("hu-HU", { year: "numeric", month: "short", day: "numeric" });

/** The daily curve, ending at this very moment with the headline's value. */
function pastUntilNow(series: ValuePoint[], total: number): { past: PastPoint[]; now: number } {
  const now = Date.now();
  const days = series.map((p) => ({ ts: localDayMs(p.date), value: p.value, invested: p.invested })).filter((p) => p.ts < now);
  const last = days[days.length - 1];
  return { now, past: last ? [...days, { ...last, ts: now, value: total }] : [] };
}

const stillWanted = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.visibilityState === "hidden";

/**
 * "Horizont": the portfolio as one stretch of time. Four zoom levels, each
 * answering one question; the curve, the sky and the panel change together.
 * Same data and calculations as the original interface, which it leaves alone.
 */
export default function Horizont() {
  const loaded = useAppRuntime();
  const empty = usePortfolio((s) => s.accounts.length === 0);
  return (
    <>
      <HeadlineKeeper />
      {!loaded ? (
        <main className="hz hz-wait" aria-busy="true" />
      ) : empty ? (
        <main className="hz hz-wait">
          <p>Még nincsenek adatok.</p>
          <Link to="/import">Importálás indítása</Link>
        </main>
      ) : (
        <Sky />
      )}
      <UpdatePrompt />
    </>
  );
}

function Sky() {
  const [scale, setScale] = useState<Scale>("ma");
  const [lite, setLite] = useState(false);
  const refreshPrices = usePortfolio((s) => s.refreshPrices);
  const pricesLoading = usePortfolio((s) => s.pricesLoading);
  const headline = useHeadline();
  const projection = useProjection(!headline.pending);
  const step = useCallback((dir: -1 | 1) => setScale((s) => SCALES[Math.min(3, Math.max(0, SCALES.indexOf(s) + dir))]), []);

  useEffect(() => {
    const on = (e: globalThis.KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest?.("input, textarea")) return;
      const n = Number(e.key);
      if (n >= 1 && n <= 4) setScale(SCALES[n - 1]);
      else if (e.key === "+") step(-1);
      else if (e.key === "-") step(1);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [step]);

  return (
    <main className="hz" data-scale={scale} data-lite={lite || undefined}>
      <div className="hz-sky" aria-hidden="true">
        {SCALES.map((s) => (
          <i key={s} data-sky={s} data-on={s === scale || undefined} />
        ))}
      </div>
      <header className="hz-top">
        <h1>Horizont</h1>
        <nav>
          <button type="button" onClick={() => void refreshPrices()} disabled={pricesLoading} title="Árfolyamok frissítése" aria-label="Árfolyamok frissítése">
            <RefreshCw data-spin={pricesLoading || undefined} />
          </button>
          <PrivacyToggle className="hz-privacy" showLabel={false} />
          <Link to="/">Klasszikus nézet</Link>
        </nav>
      </header>
      <Stage scale={scale} projection={projection} onStep={step} onSlow={() => setLite(true)} />
      <Dial scale={scale} onPick={setScale} />
      <div className="hz-panel" id="hz-panel" role="tabpanel" aria-labelledby={`hz-tab-${scale}`} tabIndex={0}>
        {/* Keyed: a new scale brings its panel in from the start. */}
        <div key={scale}>
          <h2>{INFO[scale].question}</h2>
          {scale === "ma" && <TodayPanel />}
          {scale === "honap" && <MonthPanel />}
          {scale === "ev" && <YearPanel />}
          {scale === "palya" && <PathPanel projection={projection} />}
        </div>
      </div>
    </main>
  );
}

/** The zoom: a ruler of time from days (left) to decades (right). */
function Dial({ scale, onPick }: { scale: Scale; onPick: (s: Scale) => void }) {
  const at = SCALES.indexOf(scale);
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const next = SCALES[(at + dir + SCALES.length) % SCALES.length];
    onPick(next);
    document.getElementById(`hz-tab-${next}`)?.focus();
  };
  return (
    <div className="hz-dial" role="tablist" aria-label="Időlépték" onKeyDown={move} style={{ ["--i" as string]: at }}>
      <span className="hz-lens" aria-hidden="true" />
      {SCALES.map((s) => (
        <button
          key={s}
          id={`hz-tab-${s}`}
          type="button"
          role="tab"
          aria-selected={s === scale}
          aria-controls="hz-panel"
          tabIndex={s === scale ? 0 : -1}
          onClick={() => onPick(s)}
        >
          {INFO[s].name}
        </button>
      ))}
    </div>
  );
}

function Stage({
  scale,
  projection,
  onStep,
  onSlow,
}: {
  scale: Scale;
  projection: ReturnType<typeof useProjection>;
  onStep: (dir: -1 | 1) => void;
  onSlow: () => void;
}) {
  const series = useValueSeries();
  const summary = usePortfolioSummary();
  const transactions = usePortfolio((s) => s.transactions);
  const goals = useSavingsGoals();
  const sales = usePlannedSales();
  const live = useLiveHeadline();
  const headline = useHeadline();
  const held = headline.shown ?? live;

  // "Now" moves on when new data comes in, not in between.
  const { past, now } = useMemo(() => pastUntilNow(series, held.total), [series, held.total]);
  const future = useMemo(
    () => (projection ? futureLine(projection.points, projection.payouts, now, held.total, projection.inflation) : []),
    [projection, now, held.total],
  );
  const endTs = future[future.length - 1]?.ts ?? now + 5 * 365 * DAY;
  const marks = useMemo(
    () =>
      buildMarks({
        goals,
        cashflows: futureBondCashflows(summary, new Date(now), transactions, sales),
        events: upcomingEvents(summary, new Date(now), transactions),
        target: projection && projection.targetHuf > 0 ? { ts: endTs, huf: projection.targetHuf } : undefined,
        now,
      }),
    [goals, summary, now, transactions, sales, projection, endTs],
  );
  const view = useMemo(() => viewFor(scale, now, past[0]?.ts ?? now, endTs), [scale, now, past, endTs]);

  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const markBox = useRef<HTMLDivElement>(null);
  const nowDot = useRef<HTMLSpanElement>(null);
  const scene = useRef<Scene | null>(null);
  const geometry = useRef<Geometry | null>(null);
  const [width, setWidth] = useState(0);

  // Which marks stand together is decided for the window being zoomed TO, so
  // it changes once per zoom; only their positions follow each frame.
  const clusters = useMemo(() => {
    if (!width || !past.length) return [];
    const t0 = now - view.span * view.nowAt;
    return clusterMarks(marks, (ts) => ((ts - t0) / view.span) * width, width - 8);
  }, [marks, view, width, now, past.length]);

  const nowTs = useRef(0);
  const place = useCallback((g: Geometry) => {
    geometry.current = g;
    const put = (el: HTMLElement, ts: number) => {
      el.style.transform = `translate3d(${g.xOf(ts).toFixed(1)}px,${g.yAt(ts).toFixed(1)}px,0)`;
    };
    for (const el of markBox.current?.children ?? []) put(el as HTMLElement, Number((el as HTMLElement).dataset.ts));
    if (nowDot.current) put(nowDot.current, nowTs.current);
  }, []);

  useEffect(() => {
    const s = new Scene(canvas.current!, {
      still: stillWanted,
      onFrame: (g) => {
        nowTs.current = s.nowTs;
        place(g);
      },
      onSlow,
    });
    scene.current = s;
    const ro = new ResizeObserver(([e]) => {
      const { width: w, height: h } = e.contentRect;
      s.resize(w, h);
      setWidth(w);
    });
    ro.observe(box.current!);
    return () => {
      ro.disconnect();
      s.destroy();
      scene.current = null;
    };
    // onSlow only sets a flag; the scene lives as long as the stage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [place]);

  useEffect(() => scene.current?.setData(past, future, now), [past, future, now]);

  // Zoom only when the scale changes; new data just refits the same window.
  const shownScale = useRef<Scale | null>(null);
  useEffect(() => {
    const s = scene.current;
    if (!s) return;
    const zoom = shownScale.current != null && shownScale.current !== scale;
    if (!zoom && s.moving && shownScale.current === scale) {
      // Data arriving in mid-zoom: aim at the new window, keep moving.
      s.retarget(view);
      return;
    }
    shownScale.current = scale;
    s.setView(view, INFO[scale].tint, scale === "ev" || scale === "palya" ? 1 : 0, scale === "ma" ? 0 : 1, scale === "palya" ? 1 : 0, zoom);
  }, [view, scale]);

  // New marks are in the DOM: put them in place before they are painted.
  useEffect(() => {
    if (geometry.current) place(geometry.current);
  }, [clusters, place]);

  // ---- Reading a day off the curve. Straight to the DOM: no render per move.
  const readout = useRef<HTMLDivElement>(null);
  const cursor = useRef<number | null>(null);
  const showAt = useCallback(
    (ts: number | null) => {
      const g = geometry.current;
      const root = readout.current;
      if (!g || !root || !past.length) return;
      const clamped = ts == null ? null : Math.min(future.length && scale !== "ma" ? future[future.length - 1].ts : now, Math.max(past[0].ts, Math.min(g.tsOf(g.width), Math.max(g.tsOf(0), ts))));
      cursor.current = clamped;
      scene.current?.setCursor(clamped);
      box.current?.setAttribute("aria-valuenow", String(Math.round(((clamped ?? now) - now) / DAY)));
      box.current?.setAttribute("aria-valuetext", clamped == null ? "most" : dateFmt.format(clamped));
      root.toggleAttribute("data-reading", clamped != null);
      const own = clamped != null && clamped > now && scale === "palya" && future[0]?.nominal != null;
      root.toggleAttribute("data-own", own);
      if (clamped == null) return;
      const set = (part: string, text: string) => {
        root.querySelector(`[data-part="${part}"]`)!.textContent = text;
      };
      if (clamped <= now) {
        const value = valueAt(past, clamped, (p) => p.value);
        const invested = valueAt(past, clamped, (p) => p.invested);
        set("when", dateFmt.format(clamped));
        set("value", formatMoney(Math.round(value)));
        set("amounts", formatMoney(Math.round(value - invested), "HUF", { sign: true }));
        set("words", "hozam a befizetett pénz fölött");
      } else {
        const at = (k: "pess" | "real" | "opt") => valueAt(future, clamped, (p) => p[k]);
        const m = (v: number) => `${(v / 1e6).toLocaleString("hu-HU", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} M Ft`;
        set("when", g.tsOf(g.width) - g.tsOf(0) > 800 * DAY ? monthFmt.format(clamped) : dateFmt.format(clamped));
        set("value", `≈ ${m(at("real"))}`);
        set("amounts", `${m(at("pess"))} – ${m(at("opt"))}`);
        set("words", "10-ből 8 esetben, mai pénzben");
        if (own) set("own", `≈ ${m(valueAt(future, clamped, (p) => p.nominal ?? p.real))}`);
      }
    },
    [past, future, now, scale],
  );
  // The window moved under the pointer: a day read before the zoom is stale.
  useEffect(() => showAt(null), [showAt]);

  const pending = useRef(0);
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "mouse" && e.buttons === 0) return;
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
    cancelAnimationFrame(pending.current);
    pending.current = requestAnimationFrame(() => {
      if (!scene.current?.moving && geometry.current) showAt(geometry.current.tsOf(x));
    });
  };
  const onLeave = () => {
    cancelAnimationFrame(pending.current);
    showAt(null);
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    const g = geometry.current;
    if (!g) return;
    if (e.key === "Escape") return showAt(null);
    const dir = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    showAt((cursor.current ?? now) + (dir * (g.tsOf(g.width) - g.tsOf(0))) / 60);
  };

  // One notch of the wheel = one scale; a touchpad's stream of events counts once.
  // Where the page itself scrolls (narrow or low window) the wheel is for that.
  const wheelAt = useRef(0);
  useEffect(() => {
    const el = box.current!;
    const on = (e: WheelEvent) => {
      const page = document.documentElement;
      if (page.scrollHeight > page.clientHeight + 1) return;
      if (e.ctrlKey || Math.abs(e.deltaY) < 12 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      const quiet = e.timeStamp - wheelAt.current > 260;
      wheelAt.current = e.timeStamp;
      if (quiet) onStep(e.deltaY > 0 ? 1 : -1);
    };
    el.addEventListener("wheel", on, { passive: true });
    return () => el.removeEventListener("wheel", on);
  }, [onStep]);

  const change = held.dayChange;
  return (
    <>
      <div className="hz-read" ref={readout}>
        <div className="hz-now">
          <div className="hz-when">
            Teljes érték <HeadlineStatus state={headline} />
          </div>
          <p className="hz-num amt">{formatMoney(Math.round(held.total))}</p>
          <p className="hz-sub">
            {change && (
              <span data-dir={Math.abs(change.abs) < 1 ? undefined : change.abs > 0 ? "up" : "down"}>
                <span className="amt">{formatMoney(change.abs, "HUF", { sign: true })}</span> {change.pct != null && formatPercent(change.pct)} {change.note}
              </span>
            )}
            <span>
              <span className="amt">{formatMoney(held.pl, "HUF", { sign: true })}</span> összes hozam
            </span>
          </p>
        </div>
        <div className="hz-then" aria-hidden="true">
          <p className="hz-when">
            <span data-part="when" />
            <span className="hz-own">
              akkori forintban <span className="amt" data-part="own" />
            </span>
          </p>
          <p className="hz-num amt" data-part="value" />
          <p className="hz-sub">
            <span className="amt" data-part="amounts" /> <span data-part="words" />
          </p>
        </div>
      </div>
      <div
        className="hz-stage"
        ref={box}
        role="slider"
        tabIndex={0}
        aria-label="Időpont a görbén, a mai naphoz képest napokban"
        aria-valuemin={Math.round(((past[0]?.ts ?? now) - now) / DAY)}
        aria-valuemax={Math.round((endTs - now) / DAY)}
        aria-valuenow={0}
        aria-valuetext="most"
        onPointerDown={onMove}
        onPointerMove={onMove}
        onPointerLeave={onLeave}
        onPointerUp={(e) => e.pointerType !== "mouse" && onLeave()}
        onPointerCancel={onLeave}
        onKeyDown={onKey}
      >
        <canvas ref={canvas} aria-hidden="true" />
        <span className="hz-dot" ref={nowDot} aria-hidden="true" />
        <div ref={markBox} className="hz-marks">
          {clusters.map((c) => (
            <MarkView key={`${scale}:${c.id}`} cluster={c} side={width && (c.ts - (now - view.span * view.nowAt)) / view.span > 0.6 ? "left" : "right"} />
          ))}
        </div>
      </div>
    </>
  );
}

function MarkView({ cluster, side }: { cluster: Cluster; side: "left" | "right" }) {
  const { marks, kind, label, ts } = cluster;
  const shown = marks.slice(0, 5);
  return (
    <div className="hz-mark" data-ts={ts} data-kind={kind} data-side={side}>
      <button type="button">
        <i aria-hidden="true" />
        {marks.length > 1 && !label && <b aria-hidden="true">{marks.length}</b>}
        <span className="hz-sr">{marks.length > 1 ? `${marks.length} esemény` : KIND[kind]}</span>
      </button>
      {label && (
        <span className="hz-flag">
          <span className={marks[0].personal ? "priv" : undefined}>{marks[0].title}</span>
          {marks.length > 1 && <small>+{marks.length - 1}</small>}
        </span>
      )}
      <ul className="hz-tip">
        {shown.map((m) => (
          <li key={m.id}>
            <span className={m.personal ? "priv" : undefined}>{m.title}</span>
            <small>
              {dayFmt.format(m.ts)}, {KIND[m.kind]}
              {m.amountHuf != null && (
                <>
                  {" · "}
                  <span className="amt">{formatMoney(m.amountHuf)}</span>
                </>
              )}
            </small>
          </li>
        ))}
        {marks.length > shown.length && <li>és még {marks.length - shown.length}</li>}
      </ul>
    </div>
  );
}
