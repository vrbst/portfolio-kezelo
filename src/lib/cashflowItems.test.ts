import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CashflowItem, CashflowMonth } from "./cashflow";

// The items' table, in memory. Invented data.
const table = vi.hoisted(() => ({ items: [] as { month: string }[], writes: 0 }));
vi.mock("./db", () => ({
  db: {
    transaction: async (_mode: string, _table: unknown, run: () => Promise<void>) => run(),
    cashflowItems: {
      count: async () => table.items.length,
      toArray: async () => table.items,
      where: () => ({
        anyOf: (months: string[]) => ({
          delete: async () => {
            table.items = table.items.filter((i) => !months.includes(i.month));
          },
        }),
      }),
      bulkPut: async (items: CashflowItem[]) => {
        table.writes++;
        table.items.push(...items);
      },
    },
  },
}));

import { loadCashflow, saveCashflow } from "./cashflow";
import { importRemoteCashflow } from "./cashflowItems";
import { buildRemoteCashflow, parseRemoteCashflow } from "./cashflowRemote";

const file = (generatedAt = "2026-12-05T10:00:00.000Z") =>
  parseRemoteCashflow(
    JSON.stringify(
      buildRemoteCashflow(generatedAt, [{ month: "2026-11", end: "2026-11-29", saved: 500, free: 40_000 }], [
        { id: "pp:1", month: "2026-11", day: "2026-11-10", kind: "income", category: "Teszt", huf: 1000, account: "Teszt-Bank" },
      ]),
    ),
  );

describe("importRemoteCashflow", () => {
  beforeEach(() => {
    table.items = [];
    table.writes = 0;
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("takes an export once", async () => {
    expect(await importRemoteCashflow(file())).toBe(true);
    expect(await importRemoteCashflow(file())).toBe(false);
    expect(table.writes).toBe(1);
    expect(await importRemoteCashflow(file("2026-12-06T10:00:00.000Z"))).toBe(true);
  });

  it("reads the same export again when an older app left a field out of the stored month", async () => {
    await importRemoteCashflow(file());
    saveCashflow(loadCashflow().map(({ free: _unknown, ...m }): CashflowMonth => m));
    expect(loadCashflow()[0].free).toBeUndefined();
    expect(await importRemoteCashflow(file())).toBe(true);
    expect(loadCashflow()[0].free).toBe(40_000);
    expect(table.items).toHaveLength(1);
    expect(await importRemoteCashflow(file())).toBe(false);
  });

  it("a later 1Money import of the month is not a reason to read it again", async () => {
    await importRemoteCashflow(file());
    saveCashflow(loadCashflow().map((m) => ({ ...m, income: 7, importedAt: "2026-12-07T10:00:00.000Z", free: undefined })));
    expect(await importRemoteCashflow(file())).toBe(false);
    expect(loadCashflow()[0].income).toBe(7);
  });
});
