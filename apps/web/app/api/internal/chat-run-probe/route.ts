import { createHash, timingSafeEqual } from "node:crypto";
import { getHookByToken, getRun, resumeHook, start } from "workflow/api";
import { confirmWorkflowStart } from "@/lib/chat-runs/workflow-start";
import { runtimeProbe, type ProbeMode } from "@/workflows/runtime-probe";

const modes: readonly ProbeMode[] = [
  "quick",
  "restart",
  "restart-local",
  "wake",
  "half-hour",
  "hour",
];
const closed = () => new Response(null, { status: 404 });
const unavailable = () =>
  Response.json({ error: "Probe unavailable." }, { status: 503 });

function authorized(request: Request) {
  const url = new URL(request.url);
  const local =
    !process.env.VERCEL_ENV &&
    ["127.0.0.1", "localhost"].includes(url.hostname);
  if (!local && process.env.VERCEL_ENV !== "preview") return null;
  const digest = process.env.CHAT_WORKFLOW_PROBE_DIGEST ?? "";
  const bearer = request.headers
    .get("authorization")
    ?.match(/^Bearer ([a-f0-9]{64})$/);
  if (!bearer || !/^[a-f0-9]{64}$/.test(digest)) return null;
  const actual = createHash("sha256").update(bearer[1]!).digest();
  if (!timingSafeEqual(actual, Buffer.from(digest, "hex"))) return null;
  const mode = modes.find((m) => m === url.searchParams.get("mode"));
  if (!mode || (mode === "restart-local" && !local)) return null;
  // Only five controlled trials per preview credential. GET cannot look up arbitrary runs.
  const token =
    "signloop-probe-" +
    createHash("sha256").update(actual).update(mode).digest("hex");
  return { token, mode };
}

export async function POST(request: Request) {
  const input = authorized(request);
  if (!input) return closed();
  const { token, mode } = input;
  try {
    if (new URL(request.url).searchParams.get("action") === "wake") {
      if (mode !== "wake") return closed();
      await resumeHook(token, "wake");
      return Response.json({ acknowledged: true });
    }
    const accepted = await confirmWorkflowStart(token, () =>
      start(runtimeProbe, [token, mode], {
        hook: { token, minRetention: "4h" },
      }),
    );
    return Response.json(accepted, { status: 202 });
  } catch {
    return unavailable();
  }
}

export async function GET(request: Request) {
  const input = authorized(request);
  if (!input) return closed();
  try {
    const { runId } = await getHookByToken(input.token);
    const run = getRun<Awaited<ReturnType<typeof runtimeProbe>>>(runId);
    const status = await run.status;
    const result = status === "completed" ? await run.returnValue : undefined;
    return Response.json(
      { runId, status, result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return unavailable();
  }
}
