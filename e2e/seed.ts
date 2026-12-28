import type { Page } from "@playwright/test";
import {
  fixtureBondRates,
  fixtureCashflow,
  fixtureCashflowItems,
  fixtureHistory,
  fixturePriceFile,
  fixtureSnapshot,
} from "../src/test/fixture";

export const NOW = new Date("2026-10-14T10:00:00+02:00");
export const DAY = "2026-10-14";

/** Planning prefs → the localStorage keys the app reads (see src/lib/prefs.ts). */
const PREF_KEYS: Record<string, string> = {
  savings: "pf-savings",
  glidePath: "pf-glidepath",
  brokerFees: "pf-broker-fees",
  accountLimits: "pf-account-limits",
  purchaseAccounts: "pf-purchase-accounts",
  income: "pf-income",
};

/** The app on the invented portfolio: fixed clock, no network. Returns the page's errors as they come. */
export async function openSeeded(page: Page, opts: { privacy?: boolean; sync?: boolean } = {}) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    // The cut-off network (Yahoo, proxy, GitHub) is on purpose, not an error.
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
  });

  // Start the browser's clock at NOW and let it run: a fixed clock would
  // freeze the animations (a page stuck at opacity 0 hides everything).
  await page.clock.install({ time: NOW });
  await page.clock.resume();
  // Only the app itself: no Yahoo, no proxy, no GitHub. The committed price
  // files are served from the fixture.
  const history = fixtureHistory(DAY);
  for (const k of Object.keys(history.prices)) history.prices[k] = history.prices[k].filter(([d]) => d < DAY);
  history.fx.EUR = history.fx.EUR.filter(([d]) => d < DAY);
  const priceFile = fixturePriceFile(history);
  await page.route(/^https?:\/\/(?!localhost)/, (r) => r.abort());
  await page.route("**/prices.json*", (r) => r.fulfill({ json: priceFile }));
  await page.route("**/history.json*", (r) => r.fulfill({ json: history }));
  await page.route("**/bond-rates.json*", (r) => r.fulfill({ json: fixtureBondRates() }));

  // Let the app create its IndexedDB, then fill it and the prefs, and reload.
  await page.goto("./");
  await page.waitForLoadState("networkidle");
  const snap = fixtureSnapshot();
  await page.evaluate(
    async ({ snap, prefKeys, privacy, sync, cashflow, cashflowItems }) => {
      const db: IDBDatabase = await new Promise((res, rej) => {
        const r = indexedDB.open("portfolio");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const tx = db.transaction(["accounts", "instruments", "transactions", "meta", "cashflowItems"], "readwrite");
      for (const it of cashflowItems) tx.objectStore("cashflowItems").put(it);
      for (const a of snap.accounts) tx.objectStore("accounts").put(a);
      for (const i of snap.instruments) tx.objectStore("instruments").put(i);
      for (const t of snap.transactions) tx.objectStore("transactions").put(t);
      tx.objectStore("meta").put({ key: "goals", value: snap.goals ?? [] });
      tx.objectStore("meta").put({ key: "reminders", value: snap.reminders ?? [] });
      await new Promise((res, rej) => {
        tx.oncomplete = () => res(null);
        tx.onerror = () => rej(tx.error);
      });
      db.close();
      for (const [kind, key] of Object.entries(prefKeys)) {
        const p = (snap.prefs as Record<string, { updatedAt: string; value: unknown }>)[kind];
        if (!p) continue;
        localStorage.setItem(key, JSON.stringify(p.value));
        localStorage.setItem(`${key}-updated`, p.updatedAt);
      }
      localStorage.setItem("pf-cashflow", JSON.stringify(cashflow));
      localStorage.setItem("pf-cashflow-updated", "2026-10-02T08:00:00.000Z");
      localStorage.setItem("pf-privacy", privacy ? "1" : "0");
      if (sync)
        localStorage.setItem("portfolio.syncConfig", JSON.stringify({ token: "t", owner: "teszt", repo: "adat", path: "data.json" }));
    },
    { snap, prefKeys: PREF_KEYS, privacy: !!opts.privacy, sync: !!opts.sync, cashflow: fixtureCashflow(), cashflowItems: fixtureCashflowItems() },
  );
  await page.reload();
  await page.waitForLoadState("networkidle");
  return errors;
}
