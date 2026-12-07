import { describe, expect, it } from "vitest";
import { contextAt } from "./testContext";
import { lightyearFeeLines, monthlyText } from "./reports";
import type { FeeEntry } from "../../src/lib/fees";

// Invented fees; the context is the invented portfolio's.
const fee = (at: string, kind: string, amount: number): FeeEntry => ({ at, account: "a", kind, amount, currency: "HUF" });

describe("Lightyear fees in the monthly report", () => {
  const ctx = contextAt([2026, 10, 30, 10]);
  const month = new Date(2026, 8, 30); // the report is on September

  it("says nothing without the connector's file or without a fee", () => {
    expect(lightyearFeeLines(ctx, month)).toEqual([]);
    expect(lightyearFeeLines({ ...ctx, lightyearFees: [] }, month)).toEqual([]);
  });

  it("gives the month's fee, the year so far and the biggest kind", () => {
    const withFees = {
      ...ctx,
      lightyearFees: [
        fee(new Date(2026, 8, 3, 10).toISOString(), "CONVERSION_FEE", 1000),
        fee(new Date(2026, 8, 10, 10).toISOString(), "EXECUTION_FEE", 500),
        fee(new Date(2026, 1, 3, 10).toISOString(), "CONVERSION_FEE", 700),
        fee(new Date(2025, 8, 3, 10).toISOString(), "CONVERSION_FEE", 9999),
      ],
    };
    const text = lightyearFeeLines(withFees, month).join("\n");
    expect(text).toContain("Lightyear-díjak");
    expect(text.replace(/\s/g, " ")).toMatch(/1s?500 Ft ebben a hónapban, 2s?200 Ft idén eddig/);
    expect(text).toContain("átváltási díj");
    expect(monthlyText(withFees)).toContain("Lightyear-díjak");
    expect(monthlyText(ctx)).not.toContain("Lightyear-díjak");
  });
});
