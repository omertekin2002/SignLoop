import { expect, test, type Page } from "@playwright/test";
import { expectNoA11yViolations } from "./axe";
import { expectNoCspViolations, recordCspViolations } from "./csp";
import { E2E_ORIGIN, E2E_REDIRECT_URI, E2E_WORKOS_CLIENT_ID } from "./placeholder-env";
import { STUB_PAYEE } from "./stub-model-server";

// Keep the browser on the local server: a regression that redirects a public page to WorkOS, or
// a new third-party request, fails here instead of depending on the network.
test.beforeEach(async ({ context }) => {
  await context.route(
    (url) => url.origin !== E2E_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
});

async function expectScrollButton(page: Page) {
  const button = page.locator("footer").getByRole("button");
  await expect(button).toHaveText("Scroll to explore");
  await expect(button).toBeInViewport();
  const offset = await button.evaluate((element) => {
    const { left, width } = element.getBoundingClientRect();
    return Math.abs(left + width / 2 - window.innerWidth / 2);
  });
  expect(offset).toBeLessThan(1);
  return button;
}

test("the landing page renders and runs its client bundle without errors", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveTitle("SignLoop");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Know what\s*you sign\./);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Switch to light mode" })).toBeEnabled();
  const scroll = await expectScrollButton(page);
  await scroll.click();
  await expect(page.getByRole("region", { name: "Fine print" })).toBeInViewport({ ratio: 0.99 });
  expect(pageErrors).toEqual([]);
});

const SAMPLE_BANNER = "This is a fictional sample agreement";

// AuthKit reads the session with a server action after hydration. Hold that action until the
// visitor has interacted, then check the choice again once the session has settled.
for (const path of ["/", "/sample"]) {
  test(`${path} keeps an early selection when the session finishes loading`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let waiting = false;
    await page.route(path, async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.headers()["next-action"]) {
        waiting = true;
        await gate;
      }
      await route.continue();
    });

    const expectSelection = () => path === "/"
      ? expect(page.getByRole("region", { name: "Fine print" })).toBeInViewport({ ratio: 0.99 })
      : expect(page.locator("#your-party").getByRole("status")).toHaveText(`You are ${STUB_PAYEE}.`);
    try {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await expect.poll(() => waiting).toBe(true);
      if (path === "/") await page.getByRole("button", { name: "Scroll to explore" }).click();
      else await page.getByRole("radio", { name: STUB_PAYEE }).click();
      await expectSelection();
    } finally {
      release();
    }
    await page.waitForLoadState("networkidle");
    await expectSelection();
  });
}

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

test("the sample can be read from the intro without entering the workspace", async ({ page }) => {
  await page.goto("/");
  const hero = page.locator('section[data-stage="0"]');
  const link = hero.getByRole("link", { name: "View sample" });
  await expect(link).toHaveAttribute("href", "/sample");
  await expect(hero.locator(".bg-primary")).toHaveText("Start a review");
  await link.click();
  await expectSamplePage(page);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("starting a review requires consent and question starters preserve the draft without sending it", async ({ page }) => {
  const chats: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/chat") chats.push(request.method());
  });
  await page.goto("/");
  await page.getByRole("region", { name: "Overview" })
    .getByRole("link", { name: "Start a review" }).click();
  const message = page.locator('textarea[aria-label="Chat message"]');
  await expect(message).toBeDisabled();
  await acceptPrivacyNotice(page);
  const send = page.getByRole("button", { name: "Send message" });
  await expect(send).toBeDisabled();
  await message.fill("This contract renews in May.");
  await expect(send).toBeEnabled();
  await page.getByRole("button", { name: "Find deadlines" }).click();
  await expect(message).toHaveValue(/^This contract renews in May\.\s+List the payment dates/);
  await expect(message).toBeFocused();
  await page.getByRole("button", { name: "New temporary chat" }).click();
  await page.getByRole("button", { name: "Keep conversation" }).click();
  await expect(message).toHaveValue(/renews in May/);
  await page.goto("/?q=Explain+my+notice+period");
  await expect(message).toHaveValue("Explain my notice period");
  expect(chats).toEqual([]);
});

test("the keyboard and footer button move between whole scenes with reduced motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Switch to light mode" })).toBeEnabled();
  await page.keyboard.press("PageDown");
  await expect(page.locator('[data-stage="1"]')).toBeInViewport({ ratio: 0.99 });
  await page.getByRole("button", { name: "Scroll to explore" }).click();
  await expect(page.locator('[data-stage="2"]')).toBeInViewport({ ratio: 0.99 });
  await page.keyboard.press("End");
  const finalSection = page.locator('section[data-stage="5"]');
  await expect(finalSection).toBeInViewport({ ratio: 0.99 });
  await page.getByRole("button", { name: "Back to top" }).click();
  await expect(page.locator('[data-stage="0"]')).toBeInViewport({ ratio: 0.99 });
  await expect(page.getByRole("button", { name: "Scroll to explore" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(finalSection).toBeInViewport({ ratio: 0.99 });
  await expect(finalSection.locator(".bg-primary")).toHaveText("Start a review");
  await finalSection.getByRole("link", { name: "View sample" }).click();
  await expectSamplePage(page);
});

test("a phone can jump through the tour and open a section from the sample menu", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 375, height: 720 }, hasTouch: true });
  try {
    await page.route((url) => url.origin !== E2E_ORIGIN, (route) => route.abort());
    await page.goto(E2E_ORIGIN);
    await expect(page.getByRole("button", { name: "Switch to light mode" })).toBeEnabled();
    await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("menuitem", { name: "How it works" }).click();
    await expect(page.locator('[data-stage="1"]')).toBeInViewport({ ratio: 0.99 });
    const scroll = await expectScrollButton(page);
    await scroll.tap();
    await expect(page.locator('[data-stage="2"]')).toBeInViewport({ ratio: 0.99 });
    await page.getByRole("button", { name: "SignLoop home" }).click();
    await expect(page.locator('[data-stage="0"]')).toBeInViewport({ ratio: 0.99 });
    await page.getByRole("region", { name: "Overview" })
      .getByRole("link", { name: "View sample" }).click();
    await expectSamplePage(page);
    const sections = page.getByRole("button", { name: "Sections", exact: true });
    await sections.click();
    await page.getByRole("link", { name: "Key dates", exact: true }).click();
    await expect(page.locator("#key-dates")).toBeFocused();
    await expect(page.locator("#key-dates")).toHaveAttribute("data-state", "open");
    await expect(sections).toBeInViewport();
    await expect(sections).toHaveAttribute("aria-expanded", "false");
    await sections.click();
    await page.keyboard.press("Escape");
    await expect(sections).toBeFocused();
    await expect(sections).toHaveAttribute("aria-expanded", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole("button", { name: "Expand all" }).click();
    await expect(page.locator("#red-flags")).toHaveAttribute("data-state", "open");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  } finally {
    await page.close();
  }
});

test("signed out, the Contracts tab links to /sample and the Projects tab doesn't", async ({ page }) => {
  await page.goto("/?chat=1");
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
  // Report-only until production reports are clean. Only that nothing is framed is enforced.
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
  for (const path of ["/", "/privacy", "/sample", "/dashboard"])
    expect((await request.get(path, { maxRedirects: 0 })).headers()["content-security-policy"], path).toBe("frame-src 'none'");
  // Files of the API carry a stricter policy of their own, which nothing may replace.
  expect((await request.get("/api/projects")).headers()).not.toHaveProperty("content-security-policy");
});

test("the landing page raises no CSP violations, through the whole 3D scroll", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Switch to light mode" })).toBeEnabled();
  for (let step = 1; step <= 5; step++) {
    await page.mouse.wheel(0, 800);
    await expect(page.locator(`[data-stage="${step}"]`)).toBeInViewport({ ratio: 0.999 });
  }
  await page.getByRole("region", { name: "Start a review" })
    .getByRole("link", { name: "Start a review" }).click();
  await acceptPrivacyNotice(page);
  await page.getByRole("button", { name: "Open sidebar" }).click();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expectNoCspViolations(violations, "/");
});

// Proves the test above can fail: a blocked source is recorded and reported to the endpoint. It
// also covers /privacy itself: the page loads fully first, and the injected source must be the only
// violation recorded.
test("a CSP violation is recorded and reported to /api/csp-report", async ({ page }) => {
  const violations = await recordCspViolations(page);
  await page.goto("/privacy");
  await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
  await page.waitForLoadState("networkidle");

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

const privateTask = "/api/chat/runs/11e3e947-f71f-4ecd-a901-adbf24edbb8a";
test("unauthenticated viewers cannot save a temporary conversation", async ({ request }) => {
  const response = await request.post("/api/chat/threads/promote", {
    data: {
      promotionId: "a317a47a-9d93-49c5-9390-9f3a5a44e340",
      messages: [
        { role: "user", content: "Which room?" },
        { role: "assistant", content: "The blue room." },
      ],
    },
    maxRedirects: 0,
  });
  expect(response.status()).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("unauthenticated viewers cannot stop a saved task", async ({ request }) => {
  const response = await request.post(privateTask + "/commands", {
    data: { action: { type: "stop" } }, maxRedirects: 0,
  });
  expect(response.status()).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("unauthenticated viewers cannot queue a message or answer for a reply", async ({ request }) => {
  const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  for (const [path, command] of [
    [`/api/chat/threads/${id}/queue`, { type: "queue", text: "Next" }],
    [privateTask + "/commands", { type: "approval", operationId: id, approved: true }],
  ] as const) {
    const response = await request.post(path, { data: { commandId: id, command }, maxRedirects: 0 });
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});

const privateWorkspace = "/api/chat/threads/11e3e947-f71f-4ecd-a901-adbf24edbb8a";
test("unauthenticated viewers cannot attach a file, mark a chat as seen or change notifications", async ({ request }) => {
  const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  for (const response of [
    await request.post(`${privateWorkspace}/uploads`, { data: { name: "a.csv", size: 3 }, maxRedirects: 0 }),
    await request.put(`${privateWorkspace}/uploads?upload=${id}&part=0`, { data: "a,b", maxRedirects: 0 }),
    await request.post(`${privateWorkspace}/seen`, { data: { runId: id }, maxRedirects: 0 }),
    await request.post("/api/chat/push", { data: {}, maxRedirects: 0 }),
    await request.delete("/api/chat/push", { data: { endpoint: "https://fcm.googleapis.com/x" }, maxRedirects: 0 }),
  ]) {
    expect(response.status()).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});

for (const path of [
  "/api/usage", "/api/contracts", "/api/account/export", "/api/uploads", privateTask, privateTask + "/events?after=0",
  `${privateWorkspace}/cells/11e3e947-f71f-4ecd-a901-adbf24edbb8a`,
  `${privateWorkspace}/workspace/11e3e947-f71f-4ecd-a901-adbf24edbb8a`,
  `${privateWorkspace}/files`,
  "/api/chat/threads/activity",
  "/api/chat/push",
  `${privateWorkspace}/files/11e3e947-f71f-4ecd-a901-adbf24edbb8a/preview`,
]) {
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
