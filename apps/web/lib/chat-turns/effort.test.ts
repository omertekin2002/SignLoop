import { describe, expect, it, vi } from "vitest";
import { EFFORT_NOTES, effortExtension } from "../turn-tools/effort-tool";
import { decideEffort, newEffort, type TurnEffort } from "./effort";

const free = { fixed: false, auto: true };
const asks = { fixed: false, auto: false };
const to = (level: "instant" | "thinking" | "deep") => ({ level, reason: "Why" });

describe("decideEffort", () => {
  it("changes on Auto, up or down, to each level once", () => {
    let effort = newEffort("deep");
    for (const level of ["instant", "thinking", "deep"] as const) {
      const decision = decideEffort(effort, to(level), free);
      expect(decision.type).toBe("change");
      effort = (decision as { next: TurnEffort }).next;
    }
    expect(effort).toEqual({ level: "deep", start: "deep", changed: ["instant", "thinking", "deep"] });
    expect(decideEffort(effort, to("instant"), free)).toEqual({ type: "used" });
    expect(decideEffort(effort, to("deep"), free)).toEqual({ type: "same" });
  });

  it("holds a chosen level whatever the setting", () => {
    for (const auto of [true, false])
      for (const level of ["instant", "thinking", "deep"] as const)
        expect(decideEffort(newEffort("thinking"), to(level), { fixed: true, auto })).toEqual({ type: "fixed" });
  });

  it("offers what lies above the start when the owner decides, and keeps the latest offer", () => {
    const first = decideEffort(newEffort("instant"), to("thinking"), asks) as { next: TurnEffort };
    expect(first).toMatchObject({ type: "offer", next: { level: "instant", changed: [], offer: { to: "thinking" } } });
    expect(decideEffort(first.next, to("deep"), asks)).toMatchObject({ type: "offer", next: { offer: { to: "deep" } } });
    const lowered = decideEffort(newEffort("thinking"), to("instant"), asks) as { next: TurnEffort };
    expect(lowered).toMatchObject({ type: "change", next: { level: "instant" } });
    expect(decideEffort(lowered.next, to("thinking"), asks)).toMatchObject({ type: "change" });
  });
});

describe("set_effort", () => {
  const run = (effort: TurnEffort | null, input: object, owner = free) => {
    const onChange = vi.fn();
    const tools = effortExtension({ effort: () => effort, ...owner, onChange }).createTools!({} as never);
    const { execute } = tools.set_effort as unknown as { execute: (value: object, options: object) => Promise<unknown> };
    return { onChange, result: execute(input, {}) };
  };

  it("takes one change a step", async () => {
    const { onChange, result } = run(null, to("deep"));
    expect(await result).toEqual({ applied: false, note: EFFORT_NOTES.busy });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("gives the reader a reason on one line, with nothing hidden in it", async () => {
    const { onChange, result } = run(newEffort("instant"), { level: "thinking", reason: "Three\n texts\u202e" });
    expect(await result).toEqual({ applied: true, level: "thinking", note: EFFORT_NOTES.change });
    expect(onChange.mock.calls[0]![1]).toEqual({ level: "thinking", reason: "Three texts⟨U+202E⟩" });
  });
});
