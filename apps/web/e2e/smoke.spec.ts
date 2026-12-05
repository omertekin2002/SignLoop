import { expect, test, type Page } from "@playwright/test";
import { expectNoA11yViolations } from "./axe";
import { expectNoCspViolations, recordCspViolations } from "./csp";
import { E2E_ORIGIN, E2E_REDIRECT_URI, E2E_WORKOS_CLIENT_ID } from "./placeholder-env";

// Keep the browser on the local server: a regression that redirects a public page to WorkOS, or
// a new third-party request, fails here instead of depending on the network.
test.beforeEach(async ({ context }) => {
  await context.route(
    (url) => url.origin !== E2E_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

test("the landing page renders and runs its client bundle without errors", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle("SignLoop");
  await expect(page.locator('textarea[aria-label="Chat message"]')).toBeVisible();
  // The hero heading's visible copy is typed out on the client (the server renders it empty, with
  // the full text only in an sr-only span), so seeing all of it proves hydration ran.
  await expect(page.locator('h1 span[aria-hidden="true"]').first()).toContainText("Not guesswork.");
  expect(pageErrors).toEqual([]);
});

const SAMPLE_BANNER = "This is a fictional sample agreement";

async function acceptPrivacyNotice(page: Page) {
  const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
  await notice.getByRole("button", { name: "I Understand and Accept" }).click();
  await expect(notice).toBeHidden();
}

// Lands on /sample from a landing link, with the sample's banner and its way back to uploading.
async function expectSamplePage(page: Page) {
  await expect(page).toHaveURL(`${E2E_ORIGIN}/sample`);
  const banner = page.getByRole("region", { name: SAMPLE_BANNER });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link", { name: "Upload your own" })).toHaveAttribute("href", "/sign-in");
}

test("the hero's sample link is revealed with the hero copy and leads to /sample", async ({ page }) => {
  // Hold the page's timers so the heading is not typed out yet: the copy under it is still hidden.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await page.goto("/");
  await expect(page.locator('textarea[aria-label="Chat message"]')).toBeVisible();
  const heroLink = page.locator('section[data-stage="0"] a[href="/sample"]');
  await expect(heroLink).toHaveCount(1);
  // Transparent and `visibility: hidden`, so it is neither seen nor reachable with Tab.
  await expect(heroLink).toBeHidden();
  await expect(heroLink).toHaveCSS("visibility", "hidden");

  await page.clock.resume();
  await expect(page.locator('h1 span[aria-hidden="true"]').first()).toContainText("Not guesswork.");
  await acceptPrivacyNotice(page);
  const link = page.getByRole("link", { name: "See a sample contract first" });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "/sample");
  // The hero has no filled button of its own.
  await expect(page.locator('section[data-stage="0"] .bg-primary')).toHaveCount(0);
  await link.click();
  await expectSamplePage(page);
});

test("the final landing section links to /sample beside its one filled button", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator('h1 span[aria-hidden="true"]').first()).toContainText("Not guesswork.");
  await acceptPrivacyNotice(page);

  const finalSection = page.locator('section[data-stage="5"]');
  const link = finalSection.getByRole("link", { name: "See a sample contract", exact: true });
  await link.scrollIntoViewIfNeeded();
  await expect(link).toBeInViewport();
  await expect(finalSection.getByRole("button", { name: "Start a review" })).toBeVisible();
  // "Start a review" stays the section's only filled primary.
  await expect(finalSection.locator(".bg-primary")).toHaveCount(1);
  await expect(finalSection.locator(".bg-primary")).toHaveText("Start a review");
  await link.click();
  await expectSamplePage(page);
});

test("signed out, the Contracts tab links to /sample and the Projects tab doesn't", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator('h1 span[aria-hidden="true"]').first()).toContainText("Not guesswork.");
  await acceptPrivacyNotice(page);
  await page.getByRole("button", { name: "Open sidebar" }).click();

  await page.getByRole("button", { name: "Contracts", exact: true }).click();
  const heading = page.getByRole("heading", { name: "Log in to use contracts" });
  await expect(heading).toBeVisible();
  const loginState = heading.locator("..");
  const link = loginState.getByRole("link", { name: "See a sample contract" });
  await expect(link).toHaveAttribute("href", "/sample");
  // "Log in" stays the state's only filled primary.
  await expect(loginState.locator(".bg-primary")).toHaveCount(1);
  await expect(loginState.locator(".bg-primary")).toHaveText("Log in");
  await expectNoA11yViolations(page, { theme: "dark" });

  await page.getByRole("button", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Log in to use projects" })).toBeVisible();
  await expect(page.getByRole("link", { name: "See a sample contract" })).toHaveCount(0);

  await page.getByRole("button", { name: "Contracts", exact: true }).click();
  await link.click();
  await expectSamplePage(page);
});

test("the privacy policy is public", async ({ page, request }) => {
  const direct = await request.get("/privacy", { maxRedirects: 0 });
  expect(direct.status()).toBe(200);

  const response = await page.goto("/privacy");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
  // Account deletion is self-serve in Settings, not a public GitHub issue.
  const deletion = page.locator("p", { hasText: "To delete your account entirely" });
  await expect(deletion.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
  await expect(deletion).not.toContainText("GitHub");
  // So is getting a copy of your data.
  const copy = page.locator("p", { hasText: "To download everything in your account" });
  await expect(copy.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings");
});

test("responses carry the security headers from next.config.js", async ({ request }) => {
  const response = await request.get("/");
  expect(response.status()).toBe(200);
  const headers = response.headers();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
  expect(headers["permissions-policy"]).toBe("camera=(), geolocation=(), microphone=()");
  // Report-only until production reports are clean; nothing enforces a policy yet.
  const policy = headers["content-security-policy-report-only"] ?? "";
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline';",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "report-uri /api/csp-report",
  ])
    expect(policy).toContain(directive);
  // A production build never allows eval().
  expect(policy).not.toContain("'unsafe-eval'");
  expect(headers).not.toHaveProperty("content-security-policy");
});

test("the landing page raises no CSP violations, through the whole 3D scroll", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await page.goto("/");
  await expect(page.locator('h1 span[aria-hidden="true"]').first()).toContainText("Not guesswork.");
  const notice = page.getByRole("alertdialog", { name: "SignLoop Privacy Notice" });
  await notice.getByRole("button", { name: "I Understand and Accept" }).click();
  await expect(notice).toBeHidden();
  // The constellation morphs through its shapes as the landing page scrolls.
  for (let step = 0; step < 12; step++) {
    await page.mouse.wheel(0, 800);
    await page.waitForTimeout(100);
  }
  await page.getByRole("button", { name: "Open sidebar" }).click();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expectNoCspViolations(violations, "/");
});

test("the privacy policy raises no CSP violations", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expectNoCspViolations(violations, "/privacy");
});

// Proves the two tests above can fail: a blocked source is recorded and reported to the endpoint.
test("a CSP violation is recorded and reported to /api/csp-report", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();

  const reported = page.waitForResponse(
    (response) => response.url() === `${E2E_ORIGIN}/api/csp-report`,
  );
  await page.evaluate(() => {
    const image = new Image();
    image.src = "https://csp-test.invalid/pixel.png?private=1";
  });
  const response = await reported;
  expect(response.status()).toBe(204);
  expect(response.request().headers()["content-type"]).toBe("application/csp-report");
  expect(violations).toEqual([
    expect.objectContaining({
      directive: "img-src",
      blocked: "https://csp-test.invalid/pixel.png?private=1",
    }),
  ]);
});

for (const path of ["/dashboard", "/sign-in"]) {
  test(`unauthenticated ${path} redirects to WorkOS sign-in`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect([302, 303, 307]).toContain(response.status());

    const location = new URL(response.headers()["location"] ?? "", E2E_ORIGIN);
    expect(location.origin).toBe("https://api.workos.com");
    expect(location.pathname).toBe("/user_management/authorize");
    expect(location.searchParams.get("client_id")).toBe(E2E_WORKOS_CLIENT_ID);
    expect(location.searchParams.get("redirect_uri")).toBe(E2E_REDIRECT_URI);
  });
}

for (const path of ["/api/usage", "/api/contracts", "/api/account/export", "/api/uploads"]) {
  test(`unauthenticated GET ${path} returns a JSON 401`, async ({ request }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  });
}

test("unauthenticated POST /api/uploads issues no upload token", async ({ request }) => {
  const response = await request.post("/api/uploads", {
    data: {
      type: "blob.generate-client-token",
      payload: {
        pathname: "uploads/0b6c3c1e-8d7a-4f2b-9c1d-2e3f4a5b6c7d",
        clientPayload: JSON.stringify({ contractId: "11e3e947-f71f-4ecd-a901-adbf24edbb8a" }),
        multipart: false,
      },
    },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("unauthenticated DELETE /api/account returns a JSON 401", async ({ request }) => {
  const response = await request.delete("/api/account", {
    data: { confirm: "DELETE" },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("unauthenticated PATCH /api/contracts/:id returns a JSON 401", async ({ request }) => {
  const response = await request.patch(
    "/api/contracts/11e3e947-f71f-4ecd-a901-adbf24edbb8a",
    { data: { jurisdiction: "Ontario" }, maxRedirects: 0 },
  );
  expect(response.status()).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});
