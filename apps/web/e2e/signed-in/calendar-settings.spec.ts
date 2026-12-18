import { openNewChat, test } from "./task-fixture";
import { expect, type Page } from "@playwright/test";
import { expectNoA11yViolations } from "../axe";
import { expectNoCspViolations } from "../csp";
import {
  E2E_CALENDAR_CLIENT_ID,
  E2E_CALENDAR_REDIRECT_URI,
  TASK_ORIGIN,
} from "./env";
import { expectNoIssues, expectSlotsFree, open, type TaskDevice } from "./tasks";

// T6: Settings' Google Calendar consent start and declined return. No Google account is involved
// and no request leaves the machine: the browser intercepts accounts.google.com and redirects back
// to the callback with error=access_denied, which ends before any token exchange.

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const BASE_SCOPES =
  "openid email https://www.googleapis.com/auth/calendar.freebusy";
const SEND_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";

type CalendarSettingsResponse = {
  data: {
    enabled: boolean;
    sendEnabled: boolean;
    account: unknown;
  };
};

async function interceptGoogleConsent(
  page: Page,
  captured: URL[],
): Promise<void> {
  await page.route("https://accounts.google.com/**", async (route) => {
    const url = new URL(route.request().url());
    captured.push(url);
    const state = url.searchParams.get("state") ?? "";
    await route.fulfill({
      status: 303,
      headers: {
        location: `${E2E_CALENDAR_REDIRECT_URI}?error=access_denied&state=${encodeURIComponent(state)}`,
      },
    });
  });
}

async function openSettings(target: TaskDevice): Promise<void> {
  await open(target, "/settings");
  await expect(
    target.page.getByRole("heading", { level: 1, name: "Settings" }),
  ).toBeVisible();
  await expect(
    target.page.getByRole("combobox", { name: "Theme" }),
  ).toBeEnabled();
  await expect(target.page.getByText("Loading settings...")).toHaveCount(0);
}

function calendarCard(page: Page) {
  return page
    .getByRole("heading", { level: 2, name: "Google Calendar" })
    .locator("xpath=ancestor::div[contains(@class, 'settings-group')]");
}

function expectValidConsentUrl(url: URL, expectedScope: string): void {
  expect(`${url.origin}${url.pathname}`).toBe(GOOGLE_AUTH_ENDPOINT);
  expect(url.searchParams.get("client_id")).toBe(E2E_CALENDAR_CLIENT_ID);
  expect(url.searchParams.get("redirect_uri")).toBe(E2E_CALENDAR_REDIRECT_URI);
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("scope")).toBe(expectedScope);
  expect(url.searchParams.get("access_type")).toBe("offline");
  expect(url.searchParams.get("prompt")).toBe("select_account consent");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  const challenge = url.searchParams.get("code_challenge") ?? "";
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((url.searchParams.get("state") ?? "").length).toBeGreaterThan(0);
}

async function readCalendarSettings(
  page: Page,
): Promise<CalendarSettingsResponse["data"]> {
  const response = await page.request.get(`${TASK_ORIGIN}/api/calendar`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as CalendarSettingsResponse).data;
}

test("Settings starts Google Calendar consent with exactly the chosen permissions, and a declined consent connects nothing", async ({
  tasks,
}) => {
  const light = await tasks.device({ width: 1280, theme: "light" });
  const lightUrls: URL[] = [];
  await interceptGoogleConsent(light.page, lightUrls);

  await openSettings(light);
  const lightCard = calendarCard(light.page);
  await expect(lightCard).toBeVisible();
  await expect(lightCard.getByText("Availability, read-only.")).toBeVisible();

  const sendCheckbox = lightCard.getByRole("checkbox", {
    name: /Also allow sending invitations/,
  });
  await expect(sendCheckbox).not.toBeChecked();
  await expect(
    lightCard.getByText("You'll grant availability only."),
  ).toBeVisible();
  await expectNoA11yViolations(light.page, { theme: "light" });

  // Tick the send option with Space and start consent.
  await sendCheckbox.focus();
  await sendCheckbox.press("Space");
  await expect(sendCheckbox).toBeChecked();
  await expect(
    lightCard.getByText("You'll grant availability and sending invitations."),
  ).toBeVisible();

  await lightCard
    .getByRole("button", { name: "Connect Google Calendar" })
    .click();

  // The intercepted 303 returns via /api/calendar/callback to /settings and strips ?calendar=.
  const lightStatus = lightCard.getByRole("status");
  await expect(lightStatus).toHaveText(
    "The Google Calendar connection didn't finish. You can try again below.",
  );
  await expect(light.page).toHaveURL(`${TASK_ORIGIN}/settings`);

  expect(lightUrls).toHaveLength(1);
  expectValidConsentUrl(lightUrls[0]!, `${BASE_SCOPES} ${SEND_SCOPE}`);

  expect(await readCalendarSettings(light.page)).toEqual({
    enabled: true,
    sendEnabled: true,
    account: null,
  });
  await expectNoA11yViolations(light.page, { theme: "light" });

  // Second Connect in dark theme without ticking the send option: read-only scope only.
  const dark = await tasks.device({
    width: 1280,
    theme: "dark",
    from: light.context,
  });
  const darkUrls: URL[] = [];
  await interceptGoogleConsent(dark.page, darkUrls);

  await openSettings(dark);
  const darkCard = calendarCard(dark.page);
  await expect(darkCard).toBeVisible();
  const darkCheckbox = darkCard.getByRole("checkbox", {
    name: /Also allow sending invitations/,
  });
  await expect(darkCheckbox).not.toBeChecked();
  await expect(
    darkCard.getByText("You'll grant availability only."),
  ).toBeVisible();

  await darkCard
    .getByRole("button", { name: "Connect Google Calendar" })
    .click();

  await expect(darkCard.getByRole("status")).toHaveText(
    "The Google Calendar connection didn't finish. You can try again below.",
  );
  await expect(dark.page).toHaveURL(`${TASK_ORIGIN}/settings`);

  expect(darkUrls).toHaveLength(1);
  expectValidConsentUrl(darkUrls[0]!, BASE_SCOPES);
  expect(darkUrls[0]!.searchParams.get("scope")).not.toContain(SEND_SCOPE);

  expect(await readCalendarSettings(dark.page)).toEqual({
    enabled: true,
    sendEnabled: true,
    account: null,
  });
  await expectNoA11yViolations(dark.page, { theme: "dark" });

  // With nothing connected, a 30-minute task on /dashboard offers no Google Calendar picker.
  await openNewChat(dark);
  await dark.page
    .getByRole("combobox", { name: "Reply mode" })
    .selectOption("30");
  await expect(
    dark.page.getByRole("combobox", { name: "Google Calendar" }),
  ).toHaveCount(0);
  await expect(
    dark.page.getByText("Google Calendar", { exact: true }),
  ).toHaveCount(0);
  await expectNoA11yViolations(dark.page, { theme: "dark" });

  expectNoCspViolations(light.violations, "T6 settings (light)");
  expectNoCspViolations(dark.violations, "T6 settings and dashboard (dark)");
  expectNoIssues(light, "T6 light");
  expectNoIssues(dark, "T6 dark");
  await expectSlotsFree(dark.page);
});
