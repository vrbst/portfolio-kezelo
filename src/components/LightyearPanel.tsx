import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, XCircle, RefreshCw } from "lucide-react";
import { Amt, Badge, Card } from "./ui";
import { useAlertsReadiness, usePortfolio, useValuationHistory } from "../lib/store";
import { bridgeStatus, runBridgeLightyear } from "../lib/aiBridge";
import { downloadBackup } from "../lib/backup";
import { applyLightyearFeed, readLightyearFeed, useLightyearFile } from "../lib/lightyearFeed";
import { suggestAccountMap, verifyAccount } from "../lib/lightyearMap";
import type { LyAccount, RemoteLightyearFile } from "../lib/lightyearRemote";
import type { Account } from "../lib/model";
import { formatDate, formatDateTime, formatMoney } from "../lib/format";
import { LightyearFees } from "./LightyearFees";
import { toLocalDay } from "../lib/day";
import { buildValueSeries } from "../lib/series";
import { compareHistory, historyChartData, lastingDifference } from "../lib/lightyearHistory";
import { LightyearHistoryChart } from "./LightyearHistoryChart";

/**
 * The Lightyear accounts as the connector reports them, next to the app's: each
 * can switch from the statement CSV to the automatic data once the check is
 * green. Switching rewrites nothing (the CSV rows stay, the feed adds what is
 * after them) and starts with a backup download.
 */
export function LightyearPanel() {
  const { file, error } = useLightyearFile();
  const accounts = usePortfolio((s) => s.accounts);
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = usePortfolio((s) => s.instruments);
  const suggestions = useMemo(
    () => (file ? suggestAccountMap(file, accounts, transactions, instruments) : []),
    [file, accounts, transactions, instruments],
  );

  if (!file && !error) return null;
  return (
    <Card className="mb-6 p-5" id="lightyear-auto">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Lightyear: automatikus adat</h2>
        {file && <Badge tone="brand">utolsó változás: {formatDateTime(file.generatedAt)}</Badge>}
        <RefreshNow />
      </div>
      <p className="mb-4 text-sm text-[var(--color-muted)]">
        A Lightyear adatait a háttérben 3 óránként letölti a rendszer, így a kivonatot nem kell kézzel feltöltened. Az átváltás nem ír át semmit: a már importált tételek maradnak, az
        utolsó közös tétel utániakat az automatikus adat hozza. Előtte az app menti az adataidat, és csak akkor kapcsolható be, ha a Lightyear egyenlegével mindenben egyezik.
      </p>
      {error && <p className="mb-3 text-sm text-[var(--color-negative)]">A Lightyear-fájl nem olvasható: {error}</p>}
      {file && (
        <div className="space-y-3">
          {file.accounts.map((ly) => (
            <AccountRow key={ly.id} file={file} ly={ly} suggestion={suggestions.find((s) => s.lyId === ly.id)?.accountId} accounts={accounts} />
          ))}
        </div>
      )}
      {file && <LightyearFees file={file} />}
    </Card>
  );
}

/**
 * Runs the sync job now, right after a purchase. Through the local bridge, so it
 * is there only on the owner's PC (elsewhere: /lightyear in the Telegram bot).
 */
function RefreshNow() {
  const target = usePortfolio((s) => s.syncTarget);
  const ready = useAlertsReadiness() === "ready";
  const [up, setUp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    const probe = () =>
      void bridgeStatus().then((st) => {
        if (live) setUp(st?.lightyear === true);
      });
    probe();
    window.addEventListener("focus", probe);
    return () => {
      live = false;
      window.removeEventListener("focus", probe);
    };
  }, []);

  if (!target || !ready || (!up && !busy)) return null;

  async function refresh() {
    if (!target) return;
    setBusy(true);
    setNote(null);
    try {
      await runBridgeLightyear();
      const added = await readLightyearFeed(target.store);
      setNote({ text: added ? `Kész: ${added} új tétel került be.` : "Kész: nincs új tétel." });
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : String(e), bad: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ml-auto flex flex-wrap items-center gap-3">
      {(busy || note) && (
        <span role="status" className={`text-sm ${note?.bad ? "text-[var(--color-negative)]" : "text-[var(--color-muted)]"}`}>
          {busy ? "Lekérem a Lightyear adatait, kb. fél perc…" : note?.text}
        </span>
      )}
      <button className="btn-ghost flex items-center gap-2 text-sm" disabled={busy} onClick={() => void refresh()}>
        <RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
        Frissítés most
      </button>
    </div>
  );
}

function AccountRow({ file, ly, suggestion, accounts }: { file: RemoteLightyearFile; ly: LyAccount; suggestion?: string; accounts: Account[] }) {
  const transactions = usePortfolio((s) => s.transactions);
  const instruments = usePortfolio((s) => s.instruments);
  const updateAccount = usePortfolio((s) => s.updateAccount);
  const prices = usePortfolio((s) => s.prices);
  const fx = usePortfolio((s) => s.fx);
  const historyFile = useValuationHistory();
  const candidates = accounts.filter((a) => a.provider === "lightyear");
  const current = candidates.find((a) => a.lightyearId === ly.id);
  const [pick, setPick] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [showCurve, setShowCurve] = useState(false);
  const appId = current?.id ?? pick ?? suggestion;
  const switchedOn = current !== undefined;
  const appAccount = candidates.find((a) => a.id === appId);
  // (no useMemo: the React Compiler memoizes this)
  const check = appAccount && !switchedOn ? verifyAccount(file, ly, appAccount, transactions, instruments) : undefined;

  // The app's curve is in forints, Lightyear's in the account's currency: only a forint account can be compared.
  const lyDays = ly.currency === "HUF" ? file.history?.[ly.id] : undefined;
  const appSeries =
    appAccount && lyDays?.length ? buildValueSeries([appAccount], transactions, new Map(instruments.map((i) => [i.key, i])), prices, fx, historyFile, new Date(), false) : undefined;
  const curve = appSeries && lyDays ? compareHistory(appSeries, lyDays) : undefined;
  const lasting = curve ? lastingDifference(curve, toLocalDay(new Date())) : 0;
  const chart = appSeries && lyDays ? historyChartData(appSeries, lyDays) : undefined;

  async function switchOn() {
    if (!appAccount || !check?.ok) return;
    setBusy(true);
    try {
      downloadBackup();
      await updateAccount(appAccount.id, { lightyearId: ly.id, lightyearFrom: check.cutoff ?? file.generatedAt });
      const added = await applyLightyearFeed(file);
      setNote(`Bekapcsolva. ${added} új tétel került be.`);
    } finally {
      setBusy(false);
    }
  }

  async function switchOff() {
    if (!current) return;
    await updateAccount(current.id, { lightyearId: undefined, lightyearFrom: undefined });
    setNote("Kikapcsolva: a már behozott tételek maradnak, újak nem jönnek; a kivonatot újra kézzel importálhatod.");
  }

  return (
    <div className="rounded-xl border border-[var(--color-border)] p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="font-medium">{ly.name}</div>
        <Badge>{ly.activities.filter((a) => a.state === "COMPLETE").length} tevékenység</Badge>
        {current ? (
          <>
            <Badge tone="positive">automatikus · {current.name}</Badge>
            <span className="text-xs text-[var(--color-muted)]">a CSV-vel közös utolsó tétel: {formatDate(current.lightyearFrom)}</span>
            <button className="btn-ghost ml-auto text-sm" onClick={switchOff}>
              Kikapcsolás
            </button>
          </>
        ) : (
          <>
            <label className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-sm text-[var(--color-muted)]">
              Az app számlája:
              <select className="input max-w-full" value={appAccount?.id ?? ""} onChange={(e) => setPick(e.target.value || undefined)}>
                <option value="">(nincs kiválasztva)</option>
                {candidates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn-primary ml-auto flex items-center gap-2" disabled={!check?.ok || busy} onClick={switchOn}>
              <RefreshCw className="h-4 w-4" />
              Átváltás automatikusra
            </button>
          </>
        )}
      </div>
      {check && (
        <ul className="mt-3 space-y-1 text-sm">
          {check.items.map((i) => (
            <li key={i.label} className="flex items-start gap-2">
              {i.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-positive)]" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-negative)]" />}
              <span>
                {i.label}
                {i.detail && (
                  <span className="block text-xs text-[var(--color-muted)]">
                    <Amt>{i.detail}</Amt>
                  </span>
                )}
              </span>
            </li>
          ))}
          <li className="pt-1 text-xs text-[var(--color-muted)]">
            {check.counts.matched} közös tétel · {check.counts.fresh} új, amit az átváltás behozna
          </li>
        </ul>
      )}
      {curve && curve.compared > 0 && (
        <div className="mt-3 text-sm">
          {lasting > 0 && (
            <p className="mb-2 text-[var(--color-negative)]">
              Az app értéke {lasting} napja 1%-nál jobban eltér a Lightyear záróértékétől: lehet, hogy hiányzik egy tétel vagy egy árfolyam.
            </p>
          )}
          <button className="flex items-center gap-1 text-[var(--color-muted)] hover:text-[var(--color-text)]" aria-expanded={showCurve} onClick={() => setShowCurve((v) => !v)}>
            <ChevronDown className={`h-4 w-4 transition-transform ${showCurve ? "" : "-rotate-90"}`} />
            Ellenőrzés a Lightyear záróértékeivel
          </button>
          {showCurve && (
          <div className="mt-2">
          <div className="text-[var(--color-muted)]">
            Az app napi értéke a Lightyear saját záróértékéhez képest: {curve.compared} napból {curve.off.length} tér el 1%-nál jobban. Néhány napos eltérés az eltérő záróárfolyamokból is
            adódhat.
          </div>
          {chart && <LightyearHistoryChart points={chart} />}
          {curve.off.slice(0, 5).map((d) => (
            <div key={d.date} className="flex justify-between gap-3 text-xs">
              <span>{formatDate(d.date)}</span>
              <span>
                <Amt>{formatMoney(d.app, "HUF")}</Amt> az appban, <Amt>{formatMoney(d.lightyear, "HUF")}</Amt> a Lightyearben ({Number.isFinite(d.pct) ? `${(d.pct * 100).toFixed(1)}%` : "csak az appban"})
              </span>
            </div>
          ))}
          </div>
          )}
        </div>
      )}
      {note && <p className="mt-2 text-sm text-[var(--color-muted)]">{note}</p>}
    </div>
  );
}
