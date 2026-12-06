import type { BrowserContext, Page, Request } from "@playwright/test";
import { E2E_ORIGIN } from "./placeholder-env";

// The request guard the /sample specs share (sample.spec.ts and perf/sample-performance.spec.ts):
// the page must reach nothing beyond its own origin and make no request to the API.

/** Aborts every request that leaves the smoke server's origin. */
export async function blockOtherOrigins(context: BrowserContext) {
  await context.route(
    (url) => url.origin !== E2E_ORIGIN,
    (route) => route.abort("blockedbyclient"),
  );
}

/**
 * Records every request the page makes. The root layout's AuthKitProvider reads the session through
 * a Next.js server action on every page (a POST to the page's own URL carrying `Next-Action`); that
 * is the only non-GET request a public page makes, and it writes nothing.
 */
export function recordRequests(page: Page) {
  const requests: Request[] = [];
  page.on("request", (request) => requests.push(request));
  return {
    api: () => requests.filter((request) => new URL(request.url()).pathname.startsWith("/api/")).map((r) => r.url()),
    writes: async () => {
      const writes: string[] = [];
      for (const request of requests) {
        if (["GET", "HEAD"].includes(request.method())) continue;
        const headers = await request.allHeaders();
        const url = new URL(request.url());
        // AuthKit's session read: a server action posted to this page, never to the API.
        if (request.method() === "POST" && url.pathname === "/sample" && headers["next-action"]) continue;
        writes.push(`${request.method()} ${request.url()}`);
      }
      return writes;
    },
  };
}
