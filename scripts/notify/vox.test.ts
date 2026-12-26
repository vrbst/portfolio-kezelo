import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuotaExhaustedError, type HubAskOptions, type HubAskResult } from "./hubClient";
import { VoxUnavailableError, voxAsk, voxDeliver, voxEnv, voxProcess } from "./vox";

const o = { prompt: "keress", model: "sonnet", tools: ["WebSearch"] } as HubAskOptions;
const conn = { baseUrl: "", apiKey: "" };
const result = { type: "result", structured_output: { items: [] } } as unknown as HubAskResult;

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe("the web step through Vox", () => {
  it("is his call; ours is not made", async () => {
    const call = vi.fn(async () => ({ ok: true, result }));
    const own = vi.fn();
    expect(await voxAsk("news-why", call, own)(o, conn)).toBe(result);
    expect(call).toHaveBeenCalledWith({ type: "research", kind: "news-why", call: o });
    expect(own).not.toHaveBeenCalled();
  });

  it.each([
    ["not there", async () => { throw new VoxUnavailableError("nincs telepítve"); }],
    ["broken", async () => ({ ok: false, error: "hiba" })],
    ["without a key", async () => ({ ok: false, hub: { code: "unauthorized", status: 401, message: "Nincs hub-kulcs" } })],
  ])("when he is %s, this app searches itself", async (_name, call) => {
    const own = vi.fn(async () => result);
    expect(await voxAsk("news", call, own)(o, conn)).toBe(result);
    expect(own).toHaveBeenCalledWith(o, conn);
  });

  it("a used-up quota stays a quota error and is not searched again", async () => {
    const own = vi.fn();
    const call = async () => ({ ok: false, hub: { code: "quota_exhausted", status: 429, message: "elfogyott", resetAt: "2026-12-26T20:00:00.000Z" } });
    const e = await voxAsk("news", call, own)(o, conn).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(QuotaExhaustedError);
    expect((e as QuotaExhaustedError).resetAt?.toISOString()).toBe("2026-12-26T20:00:00.000Z");
    expect(own).not.toHaveBeenCalled();
  });
});

describe("delivery", () => {
  it("says whether the message went out", async () => {
    expect(await voxDeliver(async () => ({ ok: true }))("x")).toBe(true);
    expect(await voxDeliver(async () => ({ ok: false, error: "x" }))("x")).toBe(false);
    expect(await voxDeliver(async () => { throw new VoxUnavailableError("x"); })("x")).toBe(false);
  });
});

describe("the process", () => {
  let root = "";
  beforeEach(() => void (root = mkdtempSync(join(tmpdir(), "vox-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("gets the request on stdin and none of our keys", async () => {
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "handler.js"), `let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>process.stdout.write(JSON.stringify({ok:true,got:JSON.parse(s),env:Object.keys(process.env)})));`);
    const r = await voxProcess(root, { ...process.env, MY_CLAUDE_HUB_KEY: "x", GITHUB_TOKEN: "x", TG_HUB_ROOT: "C:/tg" })({ type: "deliver", html: "árvíztűrő" });
    expect(r.got).toEqual({ type: "deliver", html: "árvíztűrő" });
    expect(r.env).toContain("TG_HUB_ROOT");
    expect(r.env).not.toContain("MY_CLAUDE_HUB_KEY");
    expect(r.env).not.toContain("GITHUB_TOKEN");
  });

  it("a missing or silent Vox is unavailable", async () => {
    await expect(voxProcess(root)({})).rejects.toBeInstanceOf(VoxUnavailableError);
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "handler.js"), "");
    await expect(voxProcess(root)({})).rejects.toBeInstanceOf(VoxUnavailableError);
    expect(voxEnv({ MY_CLAUDE_HUB_URL: "x", SCHED_KEY: "x", PATH: "p" })).toEqual({ PATH: "p" });
  });
});
