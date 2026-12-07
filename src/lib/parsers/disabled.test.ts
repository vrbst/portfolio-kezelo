import { describe, expect, it } from "vitest";
import { ImportDisabledError, parseFiles } from "./index";

const csv = (name: string, text: string) => new File([text], name, { type: "text/csv" });

describe("disabled statement imports", () => {
  it("refuses a 1Money export with the reason", async () => {
    const f = csv("1Money_x.csv", '"DÁTUM","TÍPUS","FIÓKBÓL","FIÓKBA/KATEGÓRIÁHOZ","ÖSSZEG","VALUTA","ÖSSZEG 2","VALUTA 2","CÍMKÉK","MEGJEGYZÉSEK:"\n');
    await expect(parseFiles([f])).rejects.toThrow(ImportDisabledError);
    await expect(parseFiles([f])).rejects.toThrow(/PocketPilot/);
  });
  it("refuses a Lightyear statement, even in a batch with other files", async () => {
    const f = csv("AccountStatement-LY-TEST1-2026.csv", '"Date","Reference","Ticker","ISIN","Type","Net Amt."\n');
    await expect(parseFiles([f, csv("x.csv", "semmi")])).rejects.toThrow(/Lightyear-connector/);
  });
  it("an unknown CSV is still only a warning", async () => {
    const r = await parseFiles([csv("x.csv", "semmi")]);
    expect(r.warnings.join(" ")).toContain("ismeretlen CSV formátum");
  });
});
