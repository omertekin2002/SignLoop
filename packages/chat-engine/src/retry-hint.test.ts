import { describe, expect, it } from "vitest";
import { APICallError } from "ai";
import {
  MAX_RETRY_HINT_MS,
  parseRetryAfter,
  providerRetryHint,
} from "./retry-hint";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

function rateLimited(responseHeaders?: Record<string, string>) {
  return new APICallError({
    message: "Too many requests",
    url: "https://provider.test/v1/responses",
    requestBodyValues: {},
    statusCode: 429,
    isRetryable: true,
    ...(responseHeaders ? { responseHeaders } : {}),
  });
}

describe("parseRetryAfter", () => {
  it("reads retry-after-ms first, in whole milliseconds", () => {
    expect(parseRetryAfter({ retryAfterMs: "1500" }, NOW)).toBe(1500);
    expect(parseRetryAfter({ retryAfterMs: " 250.2 " }, NOW)).toBe(251);
    expect(parseRetryAfter({ retryAfterMs: "0" }, NOW)).toBe(0);
    // Milliseconds win over seconds; an unusable millisecond value falls through to seconds.
    expect(
      parseRetryAfter({ retryAfterMs: "1500", retryAfter: "9" }, NOW),
    ).toBe(1500);
    expect(
      parseRetryAfter({ retryAfterMs: "soon", retryAfter: "9" }, NOW),
    ).toBe(9000);
  });

  it("reads Retry-After as delta seconds", () => {
    expect(parseRetryAfter({ retryAfter: "7" }, NOW)).toBe(7000);
    expect(parseRetryAfter({ retryAfter: "0" }, NOW)).toBe(0);
    expect(parseRetryAfter({ retryAfter: "1.5" }, NOW)).toBe(1500);
  });

  it("reads Retry-After as an HTTP date, and a date already past as 0", () => {
    const later = new Date(NOW + 42_000).toUTCString();
    expect(parseRetryAfter({ retryAfter: later }, NOW)).toBe(42_000);
    const past = new Date(NOW - 60_000).toUTCString();
    expect(parseRetryAfter({ retryAfter: past }, NOW)).toBe(0);
  });

  it("returns undefined for an invalid or missing value", () => {
    for (const retryAfter of [
      "",
      "   ",
      "soon",
      "-5",
      "7s",
      "1e3",
      "Not a date 2026",
      null,
      undefined,
    ])
      expect(parseRetryAfter({ retryAfter }, NOW)).toBeUndefined();
    expect(parseRetryAfter({}, NOW)).toBeUndefined();
    expect(parseRetryAfter({ retryAfterMs: "-1" }, NOW)).toBeUndefined();
  });

  it("bounds every delay at 600 seconds", () => {
    expect(MAX_RETRY_HINT_MS).toBe(600_000);
    expect(parseRetryAfter({ retryAfter: "600" }, NOW)).toBe(600_000);
    expect(parseRetryAfter({ retryAfter: "601" }, NOW)).toBe(600_000);
    expect(parseRetryAfter({ retryAfter: "86400" }, NOW)).toBe(600_000);
    expect(parseRetryAfter({ retryAfterMs: "9999999" }, NOW)).toBe(600_000);
    const tomorrow = new Date(NOW + 86_400_000).toUTCString();
    expect(parseRetryAfter({ retryAfter: tomorrow }, NOW)).toBe(600_000);
  });
});

describe("providerRetryHint", () => {
  it("reads an APICallError's response headers, whatever their case", () => {
    expect(providerRetryHint(rateLimited({ "retry-after": "7" }), NOW)).toBe(
      7000,
    );
    expect(providerRetryHint(rateLimited({ "Retry-After": "3" }), NOW)).toBe(
      3000,
    );
    expect(
      providerRetryHint(
        rateLimited({ "retry-after-ms": "800", "retry-after": "3" }),
        NOW,
      ),
    ).toBe(800);
    expect(
      providerRetryHint(
        rateLimited({ "retry-after": new Date(NOW + 5000).toUTCString() }),
        NOW,
      ),
    ).toBe(5000);
  });

  it("returns undefined without a usable header or for another error", () => {
    expect(providerRetryHint(rateLimited(), NOW)).toBeUndefined();
    expect(
      providerRetryHint(rateLimited({ "x-request-id": "abc" }), NOW),
    ).toBeUndefined();
    expect(
      providerRetryHint(rateLimited({ "retry-after": "later" }), NOW),
    ).toBeUndefined();
    expect(providerRetryHint(new Error("down"), NOW)).toBeUndefined();
    expect(providerRetryHint("down", NOW)).toBeUndefined();
    expect(providerRetryHint(null, NOW)).toBeUndefined();
    expect(
      providerRetryHint({ responseHeaders: "retry-after: 7" }, NOW),
    ).toBeUndefined();
  });
});
