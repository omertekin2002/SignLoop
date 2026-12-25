/**
 * A wait that a local test server may shorten through the environment. Never on Vercel, where the
 * variable is ignored, and never lengthened: `fallback` is what the app does and the most it can be.
 */
export function localMs(
  raw: string | undefined,
  fallback: number,
  min: number,
): number {
  if (process.env.VERCEL_ENV) return fallback;
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  return Math.min(fallback, Math.max(min, Number(value)));
}

/** Between two reads of a saved task's events for a viewer (app/api/chat/runs/[id]/events). */
export const RUN_EVENTS_POLL_MS = 2_500;
export const runEventsPollMs = () =>
  localMs(
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- a local test server's option, not a build input
    process.env.CHAT_RUN_EVENTS_POLL_MS,
    RUN_EVENTS_POLL_MS,
    50,
  );
