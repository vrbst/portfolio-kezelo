// The Lightyear data of one hub call, taken from the TOOL RESULTS of the claude
// stream — never from the model's text: the model only calls the connector's
// read tools, the amounts are copied by no one. Pure: the stream events in,
// the validated accounts out. A model that skipped a call, used the default
// 30-day window or stopped paging leaves a hole, and the hole is an error
// (the run stops; the next one tries again), not a silently partial file.

import {
  normalizeBalances,
  type LyAccount,
  type LyActivity,
  type LyInstrument,
} from "../../../src/lib/lightyearRemote";

export class LightyearFetchError extends Error {}

export interface ToolCall {
  /** Without the `mcp__lightyear__` prefix, e.g. "listActivity". */
  name: string;
  input: Record<string, unknown>;
  result: unknown;
  isError: boolean;
}

const PREFIX = "mcp__lightyear__";

/** The connector's calls of a stream, paired with their results (calls without a result are dropped). */
export function toolCalls(events: Record<string, unknown>[]): ToolCall[] {
  const uses = new Map<string, { name: string; input: Record<string, unknown> }>();
  const calls: ToolCall[] = [];
  for (const ev of events) {
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content as Record<string, unknown>[]) {
      if (ev.type === "assistant" && c.type === "tool_use" && typeof c.id === "string" && typeof c.name === "string" && c.name.startsWith(PREFIX))
        uses.set(c.id, { name: c.name.slice(PREFIX.length), input: (c.input ?? {}) as Record<string, unknown> });
      if (ev.type === "user" && c.type === "tool_result" && typeof c.tool_use_id === "string") {
        const use = uses.get(c.tool_use_id);
        if (!use) continue;
        const raw =
          typeof c.content === "string"
            ? c.content
            : Array.isArray(c.content)
              ? (c.content as { text?: string }[]).map((x) => x.text ?? "").join("")
              : "";
        let result: unknown = raw;
        try {
          result = JSON.parse(raw);
        } catch {
          /* stays text: an error message, usually */
        }
        calls.push({ ...use, result, isError: c.is_error === true });
      }
    }
  }
  return calls;
}

export interface FetchWindow {
  /** Inclusive UTC dates the activity list must have been asked for. */
  from: string;
  to: string;
  /** The closed days whose end-of-day values are wanted too (≤ 30 days each), best-effort. */
  history?: { from: string; to: string }[];
}

export interface Fetched {
  accounts: LyAccount[];
  instruments: Record<string, LyInstrument>;
  /** By account id: [day, value in the account currency] of the windows that came. Missing days are simply not there. */
  history: Record<string, [string, number][]>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The accounts with their cash, holdings and the activities of the window; throws a LightyearFetchError on any hole. */
export function assembleFetch(calls: ToolCall[], window: FetchWindow): Fetched {
  // The daily values are an extra: a failed or missing window costs a day or two of the curve, not the run.
  const failed = calls.find((c) => c.isError && c.name !== "getBalanceHistory");
  if (failed) throw new LightyearFetchError(`A(z) ${failed.name} hívás hibát adott: ${String(typeof failed.result === "string" ? failed.result : JSON.stringify(failed.result)).slice(0, 160)}`);

  const listed = calls.filter((c) => c.name === "listAccounts").at(-1)?.result;
  const items = isObj(listed) ? listed.items : undefined;
  if (!Array.isArray(items) || !items.length) throw new LightyearFetchError("A számlalista (listAccounts) hiányzik vagy üres.");

  const instruments: Record<string, LyInstrument> = {};
  const history: Record<string, [string, number][]> = {};
  const accounts = items.map((raw): LyAccount => {
    if (!isObj(raw) || typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.currency !== "string")
      throw new LightyearFetchError("A számlalista egy eleme ismeretlen alakú.");
    const { id, name, currency } = raw;

    const balanceCall = calls.filter((c) => c.name === "getBalances" && c.input.accountId === id).at(-1);
    if (!balanceCall) throw new LightyearFetchError(`Hiányzik a(z) ${name} számla egyenlege (getBalances).`);
    let balances: ReturnType<typeof normalizeBalances>;
    try {
      balances = normalizeBalances(balanceCall.result);
    } catch (e) {
      throw new LightyearFetchError(`${name}: ${(e as Error).message}`);
    }

    const pages = new Map<number, Record<string, unknown>>();
    for (const c of calls.filter((x) => x.name === "listActivity" && x.input.accountId === id)) {
      if (c.input.from !== window.from) throw new LightyearFetchError(`${name}: a tevékenység-lista kezdete ${String(c.input.from)}, nem ${window.from}.`);
      if (c.input.to !== undefined && c.input.to !== window.to) throw new LightyearFetchError(`${name}: a tevékenység-lista vége ${String(c.input.to)}, nem ${window.to}.`);
      if (Array.isArray(c.input.types) && c.input.types.length) throw new LightyearFetchError(`${name}: a tevékenység-lista típusra szűrt, nem teljes.`);
      if (!isObj(c.result) || !Array.isArray(c.result.items)) throw new LightyearFetchError(`${name}: a tevékenység-lista válasza ismeretlen alakú.`);
      pages.set(typeof c.input.page === "number" ? c.input.page : 0, c.result);
    }
    if (!pages.size) throw new LightyearFetchError(`Hiányzik a(z) ${name} számla tevékenység-listája (listActivity).`);
    const last = Math.max(...pages.keys());
    for (let p = 0; p <= last; p++) if (!pages.has(p)) throw new LightyearFetchError(`${name}: a tevékenység-lista ${p}. oldala hiányzik.`);
    if (pages.get(last)!.hasMore !== false) throw new LightyearFetchError(`${name}: a tevékenység-lista nincs végig lapozva (a ${last}. oldal után van még).`);

    const activities: LyActivity[] = [];
    for (const page of [...pages.values()]) {
      if (isObj(page.instruments)) Object.assign(instruments, page.instruments);
      for (const a of page.items as unknown[]) {
        if (!isObj(a) || typeof a.type !== "string" || typeof a.time !== "string" || Number.isNaN(Date.parse(a.time)))
          throw new LightyearFetchError(`${name}: egy tevékenység ismeretlen alakú.`);
        activities.push(a as unknown as LyActivity);
      }
    }
    for (const h of balances.holdings)
      instruments[h.instrumentId] = {
        ...instruments[h.instrumentId],
        ...(h.symbol ? { symbol: h.symbol } : {}),
        ...(h.name ? { name: h.name } : {}),
        ...(h.isin ? { isin: h.isin } : {}),
        ...(h.type ? { type: h.type } : {}),
        ...(h.currency ? { currency: h.currency } : {}),
      };
    const wanted = new Set((window.history ?? []).map((w) => `${w.from}|${w.to}`));
    for (const c of calls.filter((x) => x.name === "getBalanceHistory" && !x.isError && x.input.accountId === id && wanted.has(`${String(x.input.from)}|${String(x.input.to)}`))) {
      const days = isObj(c.result) && Array.isArray(c.result.days) ? c.result.days : [];
      for (const day of days as unknown[]) {
        const totals = isObj(day) && isObj(day.totals) ? day.totals : undefined;
        if (isObj(day) && typeof day.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.date) && typeof totals?.value === "number" && Number.isFinite(totals.value))
          (history[id] ??= []).push([day.date, Math.round(totals.value)]);
      }
    }
    return { id, name, currency, cash: balances.cash, holdings: balances.holdings, activities };
  });
  return { accounts, instruments, history };
}
