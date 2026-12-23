import { z } from "zod";

// The stub model's task mode (e2e/stub-model-server.ts routes to it): saved-task decisions and
// reviews are unstreamed Responses requests with tools (packages/chat-engine/src/chat-decision.ts),
// so the history arrives as `function_call` and `function_call_output` items. A spec registers a
// script under a token it writes into the task's text; the stub finds the token only where the
// owner's current words are, answers each decision with the script's next step, and can hold a
// decision until the spec releases it.

/** A spec's script for the decisions of the task whose current request names its token. */
export type StubTaskScript =
  | { kind: "answer"; text: string }
  | { kind: "file"; name: string; content: string; answer: string }
  | { kind: "edit"; fileId: string; versionId: string; offset: number; find: string; replace: string; answer: string }
  | {
      kind: "approvals";
      contractId: string;
      acceptanceReasons: string;
      openQuestions: string;
      jurisdiction: string;
      notesUpdatedAt: string | null;
      jurisdictionConfirmedAt: string | null;
      answer: string;
    }
  /** Every decision answers HTTP 500 with a fixed generic body. */
  | { kind: "fail" };

export type StubTaskRegistration = { token: string; script: StubTaskScript; hold?: boolean };

/** What the stub reads from one task request. */
export type TaskCall = {
  role: "decision" | "review";
  /**
   * A decision's current authenticated request, or a review's authenticated-instructions JSON
   * (recorded as it is; selectScript searches it decoded).
   */
  request: string;
  /** Names of the `function_call` items in the request's history, in order. */
  earlierCalls: string[];
  /** Names of the tools the request offers. */
  tools: string[];
  /** A review's requirement ids, in the order the request lists them. */
  requirementIds: string[];
};

export type TaskStepCall = { name: string; input: unknown };
export type TaskAnswer = { calls: TaskStepCall[] } | { text: string } | { status: 500 };

/** How long the stub holds a decision before it answers anyway, below the task server's 80-second attempt. */
export const HOLD_LIMIT_MS = 60_000;
/** The answer to a task request whose current request names no registered token. */
export const STUB_TASK_ANSWER = "Stub task answer.";
/** The message of the `fail` script's HTTP 500 body: generic, with no provider detail. */
export const STUB_TASK_FAILURE = "Stub task failure.";
/** The stub reviewer's feedback on every requirement it passes. */
export const STUB_REVIEW_FEEDBACK = "The stub reviewer accepts this requirement.";
/** What a held decision proposes when it reaches the hold limit and `update_plan` is offered. */
export const STUB_HOLD_EXPIRED_PLAN = {
  items: [{ text: "Continue the task.", status: "in_progress" }],
} as const;

// The headings the app's task prompts use. A decision's first user message ends with
// "Current authenticated request" followed by requestFor(run) (lib/chat-runs/decide.ts taskPrompt);
// earlier turns come before it under "Earlier discussion for context only". A review's only user
// message starts "Authenticated instructions in order", then "Requirements", each followed by one
// line of JSON (lib/chat-runs/verify.ts reviewRequest); later sections may be added after them.
const CURRENT_REQUEST_HEADING = "\n\nCurrent authenticated request\n\n";
const REVIEW_INSTRUCTIONS_HEADING = "Authenticated instructions in order";
const REVIEW_REQUIREMENTS_HEADING = "Requirements";
const SECTION_BREAK = "\n\n";
const REVIEW_TOOL = "submit_review";
// Researchers (specialists) finish with `done`; the stub does not script them.
const RESEARCHER_TOOL = "done";
// Kept bounded so a long run cannot grow the stub's memory without limit.
const MAX_TASK_REGISTRATIONS = 100;
const TOKEN_CHARACTER = /^[A-Za-z0-9_-]$/;
export const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const DEFAULT_SCRIPT: StubTaskScript = { kind: "answer", text: STUB_TASK_ANSWER };

const text = z.string().min(1).max(16_000);
const scriptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), text }),
  z.strictObject({ kind: z.literal("file"), name: text, content: text, answer: text }),
  z.strictObject({
    kind: z.literal("edit"),
    fileId: text,
    versionId: text,
    offset: z.number().int().min(0),
    find: text,
    replace: z.string().max(16_000),
    answer: text,
  }),
  z.strictObject({
    kind: z.literal("approvals"),
    contractId: text,
    acceptanceReasons: z.string().max(16_000),
    openQuestions: z.string().max(16_000),
    jurisdiction: text,
    notesUpdatedAt: text.nullable(),
    jurisdictionConfirmedAt: text.nullable(),
    answer: text,
  }),
  z.strictObject({ kind: z.literal("fail") }),
]) satisfies z.ZodType<StubTaskScript>;
const registrationSchema = z.strictObject({
  token: z.string().regex(TOKEN_PATTERN),
  script: scriptSchema,
  hold: z.boolean().optional(),
}) satisfies z.ZodType<StubTaskRegistration>;

/**
 * Reads a POST /responses body as a task request: unstreamed, not JSON mode, with at least one
 * tool. Null for anything else, which the stub answers as before. A request whose tools are exactly
 * `submit_review` is a review; any other is a decision.
 */
export function readTaskCall(body: Record<string, unknown>): TaskCall | null {
  if (body.stream === true || asksForJsonObject(body.text)) return null;
  const tools = toolNames(body.tools);
  if (!tools.length) return null;
  const items = Array.isArray(body.input) ? body.input.filter(isRecord) : [];
  const firstUser =
    typeof body.input === "string"
      ? body.input
      : userMessageText(items.find((item) => item.role === "user") ?? {});
  const earlierCalls = items.flatMap((item) =>
    item.type === "function_call" && typeof item.name === "string" ? [item.name] : [],
  );
  if (tools.length === 1 && tools[0] === REVIEW_TOOL)
    return {
      role: "review",
      request: reviewInstructions(firstUser) ?? "",
      earlierCalls,
      tools,
      requirementIds: reviewRequirementIds(firstUser),
    };
  return { role: "decision", request: currentRequest(firstUser) ?? "", earlierCalls, tools, requirementIds: [] };
}

/**
 * A decision's current authenticated request: the text after the last "Current authenticated
 * request" heading of its first user message, which the app keeps as that message's last section.
 * Earlier turns quoted before it never count. Null without the heading.
 */
export function currentRequest(firstUserText: string): string | null {
  const at = firstUserText.lastIndexOf(CURRENT_REQUEST_HEADING);
  return at < 0 ? null : firstUserText.slice(at + CURRENT_REQUEST_HEADING.length);
}

/**
 * A review's authenticated instructions: the one line of JSON after its "Authenticated
 * instructions in order" heading, when it is a list of strings. Null otherwise.
 */
export function reviewInstructions(reviewText: string): string | null {
  const json = sectionLine(reviewText, REVIEW_INSTRUCTIONS_HEADING);
  const value = json === null ? undefined : parseJson(json);
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? json : null;
}

/**
 * A review's requirement ids: the `id` of each object in the one line of JSON between
 * "Requirements\n\n" and the next "\n\n", so sections the app adds after the requirements do not
 * matter. Empty when that line is not a list of objects that all have a string `id`.
 */
export function reviewRequirementIds(reviewText: string): string[] {
  const json = sectionLine(reviewText, REVIEW_REQUIREMENTS_HEADING);
  const value = json === null ? undefined : parseJson(json);
  if (!Array.isArray(value)) return [];
  const ids = value.map((item) => (isRecord(item) && typeof item.id === "string" ? item.id : null));
  return ids.every((id): id is string => id !== null) ? ids : [];
}

/**
 * The registration whose token the call's request names, as a whole token: the most recently
 * registered one when it names several, null when it names none. `registered` is oldest first.
 * A review's request is JSON, so its instructions are searched decoded, one per line: an escape
 * such as `\n` before a token would otherwise end in a token character and hide it.
 */
export function selectScript(
  call: Pick<TaskCall, "role" | "request">,
  registered: readonly StubTaskRegistration[],
): StubTaskRegistration | null {
  const text = call.role === "review" ? decodedInstructions(call.request) : call.request;
  for (let index = registered.length - 1; index >= 0; index -= 1) {
    const registration = registered[index]!;
    if (namesToken(text, registration.token)) return registration;
  }
  return null;
}

// A review's instructions JSON as plain text, one instruction per line; empty unless it is a list
// of strings, as reviewInstructions guarantees for the requests the stub reads.
function decodedInstructions(json: string): string {
  const value = parseJson(json);
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value.join("\n") : "";
}

/**
 * The stub's answer to one call under a script. A review submits every requirement id as passed.
 * A decision takes the script's first step that the history has not made yet, chosen by the names
 * of its earlier calls, then the script's answer; `answer` answers at once and `fail` with HTTP 500.
 * Inputs come from the script, never from tool results.
 */
export function decideTask(call: TaskCall, script: StubTaskScript = DEFAULT_SCRIPT): TaskAnswer {
  if (call.role === "review")
    return {
      calls: [
        {
          name: REVIEW_TOOL,
          input: {
            items: call.requirementIds.map((requirementId) => ({
              requirementId,
              status: "passed",
              feedback: STUB_REVIEW_FEEDBACK,
              sourceIds: [],
            })),
          },
        },
      ],
    };
  if (script.kind === "fail") return { status: 500 };
  if (script.kind === "answer") return { text: script.text };
  const step = scriptSteps(script).find((calls) =>
    calls.some((stepCall) => !call.earlierCalls.includes(stepCall.name)),
  );
  return step ? { calls: step } : { text: script.answer };
}

/**
 * A held decision's answer at the hold limit: `update_plan` when the call offers it, which moves
 * the task on without finishing it, else the script's normal step.
 */
export function holdExpiredAnswer(call: TaskCall, script: StubTaskScript = DEFAULT_SCRIPT): TaskAnswer {
  return call.role === "decision" && call.tools.includes("update_plan")
    ? { calls: [{ name: "update_plan", input: STUB_HOLD_EXPIRED_PLAN }] }
    : decideTask(call, script);
}

/** Researchers' requests, which the stub refuses. */
export function isResearcherCall(call: TaskCall): boolean {
  return call.tools.includes(RESEARCHER_TOOL);
}

function scriptSteps(script: Extract<StubTaskScript, { answer: string }>): TaskStepCall[][] {
  switch (script.kind) {
    case "file":
      return [[{ name: "create_file", input: { name: script.name, format: "txt", content: script.content } }]];
    case "edit": {
      const target = { fileId: script.fileId, expectedVersion: script.versionId };
      return [
        [{ name: "read_file_range", input: { ...target, offset: script.offset } }],
        [{ name: "edit_file", input: { ...target, find: script.find, replace: script.replace } }],
      ];
    }
    case "approvals": {
      const contractId = script.contractId;
      return [
        [
          { name: "get_notes", input: { contractId } },
          { name: "get_analysis", input: { contractId } },
        ],
        [
          {
            name: "save_notes",
            input: {
              contractId,
              acceptanceReasons: script.acceptanceReasons,
              openQuestions: script.openQuestions,
              expectedUpdatedAt: script.notesUpdatedAt,
            },
          },
          {
            name: "set_jurisdiction",
            input: { contractId, jurisdiction: script.jurisdiction, expectedUpdatedAt: script.jurisdictionConfirmedAt },
          },
        ],
      ];
    }
  }
}

/** Why a held decision may be answered, or that its client went away. */
export type TaskHoldOutcome = "released" | "unregistered" | "expired" | "aborted";

/** A spec's registration in one of the stub's scripted modes. */
type StubRegistration = { token: string; hold?: boolean };

export type StubControl<T extends StubRegistration> = {
  /** The current registrations, oldest first. */
  registrations(): readonly T[];
  register(value: unknown): { status: 201; token: string } | { status: 400 | 409; message: string };
  /** Unregisters a token and answers its held decisions with their script's normal step. */
  unregister(token: string): boolean;
  /** Answers every held decision for a registered token and stops holding; null if it is unknown. */
  release(token: string): number | null;
  held(token: string): { held: number; oldestMs: number | null };
  /**
   * Holds one decision for `token`, received at `receivedAt` (ms since the epoch), until a release,
   * an unregistration, the hold limit, or `signal` (its client went away).
   */
  hold(token: string, receivedAt: number, signal: AbortSignal): Promise<TaskHoldOutcome>;
  /** Ends every hold as aborted, for shutdown. */
  close(): void;
};

type HeldDecision = { token: string; receivedAt: number; settle(outcome: TaskHoldOutcome): void };

export type StubTaskControl = StubControl<StubTaskRegistration>;

/** The task registrations and holds of one stub server. */
export function createStubTaskControl(options: { holdLimitMs?: number } = {}): StubTaskControl {
  return createStubControl(registrationSchema, options);
}

/** The registrations and holds of one scripted mode, whose registrations `schema` parses. */
export function createStubControl<T extends StubRegistration>(
  schema: z.ZodType<T>,
  { holdLimitMs = HOLD_LIMIT_MS }: { holdLimitMs?: number } = {},
): StubControl<T> {
  if (!Number.isSafeInteger(holdLimitMs) || holdLimitMs < 1)
    throw new RangeError("holdLimitMs must be a positive integer");
  const registered: T[] = [];
  const holding = new Set<HeldDecision>();
  const settleAll = (token: string | null, outcome: TaskHoldOutcome) => {
    let count = 0;
    for (const decision of [...holding])
      if (token === null || decision.token === token) {
        decision.settle(outcome);
        count += 1;
      }
    return count;
  };
  return {
    registrations: () => registered,
    register(value) {
      const parsed = schema.safeParse(value);
      if (!parsed.success)
        return { status: 400, message: "Register { token, script, hold? } with a known script kind and its fields." };
      const { token } = parsed.data;
      if (registered.some((registration) => registration.token === token))
        return { status: 409, message: "That token is already registered; unregister it first." };
      if (registered.length >= MAX_TASK_REGISTRATIONS)
        return { status: 409, message: "Too many task scripts are registered; unregister some first." };
      registered.push({ ...parsed.data });
      return { status: 201, token };
    },
    unregister(token) {
      const index = registered.findIndex((registration) => registration.token === token);
      if (index < 0) return false;
      registered.splice(index, 1);
      settleAll(token, "unregistered");
      return true;
    },
    release(token) {
      const registration = registered.find((item) => item.token === token);
      if (!registration) return null;
      registration.hold = false;
      return settleAll(token, "released");
    },
    held(token) {
      const times = [...holding].filter((decision) => decision.token === token).map((decision) => decision.receivedAt);
      return { held: times.length, oldestMs: times.length ? Date.now() - Math.min(...times) : null };
    },
    hold(token, receivedAt, signal) {
      if (signal.aborted) return Promise.resolve("aborted");
      return new Promise((resolve) => {
        // Every callback below runs later, once `decision`, `timer` and `onAbort` all exist.
        const timer = setTimeout(() => decision.settle("expired"), Math.max(0, receivedAt + holdLimitMs - Date.now()));
        const decision: HeldDecision = {
          token,
          receivedAt,
          settle(outcome) {
            // Settles once: whichever of release, unregistration, limit or abort comes first.
            if (!holding.delete(decision)) return;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            resolve(outcome);
          },
        };
        const onAbort = () => decision.settle("aborted");
        holding.add(decision);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    },
    close() {
      settleAll(null, "aborted");
    },
  };
}

/** Names of the function tools a Responses request offers. */
export function toolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool) => (isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []));
}

/** `text: { format: { type: "json_object" } }`, the Responses API's JSON mode. */
export function asksForJsonObject(textOptions: unknown): boolean {
  return isRecord(textOptions) && isRecord(textOptions.format) && textOptions.format.type === "json_object";
}

/**
 * A Responses input message's text: its string content, or its `input_text` parts joined by
 * newlines.
 */
export function userMessageText(user: Record<string, unknown>): string {
  if (typeof user.content === "string") return user.content;
  if (!Array.isArray(user.content)) return "";
  return user.content
    .filter((part) => isRecord(part) && part.type === "input_text" && typeof part.text === "string")
    .map((part) => (part as { text: string }).text)
    .join("\n");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The line after a heading that stands as its own section (at the start of the text or after a
// blank line): from after the heading's blank line to the next blank line or the end. The app's
// JSON sections are one line, since JSON.stringify escapes newlines.
function sectionLine(text: string, heading: string): string | null {
  const marker = `${heading}${SECTION_BREAK}`;
  let from: number;
  if (text.startsWith(marker)) from = marker.length;
  else {
    const at = text.indexOf(`${SECTION_BREAK}${marker}`);
    if (at < 0) return null;
    from = at + SECTION_BREAK.length + marker.length;
  }
  const end = text.indexOf(SECTION_BREAK, from);
  return text.slice(from, end < 0 ? undefined : end);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// A whole token: not part of a longer run of token characters, so E2E-FILE-1 never selects for
// E2E-FILE-12.
export function namesToken(text: string, token: string): boolean {
  if (!token) return false;
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
    const before = text[at - 1] ?? "";
    const after = text[at + token.length] ?? "";
    if (!TOKEN_CHARACTER.test(before) && !TOKEN_CHARACTER.test(after)) return true;
  }
  return false;
}
