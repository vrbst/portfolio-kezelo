// Vox (..\vox), the team's news editor: he runs the web step of the news (news/research.ts)
// with his own hub-app, and sends the finished news in his name on the assistant's bot.
// He gets the research brief (at most which assets are held) and the finished message to
// pass on; the second AI step, the one that sees the portfolio, stays here.
// Without him everything works as before: this app searches and its own bot sends.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { HUB_CODE, errorFromResponse, hubErrorCode, type HubAskOptions, type HubAskResult, type HubConnection } from "./hubClient";

export type VoxCall = (request: object) => Promise<Record<string, unknown>>;

/** Vox could not even start the work (not installed, crashed, no key): the caller does it itself. */
export class VoxUnavailableError extends Error {}

/** Longer than any search with its queueing; the job's own timeout is the real limit. */
const CALL_TIMEOUT_MS = 24 * 60_000;

/** Our keys and tokens stay here: Vox reads his own .env. */
export const voxEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !/KEY|TOKEN|SECRET|PASSWORD|^MY_CLAUDE_HUB_/i.test(k)));

/** One request to Vox's handler (JSON on stdin and stdout). */
export function voxProcess(root: string, env: NodeJS.ProcessEnv = process.env): VoxCall {
  return (request) =>
    new Promise((done, reject) => {
      if (!existsSync(resolve(root, "bin", "handler.js"))) return reject(new VoxUnavailableError("nincs telepítve"));
      const child = spawn(process.execPath, ["bin/handler.js"], { cwd: root, env: voxEnv(env), windowsHide: true, timeout: CALL_TIMEOUT_MS });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => console.error(`vox: ${d.trim()}`));
      child.stdin.on("error", () => {});
      child.on("error", (e) => reject(new VoxUnavailableError(e.message)));
      child.on("close", () => {
        try {
          done(JSON.parse(out) as Record<string, unknown>);
        } catch {
          reject(new VoxUnavailableError("nem adott választ"));
        }
      });
      child.stdin.end(JSON.stringify(request));
    });
}

type HubFailure = { code: string; status?: number; message?: string; body?: unknown; resetAt?: string | null; runMs?: number; retryAfterS?: number; exitCode?: number; stderrTail?: string; cliJson?: unknown };

/** The hub's error as Vox met it, with the same class and code as if the call had been ours. */
const hubError = (h: HubFailure) =>
  errorFromResponse(
    h.status ?? 0,
    h.body ?? {
      error: { code: h.code, message: h.message, reset_at: h.resetAt, run_ms: h.runMs, retry_after_s: h.retryAfterS, exit_code: h.exitCode, stderr_tail: h.stderrTail, cli_json: h.cliJson },
    },
  );

/** Only his missing access is worth a try of our own; a used-up quota or a timeout would hit us too. */
const OWN_TRY = new Set<string | undefined>([HUB_CODE.unauthorized, HUB_CODE.forbidden]);

/** The web step through Vox; `own` is this app's direct hub call. */
export function voxAsk(kind: string, call: VoxCall, own: (o: HubAskOptions, c: HubConnection) => Promise<HubAskResult>) {
  return async (o: HubAskOptions, conn: HubConnection): Promise<HubAskResult> => {
    try {
      const r = await call({ type: "research", kind, call: o });
      if (r.ok === true && r.result) return r.result as HubAskResult;
      if (r.hub) throw hubError(r.hub as HubFailure);
      throw new VoxUnavailableError(String(r.error ?? "ismeretlen válasz"));
    } catch (e) {
      if (!(e instanceof VoxUnavailableError) && !OWN_TRY.has(hubErrorCode(e))) throw e;
      console.error(`vox: ${(e as Error).message}; saját keresés`);
      return own(o, conn);
    }
  };
}

/** The finished message in Vox's name; false: it did not go out, our own bot should send it. */
export function voxDeliver(call: VoxCall) {
  return async (html: string): Promise<boolean> => {
    try {
      const r = await call({ type: "deliver", html });
      if (r.ok === true) return true;
      console.error(`vox: ${String(r.error)}; a saját bot küldi`);
    } catch (e) {
      console.error(`vox: ${(e as Error).message}; a saját bot küldi`);
    }
    return false;
  };
}
