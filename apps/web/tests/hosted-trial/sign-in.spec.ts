import { chmodSync, readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { z } from "zod";

// Signs trial owners in on one deployment through AuthKit's hosted page (WP6 §3.4), as the
// signed-in suite does (e2e/signed-in/sign-in.setup.ts): credentials go through CDP
// Input.insertText, so no step, title or report holds them. The protection bypass is added only to
// requests for the deployment's own host, never to *.authkit.app. Each storage state is written
// mode 600 into the trial's private state directory.

const Manifest = z.object({
  origin: z.url(),
  bypassFile: z.string().nullable(),
  entries: z.array(
    z.object({
      owner: z.enum(["A", "B", "C", "D", "E", "F"]),
      email: z.email(),
      passwordFile: z.string(),
      statePath: z.string(),
    }),
  ),
});

// eslint-disable-next-line turbo/no-undeclared-env-vars -- set by the driver for this process only.
const manifest = Manifest.parse(JSON.parse(readFileSync(process.env.HOSTED_TRIAL_SIGNIN ?? "", "utf8")));
const origin = new URL(manifest.origin).origin;
const host = new URL(origin).host;

async function enterUnreported(page: Page, field: Locator, text: string) {
  await field.focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.insertText", { text });
  await cdp.detach();
  await expect(field).not.toBeEmpty();
}

for (const entry of manifest.entries) {
  test(`owner ${entry.owner} signs in`, async ({ browser }) => {
    const context = await browser.newContext();
    if (manifest.bypassFile) {
      const bypass = readFileSync(manifest.bypassFile, "utf8").trim();
      await context.route(`https://${host}/**`, (route) =>
        route.continue({
          headers: { ...route.request().headers(), "x-vercel-protection-bypass": bypass, "x-vercel-set-bypass-cookie": "true" },
        }),
      );
    }
    const page = await context.newPage();
    await page.goto(`${origin}/sign-in`);
    await expect(page).toHaveURL(/\.authkit\.app\//);
    await enterUnreported(page, page.getByRole("textbox", { name: "Email" }), entry.email);
    await page.getByRole("button", { name: "Continue with email" }).click();
    await enterUnreported(page, page.getByRole("textbox", { name: "Password" }), readFileSync(entry.passwordFile, "utf8").trim());
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(`${origin}/dashboard`, { timeout: 90_000 });
    const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
    if (await notice.isVisible().catch(() => false)) {
      await notice.getByRole("button", { name: "I Understand and Accept" }).click();
      await expect(notice).toBeHidden();
    }
    await context.storageState({ path: entry.statePath });
    chmodSync(entry.statePath, 0o600);
    await context.close();
  });
}
