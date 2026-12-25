import { createHook, sleep } from "workflow";
import { verifySyntheticFallback } from "../lib/chat-runs/probe-provider";

// "restart-local" is "restart" with a short sleep, for scripts/test-workflow-restart.mjs. The route
// refuses it on Vercel.
export type ProbeMode = "quick" | "restart" | "restart-local" | "wake" | "half-hour" | "hour";

async function checkProvider(): Promise<boolean> {
  "use step";
  try {
    return await verifySyntheticFallback();
  } catch {
    // Never serialize provider exceptions, prompts or responses.
    return false;
  }
}
checkProvider.maxRetries = 0;

// No user identifiers, arbitrary prompts, API calls or database connection.
// Timed probes cross real step boundaries throughout the selected duration.
export async function runtimeProbe(token: string, mode: ProbeMode) {
  "use workflow";
  const started = Date.now();
  let checks = 0;
  const intervals = mode === "hour" ? 4 : mode === "half-hour" ? 2 : 1;
  const delay =
    mode === "quick"
      ? 1_500
      : mode === "restart-local"
        ? 5_000
        : mode === "restart"
          ? 20_000
          : 900_000;
  for (let i = 0; i <= intervals; i++) {
    if (i > 0) {
      if (mode === "wake") {
        const wake = createHook<"wake">({ token });
        if ((await Promise.race([wake, sleep(60_000)])) !== "wake")
          return { ok: false, checks, elapsedMs: Date.now() - started };
      } else {
        await sleep(delay);
      }
    }
    if (!(await checkProvider()))
      return { ok: false, checks, elapsedMs: Date.now() - started };
    checks += 1;
  }
  return { ok: true, checks, elapsedMs: Date.now() - started };
}
