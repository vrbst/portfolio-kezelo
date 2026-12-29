import { expect, test, type Page } from "@playwright/test";
import { savingsGoals } from "../src/test/fixture";
import { openSeeded } from "./seed";

// The second interface (#/horizont). That it renders, fits the screen and
// hides everything in privacy mode is checked with the other pages in app.spec.

async function open(page: Page) {
  const errors = await openSeeded(page);
  await page.goto("./#/horizont");
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.locator(".hz-num").first()).toBeVisible();
  return errors;
}

test("each scale answers its own question; the original interface is one link away", async ({ page }) => {
  const errors = await open(page);
  for (const [tab, question] of [
    ["Hónap", "Hova megy az e havi pénz?"],
    ["Év", "Mi jön egy éven belül?"],
    ["Pálya", "Célba érek?"],
    ["Ma", "Mi a dolgom ma?"],
  ]) {
    await page.getByRole("tab", { name: tab }).click();
    await expect(page.getByRole("heading", { name: question })).toBeVisible();
  }
  await page.getByRole("link", { name: "Klasszikus nézet" }).click();
  await expect(page.getByRole("heading", { name: "Áttekintés" }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("the forecast is the Forecast page's own number", async ({ page }) => {
  await open(page);
  await page.getByRole("tab", { name: "Pálya" }).click();
  const row = page.locator(".hz-lines li", { hasText: "Várható érték" }).locator(".amt");
  const here = (await row.textContent({ timeout: 10_000 }))!.replace(/\s/g, " ");
  const then = (await page.locator(".hz-lines li", { hasText: "Akkori forintban" }).locator(".amt").textContent())!.replace(/\s/g, " ");
  await page.goto("./#/forecast");
  await expect(page.getByTestId("forecast-answer")).toContainText(`kb. ${here}`);
  await expect(page.getByTestId("forecast-nominal")).toContainText(`Akkori forintban kb. ${then}`);
});

test("changing between the two interfaces does not start the app again", async ({ page }) => {
  await open(page);
  const again: string[] = [];
  page.on("request", (r) => /(prices|history)\.json/.test(r.url()) && again.push(r.url()));
  await page.getByRole("link", { name: "Klasszikus nézet" }).click();
  await expect(page.getByRole("heading", { name: "Áttekintés" }).first()).toBeVisible();
  await page.waitForTimeout(1000);
  expect(again).toEqual([]);
});

test("the wheel zooms only where the page itself does not scroll", async ({ page }) => {
  const wheel = async () => {
    const box = (await page.getByRole("slider").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(400);
  };
  await page.setViewportSize({ width: 1366, height: 600 });
  await open(page);
  await wheel();
  await expect(page.getByRole("tab", { name: "Ma" })).toHaveAttribute("aria-selected", "true");
  await page.setViewportSize({ width: 1366, height: 900 });
  await wheel();
  await expect(page.getByRole("tab", { name: "Hónap" })).toHaveAttribute("aria-selected", "true");
});

test("reading a day off the curve stays until the pointer leaves", async ({ page }) => {
  await open(page);
  await page.getByRole("tab", { name: "Pálya" }).click();
  await expect(page.locator(".hz-lines").first()).toBeVisible({ timeout: 10_000 });
  const stage = page.getByRole("slider");
  await stage.focus();
  await page.keyboard.press("ArrowRight");
  const read = page.locator(".hz-read");
  await expect(read).toHaveAttribute("data-reading", "");
  await expect(read.locator('[data-part="value"]')).toContainText("M Ft");
  // On this scale the same day is there in its own forint too.
  await expect(read.locator('[data-part="own"]')).toBeVisible();
  await expect(read.locator('[data-part="own"]')).toContainText("M Ft");
  // A recalculation loop once cleared it at the next render.
  await page.waitForTimeout(600);
  await expect(read).toHaveAttribute("data-reading", "");
  await page.keyboard.press("Escape");
  await expect(read).not.toHaveAttribute("data-reading", "");
});

test("at rest nothing is drawn or recalculated", async ({ page }) => {
  await page.addInitScript(() => {
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...a) {
      const w = window as unknown as { draws?: number };
      w.draws = (w.draws ?? 0) + 1;
      return clear.apply(this, a);
    };
  });
  await open(page);
  await page.getByRole("tab", { name: "Pálya" }).click();
  await expect(page.locator(".hz-lines").first()).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(800);
  const draws = () => page.evaluate(() => (window as unknown as { draws: number }).draws);
  const before = await draws();
  expect(before).toBeGreaterThan(0);
  await page.waitForTimeout(1200);
  expect(await draws()).toBe(before);
});

test("the day's panel lists every holding with its price and quantity", async ({ page }) => {
  await open(page);
  const vwce = page.locator(".hz-held li", { hasText: "VWCE" });
  await expect(vwce).toContainText(/\d,\d{4} db × \d+,\d{2}\s(€|EUR)/);
  await expect(page.locator(".hz-held li", { hasText: "Fix Magyar Állampapír" })).toContainText(/névérték 2\s500\s000\sFt/);
});

test("privacy mode hides the amounts and goal names on every scale", async ({ page }) => {
  await openSeeded(page, { privacy: true });
  await page.goto("./#/horizont");
  await page.reload();
  const names = savingsGoals().map((g) => g.name);
  for (const tab of ["Ma", "Hónap", "Év", "Pálya"]) {
    await page.getByRole("tab", { name: tab }).click();
    // The forecast arrives later than the rest.
    if (tab === "Pálya") await expect(page.locator(".hz-lines").first()).toBeVisible({ timeout: 10_000 });
    const found = await page.evaluate((names) => {
      const open: string[] = [];
      let hidden = 0;
      const walker = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.textContent ?? "";
        if (!/\d[\d\s.,]*\s?(M\s)?(Ft|€)/.test(text) && !names.some((g) => text.includes(g))) continue;
        // Market prices are not personal.
        if (n.parentElement?.closest('[data-privacy="public"]')) continue;
        const cover = n.parentElement?.closest(".amt, .priv");
        if (cover && getComputedStyle(cover).filter.includes("blur")) hidden++;
        else open.push(text);
      }
      return { open, hidden };
    }, names);
    expect(found.open, tab).toEqual([]);
    expect(found.hidden, `${tab}: something to hide`).toBeGreaterThan(0);
  }
});
