import { describe, expect, it } from "vitest";
import {
  applyTurnEvent,
  foldTurnEvent,
  openQuestion,
  MAX_COMMENTARY,
  MAX_COMMENTARY_CHARACTERS,
  type LiveTurn,
  type TurnEvent,
  type TurnEventBody,
} from "./chat-turn-events";

const start: LiveTurn = {
  runId: "run", turnId: "turn", userMessageId: "message", status: "working", lastSeq: 0, segment: 1,
  startedAt: "2026-12-24T00:00:00.000Z", activeMs: 0, level: "instant", model: "", answerText: "",
  commentary: [], toolActivity: [], effortTrail: [], plan: null, files: [], steers: [], questions: [], approvals: [], effects: [],
};
const tool = (id: string, status: "running" | "complete" = "complete") =>
  ({ type: "tool", activity: { id, tool: "read_url", query: id, status } }) as const;
const run = (events: TurnEventBody[], from = start) =>
  events.reduce<LiveTurn>((turn, event, index) => {
    const next = applyTurnEvent(turn, { ...event, seq: from.lastSeq + index + 1 } as TurnEvent);
    if (next === "resync") throw new Error("gap");
    return next;
  }, from);

describe("applyTurnEvent", () => {
  it("applies each number once, in order, and asks for the turn again on a gap", () => {
    const one = run([{ type: "delta", step: 0, text: "Hello" }]);
    expect(one).toMatchObject({ lastSeq: 1, answerText: "Hello" });
    const repeat = { seq: 1, type: "delta", step: 0, text: "Hello" } as const;
    expect(applyTurnEvent(one, repeat)).toBe(one);
    expect(applyTurnEvent(one, { ...repeat, seq: 3 })).toBe("resync");
    expect(start.answerText).toBe("");
  });

  it("withdraws what was open when the owner adds a message, and not what is asked later", () => {
    const ask = (id: string): TurnEventBody => ({
      type: "question",
      question: { id, text: id, options: [], blocking: true },
    });
    const turn = run([
      ask("one"),
      { type: "steer", id: "1", text: "Do both", state: "received" },
      { type: "steer", id: "1", text: "Do both", state: "applied", step: 1 },
      ask("two"),
    ]);
    expect(turn.questions).toMatchObject([{ id: "one", withdrawn: true }, { id: "two" }]);
    expect(openQuestion(turn)?.id).toBe("two");
    // The same message seen again, or read by the reply, takes back nothing new.
    const again = run([{ type: "steer", id: "1", text: "Do both", state: "received" }], turn);
    expect(openQuestion(again)?.id).toBe("two");
  });

  it("keeps an image for the answer when other steps come between", () => {
    const image = (id: string) =>
      `![Generated image](/api/chat/threads/0f0e0d0c-0000-4000-8000-000000000000/images/${id})\n\n`;
    const [first, second] = [image("aaaaaaaa-0000-4000-8000-000000000001"), image("aaaaaaaa-0000-4000-8000-000000000002")];
    const turn = run([
      { type: "delta", step: 1, text: first },
      { type: "delta", step: 1, text: "Checking one more thing." },
      { type: "step", step: 1, commentary: true },
      { type: "delta", step: 2, text: second },
      { type: "step", step: 2, commentary: true },
      { type: "delta", step: 3, text: "Here they are." },
      { type: "step", step: 3, commentary: false },
    ]);
    expect(turn.answerText).toBe(`${first}${second}Here they are.`);
    expect(turn.commentary).toEqual([{ step: 1, text: "Checking one more thing." }]);
  });

  it("moves the text of a step that called tools into the notes, and keeps the answer", () => {
    const turn = run([
      { type: "delta", step: 0, text: "Looking " }, { type: "delta", step: 0, text: "it up." },
      tool("a", "running"), tool("a"),
      { type: "step", step: 0, commentary: true },
      { type: "step", step: 1, commentary: true },
      { type: "delta", step: 2, text: "Answer" },
      { type: "step", step: 2, commentary: false },
      { type: "done", status: "completed", messageId: "reply" },
    ]);
    expect(turn).toMatchObject({
      status: "completed", answerText: "Answer", commentary: [{ step: 0, text: "Looking it up." }],
    });
    expect(turn.toolActivity).toEqual([{ id: "a", tool: "read_url", query: "a", status: "complete" }]);
  });

  it("goes back to a saved step without repeating or losing anything before it", () => {
    const turn = run([
      { type: "delta", step: 0, text: "Kept" }, tool("a"), { type: "step", step: 0, commentary: true },
      { type: "delta", step: 1, text: "Lost" }, tool("b", "running"),
      { type: "step", step: 1, commentary: true },
      { type: "rewind", step: 1, answerText: "", activityIds: ["a"] },
      { type: "delta", step: 1, text: "Again" },
    ]);
    expect(turn.answerText).toBe("Again");
    expect(turn.commentary).toEqual([{ step: 0, text: "Kept" }]);
    expect(turn.toolActivity.map(({ id }) => id)).toEqual(["a"]);
  });

  it("replaces the answer on a revision and one step's level, not the others'", () => {
    const effort = (step: number, model: string) =>
      ({ type: "effort", step, model, level: "deep", by: "owner" }) as const;
    const turn = run([
      { type: "delta", step: 0, text: "Draft" }, { type: "revision", text: "Final" },
      effort(0, "expected"), effort(0, "served"), effort(1, "other"),
    ]);
    expect(turn).toMatchObject({ answerText: "Final", level: "deep", model: "other" });
    expect(turn.effortTrail).toEqual([
      { step: 0, model: "served", level: "deep", by: "owner" },
      { step: 1, model: "other", level: "deep", by: "owner" },
    ]);
  });

  it("keeps why the level changed, and takes a change back with the step that made it", () => {
    const base = { type: "effort", model: "m" } as const;
    const turn = run([
      { ...base, step: 0, level: "instant", by: "thread" },
      { ...base, step: 1, level: "thinking", by: "model", reason: "Three texts" },
      { ...base, step: 2, level: "deep", by: "model", reason: "Many more" },
    ]);
    expect(turn.effortTrail[1]).toEqual({ step: 1, model: "m", level: "thinking", by: "model", reason: "Three texts" });
    const back = foldTurnEvent(turn, { type: "rewind", step: 1, answerText: "", activityIds: [] });
    // Step 0 announced the level of step 1, and it is saved.
    expect(back).toMatchObject({ level: "thinking", effortTrail: [{ step: 0 }, { step: 1, reason: "Three texts" }] });
  });

  it("shows a wait, ends it, and skips an event it does not know", () => {
    const waiting = run([{ type: "status", status: "waiting", label: "Waiting" }]);
    expect(waiting).toMatchObject({ status: "waiting", waitReason: "handoff_off" });
    const working = run([{ type: "status", status: "working", label: "Working" }], waiting);
    expect(working).not.toHaveProperty("waitReason");
    const resumeAt = "2026-12-25T00:04:00.000Z";
    const tomorrow = run([{ type: "status", status: "waiting", label: "Waiting", reason: "allowance", resumeAt }], waiting);
    expect(tomorrow).toMatchObject({ waitReason: "allowance", resumeAt });
    expect(run([{ type: "status", status: "working", label: "Working" }], tomorrow)).not.toHaveProperty("resumeAt");
    const unknown = applyTurnEvent(working, { seq: 3, type: "later" } as unknown as TurnEvent);
    expect(unknown).toEqual({ ...working, lastSeq: 3 });
  });

  it("bounds the notes without cutting a character in half", () => {
    let turn = start;
    for (let step = 0; step < MAX_COMMENTARY + 5; step++)
      turn = [
        { type: "delta", step, text: "x".repeat(MAX_COMMENTARY_CHARACTERS - 1) + "😀" } as const,
        { type: "step", step, commentary: true } as const,
      ].reduce<LiveTurn>(foldTurnEvent, turn);
    expect(turn.commentary).toHaveLength(MAX_COMMENTARY);
    expect(turn.commentary[0]!.step).toBe(5);
    expect(turn.commentary[0]!.text).toHaveLength(MAX_COMMENTARY_CHARACTERS - 1);
  });
});
