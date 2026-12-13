import { expect, test } from "@playwright/test";
import { THEMES, expectNoA11yViolations, startInTheme } from "./axe";
import { E2E_ORIGIN } from "./placeholder-env";

test.beforeEach(async ({ context }) => {
  await context.route(
    (url) => url.origin !== E2E_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

for (const theme of THEMES) {
  test.describe(`${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await startInTheme(page, theme);
    });

    test("the landing page has no serious accessibility violations", async ({ page }) => {
      await page.goto("/");
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Know what\s*you sign\./);
      await expectNoA11yViolations(page, { theme, structure: true });
      await page.getByRole("region", { name: "Overview" })
        .getByRole("link", { name: "Start a review" }).click();
      // At the boundary to the workspace, check the notice before accepting it.
      const notice = page.getByRole("alertdialog", {
        name: "SignLoop Privacy Notice",
      });
      await expect(notice).toBeVisible();
      await expectNoA11yViolations(page, { theme });

      await notice.getByRole("button", { name: "I Understand and Accept" }).click();
      await expect(notice).toBeHidden();
      await expectNoA11yViolations(page, { theme });

      // The signed-out workspace includes temporary chat and the sidebar.
      await page.getByRole("button", { name: "Open sidebar" }).click();
      await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
      await expectNoA11yViolations(page, { theme });
    });

    test("the privacy policy has no serious accessibility violations", async ({ page }) => {
      await page.goto("/privacy");
      await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
      await expectNoA11yViolations(page, { theme });
    });
  });
}
