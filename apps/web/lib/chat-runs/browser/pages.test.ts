import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import { browserDestinations, browserRequested, loadPage } from "./pages";
import {
  PUBLIC_PAGE as url,
  PUBLIC_SCRIPT,
  PUBLIC_HTML,
  PUBLIC_JS,
} from "./fixtures";

import { requiredViews } from "./verify";
const request = vi.hoisted(() => vi.fn());
vi.mock("@repo/chat-engine/public-http-request", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@repo/chat-engine/public-http-request")
  >()),
  requestPublicHttp: request,
}));
const page = { url, assets: [PUBLIC_SCRIPT] };
const prompt = "Use the browser to switch to monthly billing at " + url + ".";
const loaded = (body: string, type = "text/html") =>
  new Response(body, {
    headers: { "content-type": type, "set-cookie": "never=forward" },
  });
beforeEach(() => {
  request.mockReset();
  vi.stubEnv("CHAT_TASK_BROWSER_PAGES", JSON.stringify({ [url]: page.assets }));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("distinguishes ordinary research and explicit interactive instructions", () => {
  for (const question of [
    "Compare LaunchDarkly feature toggle pricing",
    "Check browser support",
    "Check the prices, no screenshot needed",
    "Explain the browser tool",
    "Do not take screenshots",
  ]) {
    expect(browserRequested(question + " at " + url)).toBe(false);
  }
  for (const question of [
    "Use a browser to check",
    "Capture screenshots",
    "Toggle the billing period",
    "Switch from annual to monthly",
    "Open in your browser",
  ]) {
    expect(browserRequested(question + " at " + url)).toBe(true);
  }
});
it("keeps required selections across exclusions and amendments", () => {
  const amend = "\n\nOwner amendment\n";
  for (const request of [
    "Switch from annual to monthly",
    "Monthly, not annual",
    "Monthly" + amend + "Also ignore annual",
    "Check yearly and monthly" + amend + "Only monthly",
  ]) {
    expect([...requiredViews(request)]).toEqual(["Monthly"]);
  }
  expect([...requiredViews("Monthly" + amend + "Also annual")]).toEqual([
    "Monthly",
    "Annual",
  ]);
  expect([...requiredViews("Monthly" + amend + "Switch to annual")]).toEqual([
    "Annual",
  ]);
});
it("allows only the intersection of exact deployment paths, owner intent and egress consent", () => {
  expect(browserDestinations(prompt)).toEqual([page]);
  expect(browserDestinations("Use a browser for [this](" + url + ").")).toEqual(
    [page],
  );
  for (const phrase of [
    "Offline only.",
    "Don't browse.",
    "Do not use the browser.",
    "No external research.",
  ]) {
    expect(browserRequested(prompt + " " + phrase)).toBe(false);
  }
  expect(browserDestinations(url)).toEqual([]);
  for (const suffix of [
    "/extra",
    "?key=abc",
    "#fragment",
    ".evil",
    "@attacker.test",
  ]) {
    expect(browserDestinations("Browser " + url + suffix)).toEqual([]);
  }
  for (const near of [
    url.replace("/plans", "/extra/../plans"),
    url.replace("/plans", "/%2e/plans"),
    url.replace("/plans", ":443/plans"),
    url.replace("pricing", "@pricing"),
  ])
    expect(browserDestinations("Browser " + near)).toEqual([]);
  const guard = createContractEgressGuard();
  guard.addPrivatePhrase("pricing example plans");
  expect(browserDestinations(prompt, guard)).toEqual([]);
  expect(
    browserDestinations(prompt, { check: () => ({ error: "filtered" }) }),
  ).toEqual([]);
  for (const raw of [
    "",
    "{",
    "{}",
    JSON.stringify({ [url]: ["https://other.example/style.css"] }),
    JSON.stringify({ [url]: [url + "/submit"] }),
    JSON.stringify({ [url]: [PUBLIC_SCRIPT + "?x=1"] }),
  ]) {
    vi.stubEnv("CHAT_TASK_BROWSER_PAGES", raw);
    expect(browserDestinations(prompt)).toEqual([]);
  }
  expect(request).not.toHaveBeenCalled();
});
it.each([
  "http://pricing.example/plans",
  "https://user@pricing.example/plans",
  "https://127.0.0.1/",
  "https://site.internal/plans",
  "https://pricing.example:8443/path",
  "https://pricing.example/*",
])("refuses %s even if configured", (value) => {
  vi.stubEnv("CHAT_TASK_BROWSER_PAGES", JSON.stringify({ [value]: [] }));
  expect(browserDestinations("Use browser " + value)).toEqual([]);
});
it("fetches only listed text assets through the public dispatcher, without credentials or headers from the page", async () => {
  request
    .mockResolvedValueOnce(loaded(PUBLIC_HTML))
    .mockResolvedValueOnce(
      loaded(PUBLIC_JS, "application/javascript; charset=UTF-8"),
    );
  const result = await loadPage(page, "monthly", new AbortController().signal);
  expect(result).toEqual({
    url,
    view: "monthly",
    html: PUBLIC_HTML,
    assets: [{ url: PUBLIC_SCRIPT, kind: "script", body: PUBLIC_JS }],
  });
  expect(request.mock.calls.map(([u]) => u.href)).toEqual([url, PUBLIC_SCRIPT]);
  for (const [, opts] of request.mock.calls) {
    expect(opts.dispatcher).toBeDefined();
    expect(Object.keys(opts.headers)).toEqual(["User-Agent", "Accept"]);
    expect(JSON.stringify(opts.headers)).not.toContain("never");
  }
});
it.each([
  [302, { location: "https://outside.example/" }, "redirect"],
  [307, { location: url }, "redirect"],
  [401, {}, "login"],
  [403, {}, "login"],
  [
    200,
    {
      "content-disposition": "attachment; filename=copy.html",
      "content-type": "text/html",
    },
    "unavailable",
  ],
  [200, { "content-type": "application/octet-stream" }, "unavailable"],
] as const)(
  "refuses %s without following or downloading",
  async (status, headers, reason) => {
    request.mockResolvedValueOnce(
      new Response("untrusted", { status, headers }),
    );
    await expect(
      loadPage(page, "observe", new AbortController().signal),
    ).rejects.toMatchObject({ reason });
    expect(request).toHaveBeenCalledOnce();
  },
);
it("refuses a subresource redirect and enforces decoded size and cancellation", async () => {
  request.mockResolvedValueOnce(loaded("<p>Valid</p>")).mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { location: "https://elsewhere.example/pay" },
    }),
  );
  await expect(
    loadPage(page, "observe", new AbortController().signal),
  ).rejects.toMatchObject({ reason: "redirect" });
  expect(request).toHaveBeenCalledTimes(2);
  request.mockResolvedValueOnce(loaded("a".repeat(524289)));
  await expect(
    loadPage(page, "observe", new AbortController().signal),
  ).rejects.toThrow();
  await expect(
    loadPage(page, "observe", AbortSignal.abort()),
  ).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(3);
});
