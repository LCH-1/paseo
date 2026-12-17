import { expect, type Locator, type Page } from "@playwright/test";

// Opens the command center using its cross-platform shortcut and returns its panel.
export async function openCommandCenter(page: Page): Promise<Locator> {
  await expect(page.getByTestId("sidebar-sessions").first()).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Control+Shift+F");
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

export async function closeCommandCenter(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible();
}
