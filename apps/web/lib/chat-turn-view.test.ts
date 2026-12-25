import { describe, expect, it } from "vitest";
import type { TurnToolActivity } from "./chat-turn-events";
import {
  canKeepWorking,
  canThinkLonger,
  offerText,
  formatWorked,
  modelAndLevel,
  modelName,
  parseTurnActivity,
  pendingTurnView,
  phaseLabel,
  savedTurnView,
  summarizeSteps,
  turnPhase,
  turnRows,
  type TurnView,
} from "./chat-turn-view";
import type { RunStatus } from "./chat-runs/types";

const call = (id: string, tool: string, change: Partial<TurnToolActivity> = {}): TurnToolActivity => ({
  id, tool: tool as TurnToolActivity["tool"], query: id, status: "complete", ...change,
});
const view = (change: Partial<TurnView> = {}): TurnView => ({
  ...pendingTurnView(), runId: "run", status: "working", ...change,
});

describe("the header", () => {
  it.each([
    [{}, "Thinking…"],
    [{ answering: true }, null],
    [{ answering: true, toolActivity: [call("a", "search_web")] }, "Working · 41s"],
    [{ status: "verifying" }, "Checking the result"],
    [{ status: "waiting" }, "Waiting to continue"],
    [{ status: "needs_input" }, "Needs your answer"],
    [{ status: "completed", answering: true }, null],
    [{ status: "completed", toolActivity: [call("a", "search_web")] }, "Worked for 41s"],
    [{ status: "partial" }, "Partly done"],
    [{ status: "blocked" }, "Couldn't finish"],
    [{ status: "cancelled" }, "Stopped after 41s"],
    [{ status: "failed" }, "Something went wrong"],
  ] as [Partial<TurnView>, string | null][])("%o reads %s", (change, label) => {
    expect(phaseLabel(view(change), "41s")).toBe(label);
  });

  it("names the model as people know it, and the level", () => {
    expect(modelName("claude-opus-5-6")).toBe("Opus 5.6");
    expect(modelName("anthropic/claude-sonnet-5.6")).toBe("Sonnet 5.6");
    expect(modelName("vendor/other-model:free")).toBe("vendor/other-model");
    expect(modelAndLevel(view({ model: "claude-opus-5-6", level: "thinking" }))).toBe("Opus 5.6 · Thinking");
    expect(modelAndLevel(view())).toBe("");
  });

  it("writes time in the units people use", () => {
    expect([0, 41_900, 134_000, 1_120_000, 3_720_000].map(formatWorked)).toEqual(["0s", "41s", "2m 14s", "18m 40s", "1h 02m"]);
  });

  it("stays in one phase while a working reply starts to answer", () => {
    const toolActivity = [call("a", "search_web")];
    expect(turnPhase(view({ toolActivity }))).toBe(turnPhase(view({ toolActivity, answering: true })));
  });
});

describe("the steps", () => {
  it("puts each step's note before its calls, and marks a change of level", () => {
    const effort = (step: number, level: "instant" | "thinking") => ({ step, level, model: "m", by: "thread" as const });
    const rows = turnRows(view({
      commentary: [{ step: 0, text: "Searching first." }, { step: 1, text: "Now the page." }],
      toolActivity: [call("a", "search_web", { step: 0 }), call("b", "read_url", { step: 1 })],
      effortTrail: [effort(0, "instant"), effort(1, "thinking")],
    }));
    expect(rows.map((row) => (row.kind === "tool" ? row.label : (row.kind === "cell" ? row.cell.id : row.text)))).toEqual([
      "Searching first.", "Searched", "Changed to Thinking", "Now the page.", "Read page",
    ]);
  });

  it("gives the reason of a change the model made, up and down", () => {
    const entry = (step: number, level: "instant" | "thinking" | "deep", reason?: string) =>
      ({ step, level, model: "m", by: "model" as const, ...(reason ? { reason } : {}) });
    const rows = turnRows(view({ effortTrail: [entry(0, "instant"), entry(1, "deep", "Many sources"), entry(2, "thinking", "Simpler now")] }));
    expect(rows).toMatchObject([{ kind: "level", text: "Thinking harder · Many sources" }, { text: "Thinking less · Simpler now" }]);
  });

  it("names a tool this page does not know, and never calls it a search", () => {
    const [activity] = parseTurnActivity([{ id: "a", tool: "quantum_probe", query: "x", status: "complete" }]);
    expect(turnRows(view({ toolActivity: [activity!] }))[0]).toMatchObject({ label: "Used quantum_probe", target: "x" });
    expect(summarizeSteps([activity!])).toBe("Used quantum_probe");
    // Not even one named after something every object has.
    expect(summarizeSteps([call("a", "constructor")])).toBe("Used constructor");
  });

  it.each([
    ["private", "search_web", "Search not sent", /files or contracts/],
    ["address", "read_url", "Page not opened", /only opens addresses/],
    ["unsafe", "generate_image", "Image not requested", /safety check/],
  ] as const)("says why a %s request was not sent", (refused, tool, label, reason) => {
    const [row] = turnRows(view({ toolActivity: [call("a", tool, { status: "error", refused })] }));
    expect(row).toMatchObject({ label, status: "refused", statusLabel: "Not sent", reason: expect.stringMatching(reason) });
  });

  it("sums a short reply up in one line", () => {
    expect(summarizeSteps([call("a", "search_web"), call("b", "search_web")])).toBe("Searched 2 queries");
    expect(summarizeSteps([call("a", "search_web"), call("b", "read_url")])).toBe("Searched 1 query, read 1 page");
    expect(summarizeSteps([call("a", "search_web"), call("b", "read_url", { status: "error" })])).toBe("Searched 1 query, page unavailable");
    expect(summarizeSteps([call("a", "read_url", { status: "error", refused: "private" })])).toBe("Page not opened");
  });

  it("drops malformed saved calls", () => {
    expect(parseTurnActivity([null, { id: 1 }, { id: "a", query: "q", status: "odd" }])).toEqual([]);
    expect(parseTurnActivity("x")).toEqual([]);
  });
});

it("shows a saved reply only with a turn that ended, and offers Keep working once until it expires", () => {
  const turn = (status: RunStatus, continuation?: object) => savedTurnView({
    content: "Text", model: "m",
    turn: { runId: "run", status, workedMs: 1, effortTrail: [], commentary: [], ...(continuation ? { continuation } : {}) } as never,
  });
  expect(turn("working")).toBeNull();
  expect(savedTurnView({ content: "Text" })).toBeNull();
  const expiresAt = new Date(1_000).toISOString();
  expect(canKeepWorking(turn("partial", { expiresAt })!, 999)).toBe(true);
  expect(canKeepWorking(turn("partial", { expiresAt })!, 1_001)).toBe(false);
  expect(canKeepWorking(turn("partial", { expiresAt, usedBy: "x" })!, 0)).toBe(false);
  expect(canKeepWorking(turn("completed")!, 0)).toBe(false);
});

it("offers Think longer once, until it expires or is declined", () => {
  const offer = (change = {}) => view({
    effortOffer: { id: "o", from: "instant", to: "thinking", reason: "Three texts to compare. ", expiresAt: new Date(1_000).toISOString(), ...change },
  });
  expect(offerText(offer().effortOffer!)).toBe("SignLoop suggests Thinking for this: Three texts to compare.");
  expect(canThinkLonger(offer(), 999)).toBe(true);
  expect(canThinkLonger(offer(), 1_001)).toBe(false);
  expect(canThinkLonger(offer({ usedBy: "x" }), 0)).toBe(false);
  expect(canThinkLonger(offer({ declined: true }), 0)).toBe(false);
  expect(canThinkLonger(view(), 0)).toBe(false);
});

it("shows no piece of a contract's id as the target of a step", () => {
  const rows = (tool: string, query: string) =>
    turnRows({
      status: "completed", effortTrail: [], commentary: [],
      toolActivity: [{ id: "1", tool, query, status: "complete" }],
    } as unknown as Parameters<typeof turnRows>[0]);
  for (const [tool, query, target] of [
    ["save_notes", "1a2b3c4d…", ""],
    ["read_contract", '1a2b3c4d… find "late fee"', 'find "late fee"'],
    ["compare_drafts", "1a2b3c4d… vs 5e6f7a8b…", ""],
    ["record_decision", "Liability cap", "Liability cap"],
    // Another tool's words are its own.
    ["search_web", "deadbeef… meaning", "deadbeef… meaning"],
  ] as const)
    expect(rows(tool, query)[0], tool).toMatchObject({ kind: "tool", target });
});
