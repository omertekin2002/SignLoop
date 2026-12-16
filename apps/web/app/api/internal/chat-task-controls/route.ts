import { createHash, timingSafeEqual } from "node:crypto";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import {
  changeTaskControls,
  selfIdentity,
  taskDrainReport,
  TaskControlsChangeSchema,
} from "@/lib/chat-runs/retirement";

// The operator's task controls (docs/agent-loop-runbook.md). GET shows the worker identity of
// the deployment serving the request, the controls and the drain report. POST changes the
// controls, releases what they refuse and, after a drain, fence or contract change, runs one
// bounded recovery sweep. Operators call it through the production domain, and hosted trials
// through `vercel curl`; nothing schedules it.
export const maxDuration = 30;

// A dedicated secret: it changes what every deployment may do, so it is held apart from the
// dispatch and cron secrets, and each can be rotated on its own.
const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 2048;
const noStore = { "Cache-Control": "no-store" };
// Every unauthorized request looks like a missing route.
const closed = () => new Response(null, { status: 404, headers: noStore });
const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: noStore });
const unavailable = () =>
  reply({ error: "Task controls are unavailable. Try again shortly." }, 503);

function authorized(request: Request) {
  const secret = process.env.CHAT_TASK_OPERATOR_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return false;
  const bearer = request.headers
    .get("authorization")
    ?.match(/^Bearer (\S{1,512})$/)?.[1];
  if (!bearer) return false;
  // Equal-length digests, so the comparison reveals neither content nor length.
  return timingSafeEqual(
    createHash("sha256").update(bearer).digest(),
    createHash("sha256").update(secret).digest(),
  );
}

export async function GET(request: Request) {
  if (!authorized(request)) return closed();
  const self = selfIdentity();
  try {
    const report = await taskDrainReport(self.contract);
    return reply({ self, controls: report.controls, report });
  } catch {
    // Errors may carry SQL details. Report only the stage.
    console.error("Task controls: report failed.");
    return unavailable();
  }
}

export async function POST(request: Request) {
  if (!authorized(request)) return closed();
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  )
    return reply({ error: "Send the change as JSON." }, 415);
  const body = await parseBoundedJsonRequest<unknown>(request, MAX_BODY_BYTES);
  if (!body.ok)
    return body.status === 413
      ? reply({ error: "The change is too large." }, 413)
      : body.status === 400
        ? reply({ error: "Invalid task controls change." }, 400)
        : unavailable();
  const parsed = TaskControlsChangeSchema.safeParse(body.value);
  if (!parsed.success)
    return reply({ error: "Invalid task controls change." }, 400);
  const change = parsed.data;
  const self = selfIdentity();
  // A deployment never stops itself: during a rollback, fence the bad deployment from the one
  // that now serves production, or by psql before promoting.
  if (
    change.drain === self.deployment ||
    change.fence === self.deployment ||
    (change.minWorkerContract ?? 0) > self.contract
  )
    return reply(
      { error: "Refusing to stop the deployment serving this request." },
      409,
    );
  if (change.restore === "local" && process.env.VERCEL_ENV === "production")
    return reply({ error: "Local workers stay fenced on production." }, 409);
  try {
    return reply({ self, ...(await changeTaskControls(change, self)) });
  } catch {
    console.error("Task controls: change failed.");
    return unavailable();
  }
}
