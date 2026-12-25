import { z } from "zod";
import {
  asksForJsonObject,
  createStubControl,
  isRecord,
  namesToken,
  TOKEN_PATTERN,
  toolNames,
  userMessageText,
  type StubControl,
} from "./stub-task-mode";

// The stub model's turn mode (e2e/stub-model-server.ts routes to it): a streamed chat request that
// offers tools and whose current words name a registered token. The stub streams the script's next
// step, one or more function calls, and answers the follow-up request that carries their
// `function_call_output` items with the step after. Turn scripts have their own registry
// (/__e2e/turns), so a saved task's token never scripts a quick reply. The stub names tools as the
// script does, whether or not the app has them yet, but calls only what the request offers.

const text = z.string().min(1).max(16_000);
const toolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const callSchema = z.strictObject({ name: toolName, input: z.record(z.string(), z.unknown()) });
const stepSchema = z.strictObject({
  /** Text streamed before the calls, as a model narrates its next step. */
  say: text.optional(),
  calls: z.array(callSchema).min(1).max(8),
});
const steps = z.array(stepSchema).max(40);

const scriptSchema = z.discriminatedUnion("kind", [
  /** Answers at once. */
  z.strictObject({ kind: z.literal("answer"), text }),
  /** Makes each step's calls in turn, then answers. */
  z.strictObject({ kind: z.literal("tools"), steps: steps.min(1), answer: text }),
  /**
   * As `tools`, but holds one response until the token is released: step `at` (counted from 0; the
   * answer comes after the last step), before it starts or, with `midAnswer`, once the answer's
   * first line has streamed.
   */
  z.strictObject({
    kind: z.literal("hold"),
    steps: steps.optional(),
    at: z.union([z.number().int().min(0).max(40), z.literal("answer"), z.literal("midAnswer")]),
    answer: text,
  }),
  /** Makes its steps' calls, then every request answers HTTP 500 with a fixed generic body. */
  z.strictObject({ kind: z.literal("fail"), steps: steps.optional() }),
  /** Asks the owner a question, then answers. */
  z.strictObject({
    kind: z.literal("ask"),
    question: text,
    options: z.array(text).max(4).optional(),
    blocking: z.boolean(),
    answer: text,
  }),
  /** Calls one tool that needs the owner's approval, then answers. */
  z.strictObject({ kind: z.literal("approval"), call: callSchema, answer: text }),
  /** Changes the reasoning level, then answers. */
  z.strictObject({
    kind: z.literal("effort"),
    level: z.enum(["instant", "thinking", "deep"]),
    reason: text,
    answer: text,
  }),
  /** Runs Python cells one after another, then answers. */
  z.strictObject({ kind: z.literal("code"), cells: z.array(text).min(1).max(20), answer: text }),
  /** Reads a CSV at `path` in one cell and draws its first two columns as bars. */
  z.strictObject({ kind: z.literal("code-chart"), path: text, answer: text }),
  /** Writes files in one cell, shares them, then answers. */
  z.strictObject({
    kind: z.literal("share"),
    files: z.array(z.strictObject({ path: text, content: text })).min(1).max(10),
    answer: text,
  }),
  /** Answers without the workspace, but only if `python` was offered: the choice is the point. */
  z.strictObject({ kind: z.literal("decline-sandbox"), answer: text }),
  /**
   * Makes its first call, then holds the second until released, so a message can arrive meanwhile.
   * The last step answers `steered` when a later owner message is in the request, else `answer`.
   */
  z.strictObject({
    kind: z.literal("steer-wait"),
    calls: z.tuple([callSchema, callSchema]),
    answer: text,
    steered: text,
  }),
]);
export type StubTurnScript = z.output<typeof scriptSchema>;
type TurnStep = z.output<typeof stepSchema>;

const registrationSchema = z.strictObject({
  token: z.string().regex(TOKEN_PATTERN),
  script: scriptSchema,
  /** Holds every response until the token is released. */
  hold: z.boolean().optional(),
});
export type StubTurnRegistration = z.output<typeof registrationSchema>;
export type StubTurnControl = StubControl<StubTurnRegistration>;

/** The message of a `fail` script's HTTP 500 body: generic, with no provider detail. */
export const STUB_TURN_FAILURE = "Stub turn failure.";
/** The answer when a script needs a tool the request does not offer, so a spec fails on its words. */
export const stubToolNotOffered = (name: string) => `Stub turn error: ${name} was not offered.`;

/** What the stub reads from one scripted request. */
export type TurnCall = {
  registration: StubTurnRegistration;
  tools: string[];
  /** The script step this request asks for: one past the last whose calls it carries. */
  step: number;
  /** Owner messages after the one naming the token, which arrived while the turn worked. */
  steers: string[];
};

/** How the stub answers: optional narration with calls, or text, after an optional hold. */
export type TurnAnswer =
  | { status: 500 }
  | { say?: string; calls: TurnStep["calls"]; hold?: "before" }
  | { text: string; hold?: "before" | "midAnswer" };

export function createStubTurnControl(options: { holdLimitMs?: number } = {}): StubTurnControl {
  return createStubControl(registrationSchema, options);
}

/**
 * Reads a POST /responses body as a scripted turn: streamed, not JSON mode, with at least one tool,
 * and naming a registered token in the turn's own words. Null for anything else, which the stub
 * answers as before. `registered` is oldest first; the newest one named wins.
 */
export function readTurnCall(
  body: Record<string, unknown>,
  registered: readonly StubTurnRegistration[],
): TurnCall | null {
  if (body.stream !== true || asksForJsonObject(body.text) || !registered.length) return null;
  const tools = toolNames(body.tools);
  if (!tools.length || !Array.isArray(body.input)) return null;
  const items = body.input.filter(isRecord);
  const newestFirst = [...registered].reverse();
  const steers: string[] = [];
  // From the newest message back: a message that names no token is part of this turn only if it
  // arrived mid-turn, after a tool result or another such message. After an assistant's words, or
  // at the start, it opened its own turn, and earlier tokens belong to turns already answered.
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.role !== "user") continue;
    const words = userMessageText(items[index]!);
    const registration = newestFirst.find(({ token }) => namesToken(words, token));
    if (registration)
      return { registration, tools, step: nextStep(items.slice(index + 1)), steers: steers.reverse() };
    const before = items[index - 1];
    if (before?.type !== "function_call_output" && before?.role !== "user") return null;
    steers.push(words);
  }
  return null;
}

/** The stub's answer to one scripted request. */
export function decideTurn({ registration, tools, step, steers }: TurnCall): TurnAnswer {
  const { script, hold } = registration;
  if (script.kind === "decline-sandbox" && !tools.includes("python"))
    return { text: stubToolNotOffered("python") };
  const planned = scriptSteps(script);
  const next = planned[step];
  const missing = next?.calls.find(({ name }) => !tools.includes(name));
  if (missing) return { text: stubToolNotOffered(missing.name) };
  // `hold` is undefined until a release sets it to false, which ends the script's own hold too.
  const scripted = hold === undefined ? scriptHold(script, step, planned.length) : undefined;
  const wait = hold ? "before" : scripted;
  if (next) return { ...next, ...(wait ? { hold: "before" as const } : {}) };
  if (script.kind === "fail") return { status: 500 };
  const words =
    script.kind === "answer"
      ? script.text
      : script.kind === "steer-wait" && steers.length
        ? script.steered
        : script.answer;
  return { text: words, ...(wait ? { hold: wait } : {}) };
}

function scriptHold(script: StubTurnScript, step: number, answerStep: number) {
  if (script.kind === "steer-wait") return step === 1 ? ("before" as const) : undefined;
  if (script.kind !== "hold") return undefined;
  if (script.at === "midAnswer") return step >= answerStep ? ("midAnswer" as const) : undefined;
  return step === (script.at === "answer" ? answerStep : script.at) ? ("before" as const) : undefined;
}

function scriptSteps(script: StubTurnScript): TurnStep[] {
  const one = (name: string, input: Record<string, unknown>): TurnStep => ({ calls: [{ name, input }] });
  switch (script.kind) {
    case "answer":
    case "decline-sandbox":
      return [];
    case "tools":
      return script.steps;
    case "hold":
    case "fail":
      return script.steps ?? [];
    case "ask": {
      const { question, options, blocking } = script;
      return [one("ask_owner", { question, ...(options ? { options } : {}), blocking })];
    }
    case "approval":
      return [{ calls: [script.call] }];
    case "effort":
      return [one("set_effort", { level: script.level, reason: script.reason })];
    case "code":
      return script.cells.map((code) => one("python", { code }));
    case "code-chart":
      return [one("python", { code: stubChartCode(script.path), description: "Drawing the chart" })];
    case "share":
      return [
        one("python", { code: stubFilesCode(script.files) }),
        one("share_files", { files: script.files.map(({ path }) => ({ path })) }),
      ];
    case "steer-wait":
      return script.calls.map((call) => ({ calls: [call] }));
  }
}

/** The one cell a `code-chart` script runs. A JSON string is also a Python string literal. */
export function stubChartCode(path: string): string {
  return [
    "import pandas as pd",
    "import matplotlib.pyplot as plt",
    `data = pd.read_csv(${JSON.stringify(path)})`,
    "plt.bar(data.iloc[:, 0].astype(str), data.iloc[:, 1])",
    "plt.title(str(data.columns[1]))",
    "data",
  ].join("\n");
}

/** The cell a `share` script writes its files with. */
export function stubFilesCode(files: readonly { path: string; content: string }[]): string {
  return [
    "from pathlib import Path",
    ...files.map(
      ({ path, content }) =>
        `Path(${JSON.stringify(path)}).write_text(${JSON.stringify(content)}, encoding="utf-8")`,
    ),
  ].join("\n");
}

const CALL_ID = /^call_turn_(\d+)_/;

/** A call id that carries its step, so the next request says how far the script has come. */
export const turnCallId = (step: number, unique: string) => `call_turn_${step}_${unique}`;

// Read from the ids rather than counted: the app may replay only a turn's later calls, or make a
// step's calls again on another host.
function nextStep(items: readonly Record<string, unknown>[]): number {
  return items.reduce((next, item) => {
    if (item.type !== "function_call_output" || typeof item.call_id !== "string") return next;
    const match = CALL_ID.exec(item.call_id);
    return match ? Math.max(next, Number(match[1]) + 1) : next;
  }, 0);
}
