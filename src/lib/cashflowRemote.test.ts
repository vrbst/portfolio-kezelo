import { describe, expect, it } from "vitest";
import {
  buildRemoteCashflow,
  parseRemoteCashflow,
  planRemoteCashflow,
  remapSkips,
} from "./cashflowRemote";
import { applySkips, isComplete, type CashflowItem, type CashflowMonth, type CashflowSkip } from "./cashflow";
import { cashflowImportAlerts } from "./alerts";

// Invented numbers. A payday month ends the day before the month's last working day.
const item = (id: string, over: Partial<CashflowItem> = {}): CashflowItem => ({
  id,
  month: "2026-11",
  day: "2026-11-05",
  kind: "expense",
  category: "Étel",
  huf: 1000,
  account: "Bank",
  note: "",
  ...over,
});

const file = (items: CashflowItem[], generatedAt = "2026-11-30T08:10:00.000Z") =>
  JSON.stringify(
    buildRemoteCashflow(
      generatedAt,
      [
        { month: "2026-10", end: "2026-10-29" },
        { month: "2026-11", end: "2026-11-29" },
      ],
      items,
    ),
  );

const skip = (id: string, over: Partial<CashflowSkip> = {}): CashflowSkip => ({
  id,
  month: "2026-11",
  kind: "expense",
  category: "Étel",
  huf: 1000,
  ...over,
});

describe("PocketPilot cash flow file", () => {
  it("round-trips the items and sums them into complete payday months", () => {
    const items = [
      item("a", { month: "2026-10", day: "2026-10-05", huf: 100.4 }),
      item("b", { huf: 200.3 }),
      item("c", { kind: "income", category: "Fizetés", day: "2026-10-30", huf: 900_000 }),
    ];
    const r = parseRemoteCashflow(file(items));
    expect(r.items).toEqual(items);
    expect(r.months).toEqual([
      expect.objectContaining({ month: "2026-10", expense: 100, through: "2026-10-29", end: "2026-10-29", source: "pocketpilot" }),
      expect.objectContaining({ month: "2026-11", expense: 200, income: 900_000, incomeBy: { Fizetés: 900_000 } }),
    ]);
    // Complete although the calendar month has a day left.
    expect(r.months.every(isComplete)).toBe(true);
  });

  it("keeps the pending mark and counts the pending item in its month", () => {
    const r = parseRemoteCashflow(file([item("a", { pending: true }), item("b")]));
    expect(r.items.map((i) => i.pending)).toEqual([true, undefined]);
    expect(r.months[0].expense).toBe(2000);
  });

  it("refuses a damaged or newer file", () => {
    const good = JSON.parse(file([item("a")]));
    expect(() => parseRemoteCashflow(JSON.stringify({ ...good, version: 3 }))).toThrow();
    expect(() => parseRemoteCashflow(JSON.stringify({ ...good, items: [["a", "2026-11-05", 7, 0, 0, 0, 1]] }))).toThrow();
    expect(() => parseRemoteCashflow("null")).toThrow();
  });

  it("moves 1Money skips to the matching items, equal ones one each", () => {
    const items = [item("pp:1"), item("pp:2"), item("pp:3", { huf: 5000 })];
    const moved = remapSkips([skip("old1"), skip("old2"), skip("old3"), skip("pp:3", { huf: 5000 })], items);
    expect(moved.map((s) => s.id)).toEqual(["pp:1", "pp:2", "old3", "pp:3"]);
  });

  it("replaces older months, keeps later 1Money imports and counts the lost skips", () => {
    const month = (m: string, importedAt: string): CashflowMonth => ({
      month: m,
      income: 0,
      expense: 3000,
      incomeBy: {},
      expenseBy: { Étel: 3000 },
      through: `${m}-24`,
      importedAt,
    });
    const stored = [month("2026-09", "2026-10-24T00:00:00.000Z"), month("2026-10", "2026-12-05T00:00:00.000Z"), month("2026-11", "2026-11-01T00:00:00.000Z")];
    const remote = parseRemoteCashflow(file([item("pp:1", { month: "2026-10", day: "2026-10-05" }), item("pp:2")]));
    const plan = planRemoteCashflow(remote, stored, [
      skip("old", {}),
      skip("gone", { huf: 77 }),
      skip("sept", { month: "2026-09" }),
    ]);
    expect(plan.covered).toEqual(["2026-11"]);
    expect(plan.items.map((i) => i.id)).toEqual(["pp:2"]);
    expect(plan.months.map((m) => [m.month, m.source])).toEqual([
      ["2026-09", undefined],
      ["2026-10", undefined],
      ["2026-11", "pocketpilot"],
    ]);
    expect(plan.skips.map((s) => s.id)).toEqual(["pp:2", "sept"]);
    expect(plan.dropped).toBe(1);
    expect(applySkips(plan.months, plan.skips)[2].expense).toBe(0);
  });

  it("asks about the handover, not for an export, when PocketPilot's month is missing", () => {
    const { months } = parseRemoteCashflow(file([item("pp:1")]));
    expect(cashflowImportAlerts(months, "2026-12-15")).toEqual([]);
    const [alert] = cashflowImportAlerts(months, "2027-01-02");
    expect(alert.title).toContain("PocketPilot");
    expect(alert.to).toBe("/cashflow");
  });
});
