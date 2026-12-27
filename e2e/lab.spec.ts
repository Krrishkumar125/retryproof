import { expect, test } from "@playwright/test";

test("compare effects, replay another scenario, and download evidence", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".path.fail")).toContainText("2 effects");
  await expect(page.locator(".path.pass")).toContainText("1 effect");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel("Scenario", { exact: true }).selectOption("intentional_repeat_new_key");
  await expect(page.locator(".path.pass")).toHaveCount(2);
  await page.getByLabel("Filter events").selectOption("gateway");
  await expect(page.locator("ol .agent")).toHaveCount(0);
  const file = page.waitForEvent("download");
  await page.getByText("Download both traces", { exact: false }).click();
  expect((await file).suggestedFilename()).toContain("intentional_repeat_new_key");
  await page.getByText("Run all 12 live").click();
  await expect(page.getByText("Live results from this browser.", { exact: false })).toBeVisible();
  await page.getByLabel("Find a scenario").fill("five concurrent");
  await expect(page.locator("button.grid")).toHaveCount(1);
  await page.locator("button.grid").click();
  await expect(page.locator(".path.fail")).toContainText("5 effects");
});

test("resolve a simulated crash with the provider", async ({ page }) => {
  await page.goto("/?run=c");
  await expect(page.getByText("Force retry", { exact: true })).toBeDisabled();
  await page.getByText("Check provider").click();
  await expect(page.getByText("Resolved · one refund")).toBeVisible();
});
