// The portfolio's read-only MCP server over stdio: `node --import tsx scripts/mcp/server.ts`
// from the app's root (mcp.app.json; the mcp-hub starts it). One JSON-RPC message per line
// on stdin, one reply per line on stdout. Nothing but protocol messages goes to stdout;
// logs go to stderr without content. See docs/MCP.md and the "MCP" section of CLAUDE.md.

process.env.TZ ||= "Europe/Budapest";
console.log = console.error;

import { createInterface } from "node:readline";
import { createHandler } from "./protocol";
import { cached, loadMcpContext } from "./source";

const handle = createHandler({ load: cached(() => loadMcpContext()) });
const write = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");

// Messages are served one after another so the replies keep their order.
let queue: Promise<void> = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  queue = queue.then(async () => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } });
      return;
    }
    const reply = await handle(message);
    if (reply) write(reply);
  });
});
