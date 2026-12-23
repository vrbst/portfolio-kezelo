import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { effectiveMonthKey } from "./goals";
import { leftoverMonth, leftoverRefs } from "./leftover";
import { isMonthStarts, setMonthStarts } from "./monthStarts";
import { paydayList } from "./savings";
import { buildRemoteCashflow, parseRemoteCashflow } from "./cashflowRemote";
import { toLocalDay } from "./day";

const noon = (day: string) => new Date(`${day}T12:00:00`);

describe("a month's first day chosen in PocketPilot", () => {
  beforeEach(() => void setMonthStarts({}));
  afterEach(() => void setMonthStarts({}));

  it("an early January takes the days from it, other months keep the last working day", () => {
    expect(effectiveMonthKey("2026-12-23")).toBe("2026-12");
    expect(setMonthStarts({ "2027-01": "2026-12-23" })).toBe(true);
    expect(setMonthStarts({ "2027-01": "2026-12-23" })).toBe(false);
    expect(["2026-11-30", "2026-12-22", "2026-12-23", "2026-12-31", "2027-01-28", "2027-01-29"].map(effectiveMonthKey)).toEqual([
      "2026-12", "2026-12", "2027-01", "2027-01", "2027-01", "2027-02",
    ]);
    expect(paydayList(noon("2026-12-01"), noon("2027-01-31").getTime())).toEqual(["2026-12-23", "2027-01-29"]);
    expect(paydayList(noon("2026-12-23"), noon("2027-01-31").getTime())).toEqual(["2027-01-29"]);
  });

  it("a late start leaves the first days with the previous month", () => {
    setMonthStarts({ "2027-01": "2027-01-05" });
    expect(["2026-12-31", "2027-01-04", "2027-01-05"].map(effectiveMonthKey)).toEqual(["2026-12", "2026-12", "2027-01"]);
    expect(paydayList(noon("2027-01-02"), noon("2027-01-31").getTime())).toEqual(["2027-01-05", "2027-01-29"]);
    // A week to decide after the payday.
    expect([leftoverMonth(noon("2027-01-12")).key, leftoverMonth(noon("2027-01-13")).key]).toEqual(["2026-12", "2027-01"]);
  });

  it("the leftover closes on the chosen day", () => {
    setMonthStarts({ "2027-01": "2026-12-23" });
    const now = noon("2026-12-23");
    expect(leftoverMonth(now)).toMatchObject({ key: "2026-12", payday: "2026-12-23" });
    const { close, next } = leftoverRefs(now);
    expect([toLocalDay(close), effectiveMonthKey(close), effectiveMonthKey(next)]).toEqual(["2026-12-22", "2026-12", "2027-01"]);
  });

  it("travels in the cash flow file; an older file has none, a damaged one is refused", () => {
    const at = "2026-12-23T10:00:00.000Z";
    expect(parseRemoteCashflow(JSON.stringify(buildRemoteCashflow(at, [], [], [], { "2027-01": "2026-12-23" }))).monthStarts).toEqual({
      "2027-01": "2026-12-23",
    });
    expect(parseRemoteCashflow(JSON.stringify(buildRemoteCashflow(at, [], []))).monthStarts).toEqual({});
    expect(isMonthStarts({ "2027-01": "soon" })).toBe(false);
  });
});
