import { describe, expect, it } from "vitest";
import { unmatchedBrokerFlows, type BrokerFlow } from "./brokerFlows";
import { statementAlerts } from "./alerts";
import type { Transaction } from "./model";

// Invented amounts. Statement dates are local midnights, as the importers store them.
const accounts = [
  { id: "ly", provider: "lightyear" },
  { id: "mak", provider: "allamkincstar" },
];

const flow = (id: string, over: Partial<BrokerFlow> = {}): BrokerFlow => ({
  id,
  day: "2026-11-10",
  broker: "lightyear",
  out: true,
  amount: 100_000,
  currency: "HUF",
  ...over,
});

const tx = (id: string, over: Partial<Transaction> & { day?: number } = {}): Transaction => ({
  id,
  accountId: "ly",
  type: "deposit",
  currency: "HUF",
  netAmount: 100_000,
  date: new Date(2026, 10, over.day ?? 10).toISOString(),
  ...over,
});

const left = (flows: BrokerFlow[], txs: Transaction[]) => unmatchedBrokerFlows(flows, accounts, txs).map((f) => f.id);

describe("bank rows against the imported statements", () => {
  it("is fulfilled by a deposit of the same amount a few days around", () => {
    expect(left([flow("a")], [])).toEqual(["a"]);
    expect(left([flow("a")], [tx("1", { day: 7 })])).toEqual([]);
    expect(left([flow("a")], [tx("1", { day: 15 })])).toEqual([]);
    expect(left([flow("a")], [tx("1", { day: 16 })])).toEqual(["a"]);
  });

  it("counts a card deposit's fee back in", () => {
    expect(left([flow("a")], [tx("1", { netAmount: 99_400, fee: 600 })])).toEqual([]);
    expect(left([flow("a")], [tx("1", { netAmount: 99_400 })])).toEqual(["a"]);
  });

  it("needs the same broker, currency, direction and amount", () => {
    for (const other of [
      { accountId: "mak" },
      { currency: "EUR" },
      { type: "withdrawal" as const, netAmount: -100_000 },
      { netAmount: 100_002 },
    ])
      expect(left([flow("a")], [tx("1", other)])).toEqual(["a"]);
  });

  it("takes money back as a withdrawal or as the interest paid out", () => {
    const back = flow("a", { broker: "allamkincstar", out: false });
    expect(left([back], [tx("1", { accountId: "mak", type: "withdrawal", netAmount: -100_000 })])).toEqual([]);
    expect(left([back], [tx("1", { accountId: "mak", type: "interest" })])).toEqual([]);
    expect(left([back], [tx("1", { accountId: "mak" })])).toEqual(["a"]);
  });

  it("lets one transaction cover one row only, the closest day first", () => {
    const flows = [flow("early", { day: "2026-11-08" }), flow("same")];
    expect(left(flows, [tx("1")])).toEqual(["early"]);
    expect(left(flows, [tx("1"), tx("2", { day: 9 })])).toEqual([]);
  });

  it("asks for the statement, one to-do per row", () => {
    const [alert] = statementAlerts([flow("pp:a", { broker: "allamkincstar" })]);
    expect(alert.id).toBe("statement:pp:a");
    expect(alert.title).toContain("Államkincstár-kivonat");
    expect(alert.to).toBe("/import");
  });
});
