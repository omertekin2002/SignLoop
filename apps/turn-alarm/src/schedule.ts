// Apart from index.ts, because the Workers runtime refuses an entry module that exports anything but
// handlers and classes.

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A turn that waits for the day's allowance is the furthest the app looks ahead. */
const MAX_AHEAD = 2 * DAY;
/** An early answer must not become a loop. */
export const MIN_GAP = 5_000;
export const CALL_TIMEOUT = MINUTE;
/** After failed calls: 1, 2, 4, 8, then every 15 minutes, for about a day. The app's own hourly sweep
 * covers whatever comes after. */
export const MAX_FAILURES = 100;
export const retryDelay = (failures: number) =>
  Math.min(15 * MINUTE, MINUTE * 2 ** (failures - 1));
export const bounded = (at: number, now: number) =>
  Math.min(now + MAX_AHEAD, Math.max(now + MIN_GAP, at));
