import { useMemo, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import PrivateText from "../components/PrivateText";
import { categorizeAlerts } from "../lib/alerts";
import { localDayMs, todayLocal, toLocalDay } from "../lib/day";
import { formatMoney, formatNumber, formatPercent } from "../lib/format";
import { latestConfig } from "../lib/glidePath";
import { effectiveMonthLabel } from "../lib/goals";
import { useHeadline, useLiveHeadline } from "../lib/headline";
import { OFFER_MIN_HUF } from "../lib/leftover";
import { BOND_TYPES, bondCashflowForecast, consolidatedHoldings } from "../lib/portfolio";
import { suggestionText } from "../lib/rebalance";
import {
  useActiveAlerts,
  useAlertsReadiness,
  useGlideState,
  useGlideVersions,
  useIncomeQueue,
  useLeftoverOffer,
  useMonthlyBudget,
  useMonthlyPlan,
  usePortfolio,
  usePortfolioSummary,
  useToday,
} from "../lib/store";
import type { Projection } from "./useProjection";

const Huf = ({ n, sign }: { n: number; sign?: boolean }) => <span className="amt">{formatMoney(n, "HUF", { sign })}</span>;
const pct = (v: number, digits = 0) => `${(v * 100).toLocaleString("hu-HU", { maximumFractionDigits: digits })}%`;
const clamp01 = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
const vars = (v: Record<string, string | number>) => v as CSSProperties;

const shortDay = new Intl.DateTimeFormat("hu-HU", { month: "short", day: "numeric" });
const longDay = new Intl.DateTimeFormat("hu-HU", { year: "numeric", month: "short", day: "numeric" });
const monthYear = new Intl.DateTimeFormat("hu-HU", { year: "numeric", month: "long" });
const monthLetter = new Intl.DateTimeFormat("hu-HU", { month: "short" });
/** Whole millions, one decimal below ten: a forecast is no more precise than that. */
const millions = (huf: number) => `${(huf / 1e6).toLocaleString("hu-HU", { maximumFractionDigits: Math.abs(huf) < 10e6 ? 1 : 0 })}\u00a0M\u00a0Ft`;

function Block({ title, more, children }: { title: string; more?: ReactNode; children: ReactNode }) {
  return (
    <section className="hz-block">
      <header>
        <h3>{title}</h3>
        {more}
      </header>
      {children}
    </section>
  );
}

/** A bar growing from the left; `ghost` is the expected later state behind it. */
function Bar({ value, ghost }: { value: number; ghost?: number }) {
  return (
    <span className="hz-bar" aria-hidden="true">
      {ghost != null && <i className="ghost" style={vars({ "--v": clamp01(ghost) })} />}
      <i style={vars({ "--v": clamp01(value) })} />
    </span>
  );
}

// ---- Ma -----------------------------------------------------------------------

export function TodayPanel() {
  const active = useActiveAlerts();
  const alertState = usePortfolio((s) => s.alertState);
  const readiness = useAlertsReadiness();
  const { active: todo } = categorizeAlerts(active, alertState);
  const live = useLiveHeadline();
  const change = (useHeadline().shown ?? live).dayChange;
  // The price line opened up into its papers; everything else as one row.
  const movers = (change?.breakdown ?? [])
    .flatMap((b) => (b.children?.length ? b.children : [b]))
    .filter((b) => Math.abs(b.abs) >= 1)
    .sort((a, b) => Math.abs(b.abs) - Math.abs(a.abs))
    .slice(0, 6);
  const top = Math.max(1, ...movers.map((m) => Math.abs(m.abs)));

  return (
    <>
      <p className="hz-verdict">
        {readiness === "syncing"
          ? "Szinkronizálok, a teendők mindjárt itt vannak."
          : todo.length === 0
            ? "Ma nincs dolgod."
            : `${todo.length} teendő vár rád.`}
      </p>
      {readiness === "offline" && <p className="hz-note">A felhő nem érhető el, ez a legutóbbi helyi állapot.</p>}
      {todo.length > 0 && (
        <ul className="hz-todo">
          {todo.slice(0, 4).map((a) => (
            <li key={a.id} data-severity={a.severity}>
              <strong>
                <PrivateText text={a.title} alertId={a.id} />
              </strong>
              {a.detail && <p className="amt">{a.detail}</p>}
              {a.to && <Link to={a.to}>{a.actionLabel ?? "Megnyitás"}</Link>}
            </li>
          ))}
        </ul>
      )}
      {todo.length > 4 && (
        <Link className="hz-more" to="/alerts">
          Még {todo.length - 4} teendő
        </Link>
      )}
      {movers.length > 0 && (
        <Block title={change?.note === "ma" ? "Mi mozgatta ma" : "Mi mozgatta legutóbb"}>
          <ul className="hz-movers">
            {movers.map((m) => (
              <li key={m.label} data-dir={m.abs >= 0 ? "up" : "down"}>
                <span>{m.label}</span>
                <span className="hz-swing" aria-hidden="true">
                  <i style={vars({ "--v": Math.abs(m.abs) / top })} />
                </span>
                <span className="num">
                  <Huf n={m.abs} sign />
                  {m.pct != null && <small>{formatPercent(m.pct)}</small>}
                </span>
              </li>
            ))}
          </ul>
        </Block>
      )}
      <Holdings />
    </>
  );
}

/** What is held: price with today's move, quantity (bonds: face value) and worth. */
function Holdings() {
  const summary = usePortfolioSummary();
  const quotes = usePortfolio((s) => s.liveQuotes);
  const eur = usePortfolio((s) => s.fx["EUR"]);
  const today = useToday();
  const rows = useMemo(() => [...consolidatedHoldings(summary)].sort((a, b) => b.marketValueHuf - a.marketValueHuf), [summary]);
  if (!rows.length) return null;
  return (
    <Block
      title="Eszközeid"
      more={
        eur ? (
          <span className="hz-rate" data-privacy="public">
            1 € = {formatNumber(eur, 2)} Ft
          </span>
        ) : undefined
      }
    >
      <ul className="hz-held">
        {rows.map((h) => {
          const bond = !!h.instrument && BOND_TYPES.has(h.instrument.type);
          const q = quotes[h.instrumentKey];
          // On a closed day the last move is not today's.
          const move = q?.prevClose && (q.marketTime == null || toLocalDay(q.marketTime) === today) ? q.price / q.prevClose - 1 : null;
          return (
            <li key={h.instrumentKey}>
              <p>
                <span>{h.instrument?.ticker || h.instrument?.name || h.instrumentKey}</span>
                <span className="num">
                  <Huf n={h.marketValueHuf} />
                </span>
              </p>
              <small>
                {bond ? (
                  <span>
                    névérték <Huf n={h.quantity} />
                  </span>
                ) : (
                  <>
                    <span>
                      <span className="amt">{formatNumber(h.quantity, 4)} db</span>
                      {h.currentPrice != null && <span data-privacy="public"> × {formatMoney(h.currentPrice, h.currency, { decimals: 2 })}</span>}
                    </span>
                    {move != null && <span data-dir={Math.abs(move) < 0.00005 ? undefined : move > 0 ? "up" : "down"}>{formatPercent(move)}</span>}
                  </>
                )}
              </small>
            </li>
          );
        })}
      </ul>
      <Link className="hz-more" to="/accounts">
        Számlák és részletek
      </Link>
    </Block>
  );
}

// ---- Hónap --------------------------------------------------------------------

export function MonthPanel() {
  const { plan, needs, budgetHuf } = useMonthlyPlan(null);
  const income = useIncomeQueue();
  const offer = useLeftoverOffer();
  const today = useToday();
  const label = effectiveMonthLabel(new Date(`${today}T12:00:00`));
  const doneHuf = needs.reduce((s, n) => s + n.doneHuf, plan.glideDoneHuf);
  const arrived = income.allocations.reduce((s, a) => s + a.event.amountHuf, 0);
  const glideTotal = plan.glideDoneHuf + plan.glideHuf;
  const steps = (plan.glidePlan?.suggestions ?? []).filter((s) => s.status === "ok").slice(0, 3);
  const nothingLeft = plan.amountHuf < 1;

  return (
    <>
      <p className="hz-verdict">
        {budgetHuf <= 0 ? (
          "Nincs felismert havi megtakarítás."
        ) : nothingLeft ? (
          "Az e havi pénz a helyén van."
        ) : (
          <>
            Még <Huf n={plan.amountHuf} /> vár a helyére.
          </>
        )}
      </p>
      {budgetHuf > 0 && (
        <div className="hz-budget">
          <Bar value={doneHuf / budgetHuf} />
          <p>
            <span>{label}</span>
            <span>
              <Huf n={doneHuf} /> / <Huf n={budgetHuf} />
            </span>
          </p>
        </div>
      )}
      <Block title="Hova megy" more={<Link to="/goals">Terv szerkesztése</Link>}>
        <ul className="hz-flow">
          {plan.lines.map((l) => {
            const n = l.need;
            const done = n.needHuf < 1;
            return (
              <li key={n.key} data-done={done || undefined}>
                <p>
                  <span className={n.kind === "dca" ? undefined : "priv"}>{n.name}</span>
                  <span className="num">{done ? "kész" : <Huf n={l.allocatedHuf} />}</span>
                </p>
                <Bar value={done ? 1 : n.doneHuf / (n.doneHuf + n.needHuf)} ghost={done ? undefined : (n.doneHuf + l.allocatedHuf) / (n.doneHuf + n.needHuf)} />
                {!done && (
                  <small>
                    {l.blocked ? "most nem vehető, a pénz továbbment" : n.holdCash ? "készpénzben tartva a céldátumig" : <PrivateText text={n.target} />}
                    {l.shortHuf >= 1 && !n.openEnded && (
                      <>
                        {" · hiányzik "}
                        <Huf n={l.shortHuf} />
                      </>
                    )}
                  </small>
                )}
              </li>
            );
          })}
          {glideTotal >= 1 && (
            <li data-done={plan.glideHuf < 1 || undefined}>
              <p>
                <span>Célpálya</span>
                <span className="num">{plan.glideHuf < 1 ? "kész" : <Huf n={plan.glideHuf} />}</span>
              </p>
              <Bar value={plan.glideDoneHuf / glideTotal} ghost={plan.glideHuf < 1 ? undefined : 1} />
              {steps.map((s, i) => (
                <small key={i}>
                  <PrivateText text={suggestionText(s)} amounts />
                </small>
              ))}
            </li>
          )}
        </ul>
      </Block>
      {(arrived >= 1 || (offer && offer.huf >= OFFER_MIN_HUF)) && (
        <Block title="Szétosztásra vár" more={<Link to="/goals">Elosztás</Link>}>
          <ul className="hz-lines">
            {arrived >= 1 && (
              <li>
                <span>Beérkezett kamat, lejárat, osztalék</span>
                <Huf n={arrived} />
              </li>
            )}
            {offer && offer.huf >= OFFER_MIN_HUF && (
              <li>
                <span>Maradt az előző hónapból</span>
                <Huf n={offer.huf} />
              </li>
            )}
          </ul>
        </Block>
      )}
    </>
  );
}

// ---- Év -----------------------------------------------------------------------

export function YearPanel() {
  const summary = usePortfolioSummary();
  const transactions = usePortfolio((s) => s.transactions);
  const { savings } = useMonthlyBudget();
  const flow = useMemo(() => bondCashflowForecast(summary, new Date(), 12, transactions), [summary, transactions]);
  const months = useMemo(() => {
    const [y, m] = todayLocal().split("-").map(Number);
    const by = new Map(flow.months.map((b) => [b.key, b]));
    return Array.from({ length: 13 }, (_, i) => {
      const d = new Date(y, m - 1 + i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      return { key, label: monthLetter.format(d).replace(".", ""), coupon: by.get(key)?.couponHuf ?? 0, maturity: by.get(key)?.maturityHuf ?? 0 };
    });
  }, [flow]);
  const top = Math.max(1, ...months.map((m) => m.coupon));
  const next = flow.months.flatMap((m) => m.items).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 4);
  const goals = [...savings].sort((a, b) => a.goal.targetDate.localeCompare(b.goal.targetDate));

  return (
    <>
      <p className="hz-verdict">
        {flow.totalHuf < 1 ? (
          "Egy éven belül nem jön kamat vagy lejárat."
        ) : (
          <>
            Egy éven belül <Huf n={flow.couponHuf} /> kamat
            {flow.maturityHuf >= 1 && (
              <>
                {" "}és <Huf n={flow.maturityHuf} /> lejárat
              </>
            )}{" "}
            érkezik.
          </>
        )}
      </p>
      {flow.totalHuf >= 1 && (
        <Block title="Kamat havonta" more={<Link to="/calendar">Naptár</Link>}>
          {/* The same amounts are listed below and in the calendar. */}
          <div className="hz-months" aria-hidden="true">
            {months.map((m) => (
              <span key={m.key} data-maturity={m.maturity >= 1 || undefined}>
                <i style={vars({ "--v": m.coupon / top })} />
                <small>{m.label}</small>
              </span>
            ))}
          </div>
          {flow.maturityHuf >= 1 && <p className="hz-note hz-key">lejárat hónapja</p>}
          <ul className="hz-lines">
            {next.map((c, i) => (
              <li key={i}>
                <span>
                  <time>{shortDay.format(localDayMs(c.date))}</time> {c.title}
                </span>
                <Huf n={c.amountHuf} />
              </li>
            ))}
          </ul>
        </Block>
      )}
      {goals.length > 0 && (
        <Block title="Célok" more={<Link to="/goals">Szerkesztés</Link>}>
          <ul className="hz-flow">
            {goals.map((p) => (
              <li key={p.goal.id} data-done={p.reached || undefined}>
                <p>
                  <span className="priv">{p.goal.name}</span>
                  <span className="num">{pct(Math.min(1, p.progressPct))}</span>
                </p>
                <Bar value={p.progressPct} ghost={p.projectedPct} />
                <small>
                  {longDay.format(localDayMs(p.goal.targetDate))}
                  {p.reached ? (
                    " · addigra összejön"
                  ) : (
                    <>
                      {" · hiányzik "}
                      <Huf n={p.gapHuf} />
                      {p.plannedMonthlyHuf >= 1 && (
                        <>
                          , havi <Huf n={p.plannedMonthlyHuf} />
                        </>
                      )}
                    </>
                  )}
                </small>
              </li>
            ))}
          </ul>
        </Block>
      )}
    </>
  );
}

// ---- Pálya --------------------------------------------------------------------

const STATUS = { below: "a sáv alatt", within: "a sávban", above: "a sáv fölött", empty: "üres" } as const;

export function PathPanel({ projection }: { projection: Projection | null }) {
  const versions = useGlideVersions();
  const state = useGlideState(versions);
  const cfg = latestConfig(versions);
  const off = state?.buckets.filter((b) => b.status === "above" || b.status === "below") ?? [];
  const when = projection ? monthYear.format(projection.end.ts) : "";

  return (
    <>
      <p className="hz-verdict">
        {!projection ? (
          "Ezer lehetséges jövőt számolok végig."
        ) : projection.chance != null ? (
          <>
            {pct(projection.chance)} eséllyel meglesz a <span className="amt">{millions(projection.targetHuf)}</span>.
          </>
        ) : (
          <>
            Várhatóan <span className="amt">{millions(projection.end.real)}</span> lesz belőle.
          </>
        )}
      </p>
      {projection && (
        <Block title={when} more={<Link to="/forecast">Feltevések</Link>}>
          <ul className="hz-lines">
            <li>
              <span className="hz-line" data-line={projection.endNominal != null ? "real" : undefined}>Várható érték</span>
              <span className="amt">{millions(projection.end.real)}</span>
            </li>
            <li>
              <span>10-ből 8 esetben</span>
              <span className="amt">
                {millions(projection.end.pess)} – {millions(projection.end.opt)}
              </span>
            </li>
            {projection.endNominal != null && (
              <li>
                <span className="hz-line" data-line="own">Akkori forintban</span>
                <span className="amt">{millions(projection.endNominal)}</span>
              </li>
            )}
          </ul>
          <p className="hz-note">A várható érték és a sáv mai pénzben, a célpályád és a havi megtakarításod szerint. Becslés, nem ígéret.</p>
        </Block>
      )}
      {state && cfg && state.buckets.length > 0 && (
        <Block title={off.length ? "Az arány kilóg a sávból" : "Az arány a pályán van"} more={<Link to="/goals">Célpálya</Link>}>
          <ul className="hz-gauges">
            {state.buckets.map((b) => (
              <li key={b.bucket.id} data-status={b.status}>
                <p>
                  <span>{b.bucket.name}</span>
                  <span className="num">
                    {pct(b.weight, 1)} <small>{STATUS[b.status]}</small>
                  </span>
                </p>
                <div
                  className="hz-gauge"
                  aria-hidden="true"
                  style={vars({ "--low": clamp01(b.low), "--high": clamp01(b.high), "--at": clamp01(b.weight), "--final": clamp01(b.bucket.finalWeight) })}
                >
                  <i className="band" />
                  <i className="final" />
                  <span className="at">
                    <i />
                  </span>
                </div>
                <small>
                  sáv {pct(Math.max(0, b.low), 1)} – {pct(Math.min(1, b.high), 1)}, végcél {pct(b.bucket.finalWeight, 1)} {b.bucket.endDate.slice(0, 4)}-re
                </small>
              </li>
            ))}
          </ul>
        </Block>
      )}
    </>
  );
}
