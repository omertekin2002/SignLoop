import { runTurnHost, type HostOutcome } from "./host";
import { INLINE_HOST, inlineDetachedMs } from "./limits";

// Runs a turn inside the request that accepted or continued it. Whoever reads the response may
// leave: the work goes on, here or, once a background host can take it, there.

export function runInlineTurn({
  startedAt,
  gone,
  ...input
}: Omit<Parameters<typeof runTurnHost>[0], "softAt" | "hardAt" | "detached"> & {
  /** When the request started: its function's time counts from there. */
  startedAt: number;
  gone: () => boolean;
}): Promise<HostOutcome> {
  const detachableAt = Date.now() + inlineDetachedMs();
  return runTurnHost({
    ...input,
    softAt: startedAt + INLINE_HOST.softMs,
    hardAt: startedAt + INLINE_HOST.hardMs,
    detached: () => gone() && Date.now() >= detachableAt,
  });
}
