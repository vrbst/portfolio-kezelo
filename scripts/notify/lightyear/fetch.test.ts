import { describe, expect, it } from "vitest";
import { lightyearPrompt } from "./fetch";

describe("the Lightyear prompt", () => {
  it("asks for the daily values only when windows are wanted (regression: the step was missing, the model never asked)", () => {
    const w = { from: "2026-01-01", to: "2026-12-08" };
    expect(lightyearPrompt(w)).not.toContain("getBalanceHistory");
    const p = lightyearPrompt({ ...w, history: [{ from: "2026-12-01", to: "2026-12-06" }] });
    expect(p).toContain("mcp__lightyear__getBalanceHistory");
    expect(p).toContain('from = "2026-12-01", to = "2026-12-06"');
  });
});
