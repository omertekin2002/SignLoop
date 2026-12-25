import { describe, expect, it } from "vitest";
import { decodeSteps, encodeStep, type StepBody } from "./bodies";
import { resolveLevel, turnDigest } from "./accept";
import { turnCommandSchema } from "./commands";
import { TURN_LIMITS } from "./limits";
import { ceilingReached, pauseReason } from "./segment";
import { NO_USAGE } from "./types";

const work = (usage = {}, step = 3, flatSteps = 0) => ({
  usage: { ...NO_USAGE, ...usage },
  progress: { lastDigest: "", flatSteps },
  checkpoint: { step },
});
const NOW = 1_000_000;
const clock = { softAt: NOW + 10, hardAt: NOW + 100, activeEndsAt: NOW + 1_000 };

describe("when a segment pauses", () => {
  it("goes on until its request is short of time", () => {
    expect(pauseReason(work(), clock, NOW)).toBeUndefined();
    expect(pauseReason(work(), clock, NOW + 9)).toBeUndefined();
    expect(pauseReason(work(), clock, NOW + 10)).toBe("host_deadline");
  });
  it.each([
    ["time", work(), NOW + 1_000],
    ["steps", work({}, TURN_LIMITS.steps - 1), NOW],
    ["model calls", work({ modelCalls: TURN_LIMITS.modelCalls }), NOW],
    ["input", work({ inputTokens: TURN_LIMITS.inputTokens }), NOW],
    ["output", work({ outputTokens: TURN_LIMITS.outputTokens }), NOW],
    ["progress", work({}, 3, TURN_LIMITS.flatSteps + TURN_LIMITS.flatStepsAfterNote), NOW],
  ] as const)("asks for the final answer at the ceiling on %s", (limit, state, now) => {
    expect(ceilingReached(state, clock.activeEndsAt, now)).toBe(limit);
    // A ceiling outranks the request's own time: the answer comes now, not after another pause.
    expect(pauseReason(state, clock, now)).toBe("ceiling");
  });
  it("does not stop just below any of them", () => {
    const below = work(
      {
        modelCalls: TURN_LIMITS.modelCalls - 1,
        inputTokens: TURN_LIMITS.inputTokens - 1,
        outputTokens: TURN_LIMITS.outputTokens - 1,
      },
      TURN_LIMITS.steps - 2,
      TURN_LIMITS.flatSteps + TURN_LIMITS.flatStepsAfterNote - 1,
    );
    expect(ceilingReached(below, clock.activeEndsAt, clock.activeEndsAt - 1)).toBeNull();
  });
});

describe("a turn's saved steps", () => {
  const step = (id: string, text: string): StepBody => ({
    messages: [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "read_url", input: { b: 1, a: 2 } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "read_url", output: { type: "text", value: text } }] },
    ],
    evidence: [text],
    shownUrls: ["https://example.com/" + id],
  });
  const store = (steps: StepBody[]) => {
    const bodies = steps.map(encodeStep);
    return {
      refs: bodies.map((parts) => parts.map((part) => part.digest)),
      rows: new Map(bodies.flat().map((part) => [part.digest, part.body])),
      bodies,
    };
  };
  it("come back complete and in order, with keys as they were written", () => {
    const steps = [step("a", "One"), step("b", "Two")];
    const { refs, rows } = store(steps);
    const all = decodeSteps(refs, rows);
    expect(JSON.stringify(all.messages)).toBe(JSON.stringify(steps.flatMap((item) => item.messages)));
    expect(all.evidence).toEqual(["One", "Two"]);
    expect(all.shownUrls).toHaveLength(2);
  });
  it("split a result larger than one row, between characters", () => {
    const large = step("a", "ğ😀\0".repeat(300_000));
    const { refs, rows, bodies } = store([large]);
    expect(bodies[0]!.length).toBeGreaterThan(1);
    for (const { body } of bodies[0]!) {
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(2_097_152);
      expect(body).not.toContain("\0");
      expect(/\p{Surrogate}/u.test(body)).toBe(false);
    }
    expect(decodeSteps(refs, rows)).toEqual(large);
  });
  it("are refused when one is missing", () => {
    expect(() => decodeSteps([["gone"]], new Map())).toThrow("missing");
  });
});

describe("what a turn is asked", () => {
  it("starts Auto where the chat left off, else by what it is about", () => {
    expect(resolveLevel("auto", null, false)).toBe("instant");
    expect(resolveLevel("auto", null, true)).toBe("thinking");
    expect(resolveLevel("auto", "deep", false)).toBe("deep");
    expect(resolveLevel("auto", "auto", true)).toBe("thinking");
    expect(resolveLevel("instant", "deep", true)).toBe("instant");
  });
  it("is the same request only with the same words, files, contract and level", () => {
    const base = { text: "Q", fileIds: ["A1", "b2"], level: "auto" as const };
    const digest = turnDigest(base);
    expect(turnDigest({ ...base, fileIds: ["b2", "a1"] })).toBe(digest);
    for (const other of [
      { ...base, text: "q" }, { ...base, fileIds: ["a1"] }, { ...base, level: "deep" as const },
      { ...base, focusContractId: "c" }, { ...base, continues: "r" },
    ])
      expect(turnDigest(other)).not.toBe(digest);
  });
  it("takes only the commands it can carry out", () => {
    const commandId = "0F0E0D0C-0B0A-4908-8706-050403020100";
    for (const type of ["stop", "continue_inline", "keep_working"])
      expect(turnCommandSchema.parse({ commandId, command: { type } }).commandId).toBe(commandId.toLowerCase());
    const operationId = commandId;
    for (const command of [
      { type: "steer", text: "x" }, { type: "answer", questionId: operationId, text: "x" },
      { type: "approval", operationId, approved: false }, { type: "start_plan", operationId },
      { type: "change_plan", operationId, text: "x" },
    ])
      expect(turnCommandSchema.safeParse({ commandId, command }).success, command.type).toBe(true);
    // An approval names its operation and nothing else: no input, no card, no list.
    for (const command of [
      { type: "pause" }, { type: "stop", extra: 1 }, { type: "steer", text: " " }, { type: "steer", text: "x", files: [] },
      { type: "approval", operationId, approved: true, input: {} }, { type: "approval", approved: true },
      { type: "approval", operationId, approved: "yes" }, { type: "approval", operationId: [operationId], approved: true },
    ])
      expect(turnCommandSchema.safeParse({ commandId, command }).success).toBe(false);
  });
});
