// A provider's own delay hint for retrying a failed request. Pure: no imports, no clock but the
// optional `now`. The caller decides whether a hint applies to its next request; the engine only
// reports it (ChatDecisionOptions.reportRetryHints).

/** The longest delay a hint can ask for; a longer one is reported as this bound. */
export const MAX_RETRY_HINT_MS = 600_000;

const NUMBER = /^\d+(?:\.\d+)?$/;
/** The shape of an HTTP-date (IMF-fixdate, RFC 850 or asctime): a weekday, then a time of day. */
const HTTP_DATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? .*\b\d{2}:\d{2}:\d{2}\b/;

/** A non-negative whole number of milliseconds, at most MAX_RETRY_HINT_MS. */
const bounded = (ms: number) =>
  Math.min(MAX_RETRY_HINT_MS, Math.max(0, Math.ceil(ms)));

/**
 * The delay two response headers ask for, in whole milliseconds within [0, MAX_RETRY_HINT_MS]:
 * `retry-after-ms` (milliseconds) when it is a number, otherwise `Retry-After` as delta seconds or
 * an HTTP date (a date already past is 0). Anything else, or neither header, is undefined.
 */
export function parseRetryAfter(
  headers: {
    retryAfterMs?: string | null;
    retryAfter?: string | null;
  },
  now = Date.now(),
): number | undefined {
  const ms = headers.retryAfterMs?.trim();
  if (ms && NUMBER.test(ms)) return bounded(Number(ms));
  const after = headers.retryAfter?.trim();
  if (!after) return undefined;
  if (NUMBER.test(after)) return bounded(Number(after) * 1000);
  // Only an HTTP-date: Date.parse alone also accepts bare numbers and loose text.
  if (!HTTP_DATE.test(after)) return undefined;
  const at = Date.parse(after);
  return Number.isFinite(at) ? bounded(at - now) : undefined;
}

function header(headers: Record<string, unknown>, name: string) {
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name && typeof value === "string") return value;
  return undefined;
}

/**
 * The delay hint of a failed provider call: the `retry-after-ms` or `Retry-After` header of an
 * AI SDK APICallError's `responseHeaders`. Any other error, or no usable header, is undefined.
 */
export function providerRetryHint(
  error: unknown,
  now = Date.now(),
): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const headers = (error as { responseHeaders?: unknown }).responseHeaders;
  if (typeof headers !== "object" || headers === null) return undefined;
  const record = headers as Record<string, unknown>;
  return parseRetryAfter(
    {
      retryAfterMs: header(record, "retry-after-ms"),
      retryAfter: header(record, "retry-after"),
    },
    now,
  );
}
