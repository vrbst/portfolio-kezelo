import { afterEach, describe, expect, it } from "vitest";
import { leftoverOffer, type CashflowMonth } from "./cashflow";
import { leftoverAlerts, leftoverMonth, leftoverTitle, offerText } from "./leftover";
import { setMonthStarts } from "./monthStarts";
import type { Reminder } from "./alerts";

// Invented numbers.
const month = (over: Partial<CashflowMonth> = {}): CashflowMonth => ({
  month: "2026-12",
  income: 500_000,
  expense: 300_000,
  incomeBy: {},
  expenseBy: {},
  through: "2026-12-22",
  end: "2026-12-22",
  importedAt: "2026-12-23T08:00:00.000Z",
  source: "pocketpilot",
  saved: 150_000,
  ...over,
});
const noon = (day: string) => new Date(`${day}T12:00:00`);

describe("the leftover offered from PocketPilot", () => {
  afterEach(() => void setMonthStarts({}));

  it("is income − spending − put aside, of a closed month only", () => {
    expect(leftoverOffer([month()], "2026-12")?.huf).toBe(50_000);
    expect(leftoverOffer([month({ saved: -20_000 })], "2026-12")?.huf).toBe(220_000);
    expect(leftoverOffer([month({ saved: 400_000 })], "2026-12")?.huf).toBe(0);
    for (const m of [month({ through: "2026-12-20" }), month({ saved: undefined }), month({ source: undefined })])
      expect(leftoverOffer([m], "2026-12")).toBeUndefined();
    expect(leftoverOffer([month()], "2026-11")).toBeUndefined();
  });

  it("prefers the money really on the accounts, and says what the month brought", () => {
    const offer = leftoverOffer([month({ free: 480_000.7 })], "2026-12")!;
    expect([offer.huf, offer.balance]).toEqual([480_000, true]);
    expect(offerText(offer).replace(/\s/g, " ")).toContain("megtakarítása 200 000 Ft, ebből már félretéve 150 000 Ft");
    expect(leftoverOffer([month({ free: -5 })], "2026-12")?.huf).toBe(0);
    setMonthStarts({ "2027-01": "2026-12-28" });
    const [alert] = leftoverAlerts(() => offer, [], noon("2026-12-28"));
    expect([alert.id, alert.title.replace(/\s/g, " ")]).toEqual(["leftover-free:2026-12", "480 000 Ft áll szabadon a számláidon – 2026. december"]);
  });

  it("takes off what was put aside since the close, never adding what came back", () => {
    const next = (saved: number) => month({ month: "2027-01", through: "2026-12-27", end: "2027-01-28", saved });
    const closed = month({ free: 480_000 });
    const offer = leftoverOffer([closed, next(300_000)], "2026-12")!;
    expect([offer.huf, offer.since]).toEqual([180_000, 300_000]);
    expect(offerText(offer).replace(/\s/g, " ")).toContain("a zárás óta félretett 300 000 Ft már levonva");
    expect(leftoverOffer([closed, next(-50_000)], "2026-12")?.huf).toBe(480_000);
    expect(offerText(leftoverOffer([closed, next(0)], "2026-12")!)).not.toContain("levonva");
    // Without the balance the month's own figures stay.
    expect(leftoverOffer([month(), next(300_000)], "2026-12")?.huf).toBe(50_000);
  });

  it("raises one to-do from the payday until it is recorded or a week is over", () => {
    setMonthStarts({ "2027-01": "2026-12-28" });
    const alerts = (day: string, reminders: Reminder[] = [], m = month()) =>
      leftoverAlerts((k) => leftoverOffer([m], k), reminders, noon(day)).map((a) => a.id);
    expect(alerts("2026-12-27")).toEqual([]);
    for (const day of ["2026-12-28", "2026-12-31", "2027-01-04"]) expect(alerts(day)).toEqual(["leftover:2026-12"]);
    expect(alerts("2027-01-05")).toEqual([]);
    expect(alerts("2026-12-28", [], month({ saved: 199_500 }))).toEqual([]);
    const done: Reminder = { id: "x", createdAt: "", severity: "info", title: leftoverTitle(leftoverMonth(noon("2026-12-28")), 50_000) };
    expect(alerts("2026-12-28", [done])).toEqual([]);
  });
});
