// The Lightyear connector through the my-claude-hub: one call of the hub-app
// "portfolio-lightyear" (a Haiku with ONLY the connector's read tools, every
// write tool and Claude Docs denied in the hub's profile). The model just
// calls the tools; what counts is their results (collect.ts), checked for
// holes. The answer text is not used.

import { hubAskStream, type HubConnection } from "../hubClient";
import { assembleFetch, toolCalls, type FetchWindow, type Fetched } from "./collect";

export const LIGHTYEAR_TOOLS = [
  "mcp__lightyear__listAccounts",
  "mcp__lightyear__getBalances",
  "mcp__lightyear__listActivity",
  "mcp__lightyear__getBalanceHistory",
] as const;

/** The longest one run may take (the hub-app's profile allows 600 s). */
export const LIGHTYEAR_TIMEOUT_S = 300;

export function lightyearPrompt(w: FetchWindow): string {
  return [
    "Töltsd le a Lightyear-adatokat, csak a megadott eszközökkel, pontosan az alábbi lépések szerint. Magyarázat, összegzés nem kell: a végén egyetlen szót válaszolj, hogy: kész.",
    "1. Hívd meg a mcp__lightyear__listAccounts eszközt.",
    "2. Minden számlára hívd meg a mcp__lightyear__getBalances eszközt (accountId = a számla azonosítója).",
    `3. Minden számlára hívd meg a mcp__lightyear__listActivity eszközt ezekkel a paraméterekkel: accountId = a számla azonosítója, from = "${w.from}", to = "${w.to}", size = 50, page = 0. Más paramétert (types) ne adj meg.`,
    "4. Ha a listActivity válaszában hasMore értéke true, hívd meg ugyanazzal a számlával és ugyanazokkal a paraméterekkel, de eggyel nagyobb page értékkel, és ismételd, amíg hasMore false nem lesz.",
    ...(w.history?.length
      ? [
          `5. Minden számlára hívd meg a mcp__lightyear__getBalanceHistory eszközt, külön-külön ezekkel az időszakokkal (accountId = a számla azonosítója): ${w.history.map((h) => `from = "${h.from}", to = "${h.to}"`).join("; ")}. Ha valamelyik hívás hibát ad, hagyd ki, és folytasd a többivel.`,
        ]
      : []),
    "Más eszközt ne használj, és semmit ne módosíts.",
  ].join("\n");
}

export interface LightyearFetchOptions {
  hub: HubConnection;
  window: FetchWindow;
  model?: string;
  /** The scheduler run's id: the hub's Schedule view ties the call to it. */
  runId?: string;
  deadline?: Date;
  /** Test seam: the stream's message events instead of the hub's. */
  events?: () => AsyncIterable<Record<string, unknown>>;
}

export async function fetchLightyear(o: LightyearFetchOptions): Promise<Fetched> {
  const events: Record<string, unknown>[] = [];
  if (o.events) for await (const e of o.events()) events.push(e);
  else
    for await (const ev of hubAskStream(
      {
        model: o.model ?? "haiku",
        tools: [],
        allowed_tools: [...LIGHTYEAR_TOOLS],
        max_turns: 24,
        timeout_s: LIGHTYEAR_TIMEOUT_S,
        priority: "background",
        prompt: lightyearPrompt(o.window),
        ...(o.runId ? { run_id: o.runId } : {}),
        ...(o.deadline ? { deadline: o.deadline } : {}),
      },
      o.hub,
      "MY_CLAUDE_HUB_LIGHTYEAR_KEY",
    ))
      if (ev.type === "message") events.push(ev.data);
  return assembleFetch(toolCalls(events), o.window);
}
