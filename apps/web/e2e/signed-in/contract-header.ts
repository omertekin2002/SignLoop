import { expect, type Locator, type Page } from "@playwright/test";
import { expectNoA11yViolations, waitForAnimations, type Theme } from "../axe";

// The contract page's header keeps the brief under "Export" and Re-run Analysis and Delete Contract
// under "More actions" (components/contract-header-actions.tsx). These open a menu and pick an item.

type HeaderMenu = "Export" | "More actions";

export function headerMenuTrigger(page: Page, menu: HeaderMenu): Locator {
  return page.getByRole("button", { name: menu, exact: true });
}

export async function openHeaderMenu(page: Page, menu: HeaderMenu): Promise<Locator> {
  await headerMenuTrigger(page, menu).click();
  const opened = page.getByRole("menu");
  await expect(opened).toBeVisible();
  return opened;
}

export async function closeHeaderMenu(page: Page, menu: HeaderMenu) {
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(headerMenuTrigger(page, menu)).toBeFocused();
}

export async function chooseHeaderAction(page: Page, menu: HeaderMenu, item: string) {
  const opened = await openHeaderMenu(page, menu);
  await opened.getByRole("menuitem", { name: item, exact: true }).click();
  await expect(page.getByRole("menu")).toHaveCount(0);
}

export async function downloadBrief(page: Page) {
  await chooseHeaderAction(page, "Export", "Download brief");
}

export async function rerunAnalysis(page: Page) {
  await chooseHeaderAction(page, "More actions", "Re-run Analysis");
}

// Once an analysis exists, the header has exactly one filled (`default` variant) action, Ask about
// this contract, and the two menus hold the rest; each menu passes axe while open.
export async function expectHeaderActions(page: Page, theme: Theme) {
  const header = page.locator(".app-header");
  const filled = header.locator("a.bg-primary, button.bg-primary");
  await expect(filled).toHaveCount(1);
  await expect(filled).toHaveAccessibleName("Ask about this contract");
  for (const name of ["Re-run Analysis", "Delete Contract", "Download brief", "Print brief"]) {
    await expect(header.getByRole("button", { name })).toHaveCount(0);
  }

  const exportMenu = await openHeaderMenu(page, "Export");
  await expect(exportMenu.getByRole("menuitem")).toHaveText(["Download brief", "Print brief"]);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme });
  await closeHeaderMenu(page, "Export");

  const moreMenu = await openHeaderMenu(page, "More actions");
  await expect(moreMenu.getByRole("menuitem")).toHaveText(["Re-run Analysis", "Delete Contract"]);
  await waitForAnimations(page);
  await expectNoA11yViolations(page, { theme });
  await closeHeaderMenu(page, "More actions");
}
