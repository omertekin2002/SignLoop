import { createHash, timingSafeEqual } from "node:crypto";
import { recoverTasks } from "@/lib/chat-runs/dispatch";

// Claims at most eight overdue outbox entries and starts each Workflow run.
export const maxDuration = 60;

const MIN_SECRET_LENGTH = 32;
const noStore = { "Cache-Control": "no-store" };
// Every refusal looks like a missing route.
const closed = () => new Response(null, { status: 404, headers: noStore });

function authorized(request: Request) {
  const secret = process.env.CHAT_TASK_DISPATCH_SECRET ?? "";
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

/** Private recovery sweep. It reads no body or parameters and returns counts only. */
export async function POST(request: Request) {
  if (!authorized(request)) return closed();
  const { claimed, started, failed } = await recoverTasks();
  return Response.json(
    { claimed, started },
    { status: failed ? 503 : 200, headers: noStore },
  );
}
