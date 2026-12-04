import type { Account, Instrument, Transaction, TxType } from "../model";
import { parseCsvObjects, num } from "./csv";
import { hashId, slug, parseDmyDateTime } from "./util";
import { emptyParsed, type ParsedImport } from "./types";

// Lightyear "Account statement" CSV.
// Columns: Date, Reference, Ticker, ISIN, Type, Quantity, CCY, Price/share,
//          Gross Amount, FX Rate, Fee, Net Amt., Tax Amt.

const TYPE_MAP: Record<string, TxType> = {
  buy: "buy",
  sell: "sell",
  deposit: "deposit",
  withdrawal: "withdrawal",
  conversion: "conversion",
  dividend: "dividend",
  interest: "interest",
  fee: "fee",
};

/** Pull the account ref out of the file name (LY-TESZT26). */
function refFromName(fileName: string, known: string[] = []): string | undefined {
  const m = fileName.match(/LY-([A-Z0-9]+)/i);
  if (!m) return undefined;
  const ref = `LY-${m[1].toUpperCase()}`;
  // A rename can glue a date straight onto the reference (LY-8WRK5A82026-12-03):
  // the greedy match then swallows it. An account we already hold settles it.
  const held = known.map((k) => k.toUpperCase());
  if (held.includes(ref)) return ref;
  const prefix = held.filter((k) => ref.startsWith(k));
  if (prefix.length > 0) return prefix.reduce((a, b) => (b.length > a.length ? b : a));
  return ref;
}

function classifyInstrument(
  ticker: string,
  isin: string,
  ccy: string,
): Instrument | undefined {
  const t = ticker.trim();
  const i = isin.trim();
  if (!i && !t) return undefined;
  // A bare currency code in the Ticker column (EUR/HUF) is a conversion leg,
  // not a real instrument.
  if (!i && /^[A-Z]{3}$/.test(t)) return undefined;
  const key = i || slug(t);
  return {
    key,
    name: t || i,
    type: "etf", // Lightyear holdings in scope are ETFs; refined later if needed.
    isin: i || undefined,
    ticker: t || undefined,
    currency: /^[A-Z]{3}$/.test(ccy) ? ccy : "EUR",
  };
}

/**
 * `knownRefs`: the references of the Lightyear accounts already held. The CSV
 * has no account column — the file name is the only thing that says which
 * account it is — so a reference that matches none of them (or is missing)
 * would silently open a new account: warn about it.
 */
export function parseLightyear(
  fileName: string,
  text: string,
  knownRefs: string[] = [],
): ParsedImport {
  const out = emptyParsed(fileName);
  const rows = parseCsvObjects(text);
  if (rows.length === 0) {
    out.warnings.push(`${fileName}: üres vagy felismerhetetlen CSV.`);
    return out;
  }

  const externalRef = refFromName(fileName, knownRefs);
  if (knownRefs.length > 0) {
    if (!externalRef)
      out.warnings.push(
        `${fileName}: nincs számlaazonosító (LY-…) a fájlnévben — új számla jönne létre. Nevezd át a fájlt az eredeti néven, és importáld újra.`,
      );
    else if (!knownRefs.some((k) => k.toUpperCase() === externalRef))
      out.warnings.push(
        `${fileName}: új számla (${externalRef}) jönne létre — ha ez egy meglévő számla kivonata, ellenőrizd a fájlnevet.`,
      );
  }
  const hasSecurities = rows.some((r) =>
    /^(buy|sell)$/i.test((r["Type"] || "").trim()),
  );
  // The funding "hub": an account that sends more internal transfers (IT-) than
  // it receives. All external money lands here, then flows out to the TBSZ /
  // investment accounts. A stray buy/sell must not misclassify it as investing.
  const itFlow = (type: string) =>
    rows.filter(
      (r) =>
        /^IT-/i.test((r["Reference"] || "").trim()) &&
        new RegExp(`^${type}$`, "i").test((r["Type"] || "").trim()),
    ).length;
  const isHub = itFlow("withdrawal") > itFlow("deposit");

  const account: Account = {
    id: externalRef ? slug(externalRef) : `lightyear-${slug(fileName)}`,
    name:
      isHub || !hasSecurities
        ? `Lightyear pénzszámla${externalRef ? ` (${externalRef})` : ""}`
        : `Lightyear befektetési${externalRef ? ` (${externalRef})` : ""}`,
    provider: "lightyear",
    kind: isHub ? "cash" : hasSecurities ? "regular" : "cash",
    currency: "HUF",
    externalRef,
  };
  out.accounts.push(account);

  const instruments = new Map<string, Instrument>();

  for (const r of rows) {
    const rawType = (r["Type"] || "").trim().toLowerCase();
    const type = TYPE_MAP[rawType];
    if (!type) {
      out.warnings.push(`${fileName}: ismeretlen típus „${r["Type"]}".`);
      continue;
    }

    const date = parseDmyDateTime(r["Date"] || "");
    // An unparseable date would flow through as a raw string, breaking the
    // chronological ordering every consumer relies on — skip the row loudly.
    if (!/^\d{4}-\d{2}-\d{2}/.test(date)) {
      out.warnings.push(
        `${fileName}: értelmezhetetlen dátum „${r["Date"] || ""}" — a sor kimaradt.`,
      );
      continue;
    }
    const ccy = (r["CCY"] || "HUF").trim() || "HUF";
    const instrument =
      type === "buy" || type === "sell"
        ? classifyInstrument(r["Ticker"] || "", r["ISIN"] || "", ccy)
        : undefined;
    if (instrument && !instruments.has(instrument.key)) {
      instruments.set(instrument.key, instrument);
    }

    const grossAmount = num(r["Gross Amount"]);
    const netAmount = num(r["Net Amt."]);
    const reference = (r["Reference"] || "").trim();

    const tx: Transaction = {
      id: hashId(
        account.id,
        reference,
        date,
        type,
        instrument?.key,
        ccy,
        grossAmount ?? netAmount,
      ),
      accountId: account.id,
      date,
      type,
      instrumentKey: instrument?.key,
      quantity: num(r["Quantity"]),
      pricePerUnit: num(r["Price/share"]),
      currency: ccy,
      grossAmount,
      fee: num(r["Fee"]),
      netAmount,
      taxAmount: num(r["Tax Amt."]),
      fxRate: num(r["FX Rate"]),
      reference,
      raw: r,
    };
    out.transactions.push(tx);
  }

  out.instruments.push(...instruments.values());
  return out;
}
