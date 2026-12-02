import {
  PROGRESS_ACTIVITY_PARAMETER,
  PROGRESS_MEDIA_TYPE,
  type ReportProgress,
} from "@/lib/operation-progress";
import type { ReportAnalysisActivity } from "@/lib/analysis-activity";

/** Execute inside the stream's start promise, including all finally/release work. No detached job.
 * Before the first stage, preflight failures retain their original HTTP response and headers.
 * Cancellation aborts work; it never skips its cleanup or queues more output.
 * `activity` is passed only to a client that asked for it (PROGRESS_ACTIVITY_PARAMETER); events
 * reported before the first stage or after the result are dropped.
 */
export async function operationProgressResponse(
  request: Request,
  execute: (
    request: Request,
    progress?: ReportProgress,
    activity?: ReportAnalysisActivity,
  ) => Promise<Response>,
): Promise<Response> {
  let optedIn = false;
  let wantsActivity = false;
  for (const part of request.headers.get("accept")?.split(",") ?? []) {
    const [type, ...parameters] = part.trim().split(";");
    if (
      type?.trim() !== PROGRESS_MEDIA_TYPE ||
      parameters.some((p) => /^\s*q=0(?:\.0*)?\s*$/.test(p))
    )
      continue;
    optedIn = true;
    if (parameters.some((p) => p.trim().toLowerCase() === PROGRESS_ACTIVITY_PARAMETER))
      wantsActivity = true;
  }
  if (!optedIn) return execute(request);

  const abort = new AbortController();
  const signal = AbortSignal.any([request.signal, abort.signal]);
  // Copy the parts rather than passing the request itself: Next.js hands route handlers a Proxy
  // around it, and Node 24's undici reads a Request input's private #state, which no Proxy has, so
  // `new Request(request, init)` throws there (a 500 before the first stage).
  // `duplex` is required with a stream body; the DOM RequestInit type does not declare it.
  const init: RequestInit & { duplex: "half" } = {
    method: request.method,
    headers: request.headers,
    body: request.body,
    duplex: "half",
    signal,
  };
  const operationRequest = new Request(request.url, init);
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  const response = new Promise<Response>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let started = false;
  let finished = false;
  let canceled = false;
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // Allow stream assignment before the first stage publishes its Response.
      await Promise.resolve();
      const send = (event: unknown) => {
        if (!canceled)
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const activity: ReportAnalysisActivity | undefined = wantsActivity
        ? (event) => {
            if (started && !finished) send({ type: "activity", activity: event });
          }
        : undefined;
      try {
        const result = await execute(operationRequest, (stage, headers) => {
          signal.throwIfAborted();
          if (seen.has(stage)) return;
          seen.add(stage); // At most one event per stage, independent of consumer speed.
          if (!started) {
            started = true;
            const responseHeaders = new Headers(headers);
            responseHeaders.set("Content-Type", PROGRESS_MEDIA_TYPE);
            responseHeaders.set("Cache-Control", "no-store");
            responseHeaders.set("X-Content-Type-Options", "nosniff");
            resolve(new Response(stream, { headers: responseHeaders }));
          }
          send({ type: "stage", stage });
        }, activity);
        finished = true;
        if (!started) resolve(result);
        else {
          send({
            type: "result",
            status: result.status,
            headers: Object.fromEntries(result.headers),
            body: await result.json(),
          });
        }
        if (!canceled) controller.close();
      } catch (error) {
        finished = true;
        if (!started) reject(error);
        else if (!canceled) {
          send({
            type: "result",
            status: 500,
            headers: {},
            body: { error: "Operation failed. Please try again." },
          });
          controller.close();
        }
      } finally {
        complete();
      }
    },
    cancel(reason) {
      canceled = true;
      abort.abort(
        reason ?? new DOMException("Operation canceled", "AbortError"),
      );
      return completed;
    },
  });
  return response;
}
