import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import {
  UploadCloud,
  FileSpreadsheet,
  CheckCircle2,
  AlertTriangle,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { parseFiles, type ParsedImport } from "../lib/parsers";
import { matchExisting } from "../lib/parsers/match";
import type { Transaction } from "../lib/model";
import { usePortfolio } from "../lib/store";
import { PageHeader, Card, Badge } from "../components/ui";
import { formatDate } from "../lib/format";
import { cashflowChanges, loadCashflow } from "../lib/cashflow";
import { importCashflow, loadCashflowItems } from "../lib/cashflowItems";
import { LightyearPanel } from "../components/LightyearPanel";
import { excludeSwitched } from "../lib/lightyearFeed";

export default function Import() {
  const navigate = useNavigate();
  const importParsed = usePortfolio((s) => s.importParsed);
  const transactions = usePortfolio((s) => s.transactions);
  const accounts = usePortfolio((s) => s.accounts);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [preview, setPreview] = useState<ParsedImport | null>(null);
  const [done, setDone] = useState<{
    added: number;
    skipped: number;
    fixed: number;
    cashflowMonths: number;
    droppedSkips: number;
  } | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  // The same rule importParsed applies (matchExisting): a parsed row is
  // "existing" when the store holds the same transaction — a same-id but
  // different one is a hash collision and still gets imported.
  const { existingRows, fixedCount } = useMemo(() => {
    if (!preview) return { existingRows: new Set<Transaction>(), fixedCount: 0 };
    const { isNew, upgraded } = matchExisting(
      preview.transactions,
      new Map(transactions.map((t) => [t.id, t])),
    );
    return {
      existingRows: new Set(preview.transactions.filter((_, i) => !isNew[i])),
      fixedCount: upgraded.length,
    };
  }, [preview, transactions]);
  const isExisting = (t: Transaction) => existingRows.has(t);
  const existingCount = existingRows.size;
  // Stored rows the import rewrites (e.g. a maturity once booked as interest):
  // not new, but there is something to do.
  const newCount = preview ? preview.transactions.length - existingCount : 0;

  // 1Money export: monthly sums, saved apart from the transactions.
  const cfChanges = useMemo(
    () => (preview?.cashflow ? cashflowChanges(loadCashflow(), preview.cashflow.months) : null),
    [preview],
  );
  const cfToSave = cfChanges ? cfChanges.added + cfChanges.updated : 0;
  // The single items are kept on this device: a device that has not got them yet
  // (or has other ones, after a recategorising in 1Money) imports them even if the sums are the same.
  const [localItems, setLocalItems] = useState<{ id: string; month: string }[] | null>(null);
  useEffect(() => {
    if (!preview?.cashflow) return;
    let live = true;
    void loadCashflowItems().then((all) => live && setLocalItems(all));
    return () => {
      live = false;
    };
  }, [preview]);
  const itemsDiffer = useMemo(() => {
    const cf = preview?.cashflow;
    if (!cf || !localItems) return false;
    const months = new Set(cf.months.map((m) => m.month));
    const have = new Set(localItems.filter((i) => months.has(i.month)).map((i) => i.id));
    const incoming = new Set(cf.items.map((i) => i.id));
    return have.size !== incoming.size || [...incoming].some((id) => !have.has(id));
  }, [preview, localItems]);
  const nothingToImport =
    newCount === 0 && fixedCount === 0 && cfToSave === 0 && !itemsDiffer;

  // New transactions first, so the rows that will actually be imported are the
  // ones visible in the (truncated) preview table.
  const previewRows = preview
    ? [...preview.transactions].sort(
        (a, b) => Number(isExisting(a)) - Number(isExisting(b)),
      )
    : [];

  async function handleFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setParsing(true);
    setDone(null);
    setParseError(null);
    try {
      const knownRefs = accounts
        .filter((a) => a.provider === "lightyear" && a.externalRef)
        .map((a) => a.externalRef!);
      const parsed = await parseFiles(Array.from(fileList), knownRefs);
      setPreview(excludeSwitched(parsed, accounts));
    } catch (e) {
      // parseFiles guards per-file, so this is unexpected — but it must show
      // up as a message, not as a silent return to the idle state.
      setParseError(e instanceof Error ? e.message : String(e));
    } finally {
      setParsing(false);
      // Reset the input so picking the SAME file again re-fires onChange
      // (e.g. after a cancelled preview or a re-export with the same name).
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  async function confirmImport() {
    if (!preview) return;
    const res = await importParsed(preview);
    const cf = preview.cashflow ? await importCashflow(preview.cashflow) : { droppedSkips: 0 };
    setDone({ ...res, cashflowMonths: cfToSave, droppedSkips: cf.droppedSkips });
    setPreview(null);
  }

  return (
    <div>
      <PageHeader
        title="Importálás"
        info="Lightyear (.csv) és Magyar Államkincstár (.xls) kivonatokat, valamint az 1Money (.csv) exportját tölthetsz be; többet is egyszerre. Az 1Moneyból csak havi összegek kerülnek be."
      />

      {loadCashflow().some((m) => m.source === "pocketpilot") && (
        <p className="mb-3 text-sm text-[var(--color-muted)]">
          A pénzáramlás a PocketPilotból érkezik, 1Money-exportot nem kell feltöltened. Ha mégis feltöltesz egyet, az
          a benne szereplő hónapokat a következő PocketPilot-átvételig felülírja.
        </p>
      )}

      <LightyearPanel />

      <motion.div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          handleFiles(e.dataTransfer.files);
        }}
        onClick={() => inputRef.current?.click()}
        animate={{ scale: dragging ? 1.01 : 1 }}
        className={`card flex cursor-pointer flex-col items-center justify-center gap-3 border-2 border-dashed px-6 py-16 text-center transition-colors ${
          dragging
            ? "border-[var(--color-brand)] bg-[var(--color-brand)]/5"
            : "border-[var(--color-border)]"
        }`}
      >
        <div className="grid h-16 w-16 place-items-center rounded-2xl bg-gradient-to-br from-[var(--color-brand)]/20 to-[var(--color-brand-2)]/20">
          <UploadCloud className="h-7 w-7 text-[var(--color-brand)]" />
        </div>
        <div className="text-lg font-medium">
          {parsing
            ? "Feldolgozás…"
            : "Húzd ide a fájlokat, vagy kattints a tallózáshoz"}
        </div>
        <div className="text-sm text-[var(--color-muted)]">
          Támogatott: Magyar Államkincstár XLS/XLSX. A Lightyear és a pénzáramlás (PocketPilot) adatai automatikusan érkeznek.
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".csv,.xls,.xlsx"
          className="hidden"
          onChange={(e) => handleFiles(e.target.files)}
        />
      </motion.div>

      {parseError && (
        <Card className="mt-6 flex items-center gap-3 p-5">
          <AlertTriangle className="h-6 w-6 shrink-0 text-[var(--color-negative)]" />
          <div className="flex-1">
            <div className="font-medium">Nem sikerült feldolgozni</div>
            <div className="text-sm text-[var(--color-muted)]">
              {parseError}
            </div>
          </div>
        </Card>
      )}

      {done && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-6"
        >
          <Card className="flex items-center gap-3 p-5">
            <CheckCircle2 className="h-6 w-6 text-[var(--color-positive)]" />
            <div className="flex-1">
              <div className="font-medium">Sikeres importálás</div>
              <div className="text-sm text-[var(--color-muted)]">
                {done.added} új tranzakció hozzáadva
                {done.fixed > 0 && `, ${done.fixed} tétel javítva (lejárat: kamatból beváltás)`}
                {done.skipped > 0 &&
                  `, ${done.skipped} már létezett (kihagyva)`}
                {done.cashflowMonths > 0 &&
                  `, ${done.cashflowMonths} hónap bevétele és kiadása rögzítve`}
                {done.droppedSkips > 0 &&
                  `. ${done.droppedSkips} kihúzott tétel már nincs az exportban (átkategorizáltad?), ezeket újra ki kell húznod`}
                .
              </div>
            </div>
            <button className="btn-primary" onClick={() => navigate("/")}>
              Áttekintés megnyitása
            </button>
          </Card>
        </motion.div>
      )}

      {preview && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-6 space-y-4"
        >
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-lg font-semibold">Előnézet</h2>
            {preview.cashflow ? (
              <>
                <Badge tone="brand">
                  1Money: {preview.cashflow.months.length} hónap
                </Badge>
                <Badge tone="positive">{cfChanges?.added ?? 0} új hónap</Badge>
                {(cfChanges?.updated ?? 0) > 0 && (
                  <Badge tone="neutral">{cfChanges?.updated} frissül</Badge>
                )}
                {(cfChanges?.same ?? 0) > 0 && (
                  <Badge tone="neutral">{cfChanges?.same} változatlan</Badge>
                )}
              </>
            ) : null}
            {preview.transactions.length > 0 && (
              <>
                <Badge tone="brand">{preview.accounts.length} számla</Badge>
                <Badge tone="positive">{newCount} új tranzakció</Badge>
                {existingCount > 0 && (
                  <Badge tone="neutral">{existingCount} már meglévő</Badge>
                )}
                <Badge tone="brand">{preview.instruments.length} értékpapír</Badge>
              </>
            )}
          </div>

          {nothingToImport && (
            <Card className="flex items-center gap-3 p-4">
              <CheckCircle2 className="h-5 w-5 text-[var(--color-positive)]" />
              <div className="text-sm text-[var(--color-muted)]">
                Minden már szerepel az adataidban — nincs új importálandó.
              </div>
            </Card>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            {preview.accounts.map((a) => {
              const txs = preview.transactions.filter(
                (t) => t.accountId === a.id,
              );
              const accNew = txs.filter((t) => !isExisting(t)).length;
              const accExisting = txs.length - accNew;
              return (
                <Card key={a.id} className="flex items-center gap-3 p-4">
                  <FileSpreadsheet className="h-5 w-5 text-[var(--color-brand)]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{a.name}</div>
                    <div className="text-xs text-[var(--color-muted)]">
                      <span className="text-[var(--color-positive)]">
                        {accNew} új
                      </span>
                      {accExisting > 0 && ` · ${accExisting} meglévő`} ·{" "}
                      {a.provider}
                    </div>
                  </div>
                </Card>
              );
            })}
          </div>

          {preview.warnings.length > 0 && (
            <Card className="p-4">
              <div className="mb-2 flex items-center gap-2 text-[var(--color-warning)]">
                <AlertTriangle className="h-4 w-4" />
                <span className="text-sm font-medium">
                  {preview.warnings.length} figyelmeztetés
                </span>
              </div>
              <ul className="max-h-32 space-y-1 overflow-auto text-xs text-[var(--color-muted)]">
                {preview.warnings.slice(0, 20).map((w, i) => (
                  <li key={i}>• {w}</li>
                ))}
              </ul>
            </Card>
          )}

          {preview.transactions.length > 0 && (
          <Card className="overflow-hidden">
            <div className="border-b border-[var(--color-border)] px-4 py-3 text-sm font-medium">
              Tranzakciók (új elöl)
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-[var(--color-muted)]">
                  <tr className="border-b border-[var(--color-border)]">
                    <th className="px-4 py-2 font-medium">Státusz</th>
                    <th className="px-4 py-2 font-medium">Dátum</th>
                    <th className="px-4 py-2 font-medium">Típus</th>
                    <th className="px-4 py-2 font-medium">Eszköz</th>
                    <th className="px-4 py-2 text-right font-medium">Összeg</th>
                  </tr>
                </thead>
                <tbody>
                  {previewRows.slice(0, 12).map((t) => {
                    const existing = isExisting(t);
                    return (
                      <tr
                        key={t.id}
                        className={`border-b border-[var(--color-border)]/50 last:border-0 ${
                          existing ? "opacity-50" : ""
                        }`}
                      >
                        <td className="px-4 py-2">
                          {existing ? (
                            <Badge tone="neutral">Meglévő</Badge>
                          ) : (
                            <Badge tone="positive">Új</Badge>
                          )}
                        </td>
                        <td className="px-4 py-2">{formatDate(t.date)}</td>
                        <td className="px-4 py-2">{t.type}</td>
                        <td className="px-4 py-2 text-[var(--color-muted)]">
                          {t.instrumentKey ?? "—"}
                        </td>
                        <td className="amt px-4 py-2 text-right tabular-nums">
                          {t.grossAmount?.toLocaleString("hu-HU") ?? "—"}{" "}
                          {t.currency}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {preview.transactions.length > 12 && (
              <div className="border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-muted)]">
                …és további {preview.transactions.length - 12} tranzakció.
              </div>
            )}
          </Card>
          )}

          <div className="flex justify-end gap-3">
            <button className="btn-ghost" onClick={() => setPreview(null)}>
              Mégse
            </button>
            <button
              className="btn-primary"
              onClick={confirmImport}
              disabled={nothingToImport}
            >
              {nothingToImport
                ? "Nincs új importálandó"
                : [
                    newCount > 0 && `${newCount} új tranzakció`,
                    fixedCount > 0 && `${fixedCount} tétel javítása`,
                    cfToSave > 0 && `${cfToSave} hónap pénzáramlása`,
                    cfToSave === 0 && itemsDiffer && "1Money-tételek",
                  ]
                    .filter(Boolean)
                    .join(" + ") + " importálása"}
            </button>
          </div>
        </motion.div>
      )}
    </div>
  );
}
