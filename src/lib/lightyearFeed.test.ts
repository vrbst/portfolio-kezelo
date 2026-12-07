import { describe, expect, it } from "vitest";
import { excludeSwitched } from "./lightyearFeed";
import { emptyParsed } from "./parsers/types";
import type { Account, Transaction } from "./model";

const acc = (id: string, lightyearId?: string) => ({ id, name: id, provider: "lightyear", ...(lightyearId ? { lightyearId } : {}) }) as Account;
const tx = (accountId: string) => ({ id: `t-${accountId}`, accountId }) as Transaction;

describe("excludeSwitched", () => {
  it("drops the statement rows of a switched-on account and says so", () => {
    const parsed = { ...emptyParsed("Lightyear"), transactions: [tx("A"), tx("B")] };
    const out = excludeSwitched(parsed, [acc("A", "ly-1"), acc("B")]);
    expect(out.transactions.map((t) => t.accountId)).toEqual(["B"]);
    expect(out.warnings.join(" ")).toContain("A");
  });
  it("leaves everything alone when nothing is switched on", () => {
    const parsed = { ...emptyParsed("Lightyear"), transactions: [tx("A")] };
    expect(excludeSwitched(parsed, [acc("A")])).toBe(parsed);
  });
});
