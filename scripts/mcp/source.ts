// Where the MCP server gets the portfolio picture: the private sync repo's data.json
// (the bot's loader), the public price / history / bond-rate files, buildContext.
// Read only: no live quotes (Yahoo), no PocketPilot cash flow, no Lightyear feed,
// nothing written (the planning prefs live in an in-memory localStorage).

import { readFileSync } from "node:fs";
import { buildContext, loadSnapshot, type Context } from "../notify/data";
import { installLocalStorage, loadEnv } from "../notify/env";
import { validateSnapshot } from "../../src/lib/sync";
import { applyRemotePrefs } from "../../src/lib/prefs";
import { validateBondRatesFile, type BondRatesFile } from "../../src/lib/bondRates";
import type { HistoryFile, PriceFile } from "../../src/lib/prices";

const CACHE_MS = 5 * 60_000;

async function publicJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function loadMcpContext(snapshotFile = process.env.PORTFOLIO_MCP_SNAPSHOT_FILE): Promise<Context> {
  const env = loadEnv();
  let priceFile: PriceFile | null = null;
  let history: HistoryFile | null = null;
  let bondRates: BondRatesFile | null = null;
  let snapshot;
  if (snapshotFile) {
    // Tests only: a local file instead of the GitHub API and the public files.
    snapshot = validateSnapshot(JSON.parse(readFileSync(snapshotFile, "utf8")));
  } else {
    const raw = `https://raw.githubusercontent.com/${env.pricesRepo}/main/public`;
    let rates: unknown;
    [snapshot, priceFile, history, rates] = await Promise.all([
      loadSnapshot(env),
      publicJson<PriceFile>(`${raw}/prices.json`),
      publicJson<HistoryFile>(`${raw}/history.json`),
      publicJson<unknown>(`${raw}/bond-rates.json`),
    ]);
    try {
      bondRates = rates ? validateBondRatesFile(rates) : null;
    } catch {
      bondRates = null;
    }
  }
  installLocalStorage();
  applyRemotePrefs(snapshot.prefs);
  return buildContext({
    snapshot,
    priceFile,
    history,
    bondRates,
    fxQuotes: {},
    priceQuotes: {},
    at: new Date(),
    idleCashHuf: env.idleCashHuf,
    reserveGraceDays: env.reserveGraceDays,
  });
}

/** One load at a time, kept for five minutes; a failed load is not kept. */
export function cached(load: () => Promise<Context>, now: () => number = Date.now): () => Promise<Context> {
  let value: { at: number; ctx: Promise<Context> } | null = null;
  return () => {
    if (!value || now() - value.at > CACHE_MS) {
      const ctx = load();
      const entry = { at: now(), ctx };
      value = entry;
      ctx.catch(() => {
        if (value === entry) value = null;
      });
    }
    return value.ctx;
  };
}
