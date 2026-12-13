// The MCP protocol layer (JSON-RPC 2.0, the tools capability only) of
// scripts/mcp/server.ts. Hand-written: the project needs no MCP dependency.
// Pure request in, reply out; the data comes through `load`.

import type { Context } from "../notify/data";
import { TOOLS, ToolError, runTool } from "./tools";

const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  'Read-only access to the user\'s portfolio: savings goals ("goals", with their assigned instruments and this month\'s state), recurring investment goals ("dca_goals") and the Hungarian State Treasury (Államkincstár) positions ("treasury_holdings", "treasury_summary"). Amounts are whole HUF numbers, each with a formatted *Text field; percentages are 0-100; days are local calendar days (YYYY-MM-DD, Europe/Budapest). NOT available: Lightyear / broker items, the cash flow, account numbers and ids.';

export interface Deps {
  /** The portfolio picture (cached by the caller). */
  load: () => Promise<Context>;
}

const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const success = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const textResult = (text: string, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

export function createHandler(deps: Deps) {
  async function callTool(name: string, args: unknown) {
    try {
      return textResult(JSON.stringify(runTool(name, args, await deps.load())));
    } catch (error) {
      if (error instanceof ToolError) return textResult(error.message, true);
      // The original message may carry data: it is neither logged nor returned.
      console.error("Portfolio MCP: a lekérdezés sikertelen.");
      return textResult("The portfolio data could not be read.", true);
    }
  }

  /** The reply to one message, or null for a notification. */
  return async function handle(raw: unknown): Promise<object | null> {
    const message = raw as Record<string, unknown> | null;
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
      return failure(message?.id, -32600, "Invalid request.");
    const { id, method } = message;
    const params = message.params as { protocolVersion?: string; name?: unknown; arguments?: unknown } | undefined;
    if (id === undefined || id === null) return null;
    switch (method) {
      case "initialize":
        return success(id, {
          protocolVersion: params?.protocolVersion && SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "portfolio", version: "1.0.0" },
          instructions: INSTRUCTIONS,
        });
      case "ping":
        return success(id, {});
      case "tools/list":
        return success(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) });
      case "tools/call":
        if (typeof params?.name !== "string") return failure(id, -32602, "Missing tool name.");
        return success(id, await callTool(params.name, params.arguments));
      default:
        return failure(id, -32601, "Method not found.");
    }
  };
}
