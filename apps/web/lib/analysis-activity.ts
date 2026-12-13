// Live activity of a running contract analysis: its model calls (the whole contract, each section of
// a long one, the merge) and the reasoning summaries the model streams while it works. The analyze
// route sends it over the operation progress stream to a page that asks for it (postOperation with
// onActivity); nothing here is stored. Shared by the server (types, relay) and the page (guard,
// reducer), so it imports nothing.

export const analysisCallStatuses = [
  "running",
  /** The model has finished reasoning and is writing its answer, which can take a minute. */
  "writing",
  "done",
  "failed",
  "skipped",
] as const;
export type AnalysisCallStatus = (typeof analysisCallStatuses)[number];

export type AnalysisActivity =
  | {
      kind: "call";
      id: string;
      label: string;
      status: AnalysisCallStatus;
      /** The model this attempt runs on; a later attempt means the earlier model failed. */
      model?: string;
      attempt?: number;
    }
  | { kind: "reasoning"; id: string; text: string };

export type ReportAnalysisActivity = (activity: AnalysisActivity) => void;

/** One model call as the page shows it. */
export type AnalysisActivityCall = {
  id: string;
  label: string;
  status: AnalysisCallStatus;
  model?: string;
  attempt: number;
  /** Models tried earlier for this call, which failed. */
  failedModels: string[];
  /** Reasoning summaries of the current attempt, parts separated by blank lines. */
  reasoning: string;
};

const MAX_ID = 40;
const MAX_LABEL = 120;
const MAX_MODEL = 200;
const MAX_ATTEMPT = 20;
/** The most text one reasoning event carries; the relay splits longer text. */
export const MAX_REASONING_EVENT_TEXT = 16_000;
/** The most calls, and reasoning text per call, the page keeps. */
const MAX_CALLS = 50;
const MAX_CALL_REASONING = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

export function isAnalysisActivity(value: unknown): value is AnalysisActivity {
  if (!isRecord(value) || !boundedString(value.id, MAX_ID)) return false;
  if (value.kind === "reasoning")
    return boundedString(value.text, MAX_REASONING_EVENT_TEXT);
  return (
    value.kind === "call" &&
    boundedString(value.label, MAX_LABEL) &&
    analysisCallStatuses.some((status) => status === value.status) &&
    (value.model === undefined || boundedString(value.model, MAX_MODEL)) &&
    (value.attempt === undefined ||
      (Number.isInteger(value.attempt) &&
        (value.attempt as number) >= 1 &&
        (value.attempt as number) <= MAX_ATTEMPT))
  );
}

/**
 * The page's list of calls after one activity event. A later attempt starts its reasoning afresh.
 * An event that changes nothing (a capped list or reasoning, an unknown call's reasoning, a repeated
 * call event) returns `calls` itself, so React skips the render.
 */
export function applyAnalysisActivity<Calls extends readonly AnalysisActivityCall[]>(
  calls: Calls,
  activity: AnalysisActivity,
): Calls | AnalysisActivityCall[] {
  const index = calls.findIndex((call) => call.id === activity.id);
  if (activity.kind === "reasoning") {
    const call = calls[index];
    if (!call || call.reasoning.length >= MAX_CALL_REASONING || !activity.text) return calls;
    const next = [...calls];
    next[index] = {
      ...call,
      reasoning: (call.reasoning + activity.text).slice(0, MAX_CALL_REASONING),
    };
    return next;
  }
  const attempt = activity.attempt ?? 1;
  const existing = calls[index];
  if (!existing) {
    if (calls.length >= MAX_CALLS) return calls;
    return [
      ...calls,
      {
        id: activity.id,
        label: activity.label,
        status: activity.status,
        ...(activity.model ? { model: activity.model } : {}),
        attempt,
        failedModels: [],
        reasoning: "",
      },
    ];
  }
  const retried = attempt > existing.attempt;
  if (
    !retried &&
    activity.label === existing.label &&
    activity.status === existing.status &&
    (!activity.model || activity.model === existing.model)
  )
    return calls;
  const next = [...calls];
  next[index] = {
    ...existing,
    label: activity.label,
    status: activity.status,
    ...(activity.model ? { model: activity.model } : {}),
    attempt: Math.max(attempt, existing.attempt),
    failedModels:
      retried && existing.model
        ? [...existing.failedModels, existing.model]
        : existing.failedModels,
    reasoning: retried ? "" : existing.reasoning,
  };
  return next;
}

const encoder = new TextEncoder();
const byteLength = (activity: AnalysisActivity) =>
  encoder.encode(JSON.stringify(activity)).byteLength;

/**
 * Forwards activity to the progress stream without flooding it: reasoning deltas are batched per
 * call and sent every `flushMs`, and reasoning stops once the activity sent reaches `maxBytes`
 * (call events, a few per call, always pass). A call event first sends the reasoning batched
 * before it, so a call's text never arrives after its result. Nothing is sent after close().
 */
export function createAnalysisActivityRelay(
  send: ReportAnalysisActivity,
  { flushMs = 400, maxBytes = 512 * 1024 } = {},
) {
  const pending = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let bytes = 0;
  let reasoningOpen = true;
  let closed = false;

  const emit = (activity: AnalysisActivity) => {
    bytes += byteLength(activity);
    send(activity);
  };
  const flushCall = (id: string) => {
    const text = pending.get(id);
    pending.delete(id);
    if (!text) return;
    for (let at = 0; at < text.length && reasoningOpen; at += MAX_REASONING_EVENT_TEXT) {
      const activity: AnalysisActivity = {
        kind: "reasoning",
        id,
        text: text.slice(at, at + MAX_REASONING_EVENT_TEXT),
      };
      if (bytes + byteLength(activity) > maxBytes) {
        reasoningOpen = false;
        pending.clear();
        return;
      }
      emit(activity);
    }
  };
  const flushAll = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const id of [...pending.keys()]) flushCall(id);
  };

  return {
    report: (activity: AnalysisActivity) => {
      if (closed) return;
      if (activity.kind === "reasoning") {
        if (!reasoningOpen || !activity.text) return;
        pending.set(activity.id, (pending.get(activity.id) ?? "") + activity.text);
        timer ??= setTimeout(flushAll, flushMs);
        return;
      }
      flushCall(activity.id);
      emit(activity);
    },
    close: () => {
      if (closed) return;
      flushAll();
      closed = true;
    },
  };
}
