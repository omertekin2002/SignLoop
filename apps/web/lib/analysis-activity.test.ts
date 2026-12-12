import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAnalysisActivity,
  createAnalysisActivityRelay,
  isAnalysisActivity,
  MAX_REASONING_EVENT_TEXT,
  type AnalysisActivity,
  type AnalysisActivityCall,
} from "./analysis-activity";

const running = (
  id: string,
  model: string,
  attempt = 1,
): Extract<AnalysisActivity, { kind: "call" }> => ({
  kind: "call",
  id,
  label: `Call ${id}`,
  status: "running",
  model,
  attempt,
});

describe("isAnalysisActivity", () => {
  it("accepts call and reasoning events", () => {
    expect(isAnalysisActivity(running("contract", "gpt-6.2-sol"))).toBe(true);
    expect(
      isAnalysisActivity({ kind: "call", id: "merge", label: "Combining", status: "skipped" }),
    ).toBe(true);
    expect(isAnalysisActivity({ kind: "reasoning", id: "contract", text: "**Reading**" })).toBe(true);
  });

  it.each([
    null,
    { kind: "reasoning", id: "contract", text: "" },
    { kind: "reasoning", id: "contract", text: "x".repeat(MAX_REASONING_EVENT_TEXT + 1) },
    { kind: "call", id: "", label: "Reading", status: "running" },
    { kind: "call", id: "contract", label: "Reading", status: "thinking" },
    { kind: "call", id: "contract", label: "Reading", status: "running", attempt: 0 },
    { kind: "call", id: "contract", label: "Reading", status: "running", model: 7 },
    { kind: "tool", id: "contract", label: "Reading", status: "running" },
  ])("rejects a malformed event %#", (value) => {
    expect(isAnalysisActivity(value)).toBe(false);
  });
});

describe("applyAnalysisActivity", () => {
  const apply = (events: AnalysisActivity[]) =>
    events.reduce<AnalysisActivityCall[]>(applyAnalysisActivity, []);

  it("adds calls in order, appends reasoning, and updates the status", () => {
    expect(
      apply([
        running("section-1", "m"),
        running("section-2", "m"),
        { kind: "reasoning", id: "section-2", text: "**Fees**" },
        { kind: "reasoning", id: "section-2", text: "\n\nPayment is monthly." },
        { kind: "call", id: "section-1", label: "Call section-1", status: "done", model: "m", attempt: 1 },
      ]),
    ).toEqual([
      { id: "section-1", label: "Call section-1", status: "done", model: "m", attempt: 1, failedModels: [], reasoning: "" },
      { id: "section-2", label: "Call section-2", status: "running", model: "m", attempt: 1, failedModels: [], reasoning: "**Fees**\n\nPayment is monthly." },
    ]);
  });

  it("starts a later attempt's reasoning afresh and names the model that failed", () => {
    const [call] = apply([
      running("contract", "primary"),
      { kind: "reasoning", id: "contract", text: "First try" },
      running("contract", "fallback", 2),
      { kind: "reasoning", id: "contract", text: "Second try" },
    ]);
    expect(call).toMatchObject({
      model: "fallback",
      attempt: 2,
      failedModels: ["primary"],
      reasoning: "Second try",
    });
  });

  it("ignores reasoning for a call it has not seen", () => {
    expect(apply([{ kind: "reasoning", id: "merge", text: "Combining" }])).toEqual([]);
  });

  it("returns the same list for an event that changes nothing, so the page skips a render", () => {
    const calls = apply([running("contract", "m")]);
    expect(applyAnalysisActivity(calls, { kind: "reasoning", id: "other", text: "x" })).toBe(calls);
    expect(applyAnalysisActivity(calls, running("contract", "m"))).toBe(calls);
    // A late event from an earlier attempt changes nothing either.
    const retried = applyAnalysisActivity(calls, running("contract", "n", 2));
    expect(applyAnalysisActivity(retried, { ...running("contract", "n"), model: undefined })).toBe(
      retried,
    );
    // A change still makes a new list, keeping the other calls as they were.
    const two = applyAnalysisActivity(calls, running("merge", "m"));
    const done = applyAnalysisActivity(two, { ...running("merge", "m"), status: "done" });
    expect(done).not.toBe(two);
    expect(done[0]).toBe(two[0]);
  });

  it("returns the same list once the call list or a call's reasoning is full", () => {
    const full = apply(Array.from({ length: 50 }, (_, index) => running(`call-${index}`, "m")));
    expect(applyAnalysisActivity(full, running("one-more", "m"))).toBe(full);
    const long = "x".repeat(MAX_REASONING_EVENT_TEXT);
    const capped = apply([
      running("contract", "m"),
      ...Array.from({ length: 4 }, () => ({ kind: "reasoning" as const, id: "contract", text: long })),
    ]);
    expect(capped[0]!.reasoning).toHaveLength(60_000);
    expect(applyAnalysisActivity(capped, { kind: "reasoning", id: "contract", text: "more" })).toBe(
      capped,
    );
  });
});

describe("createAnalysisActivityRelay", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("batches reasoning per call and sends it before that call's next event", () => {
    const sent: AnalysisActivity[] = [];
    const relay = createAnalysisActivityRelay((event) => sent.push(event));
    relay.report(running("section-1", "m"));
    relay.report({ kind: "reasoning", id: "section-1", text: "Reading " });
    relay.report({ kind: "reasoning", id: "section-1", text: "fees" });
    expect(sent).toHaveLength(1);
    relay.report({ kind: "call", id: "section-1", label: "Call section-1", status: "done", model: "m", attempt: 1 });
    expect(sent.slice(1)).toEqual([
      { kind: "reasoning", id: "section-1", text: "Reading fees" },
      { kind: "call", id: "section-1", label: "Call section-1", status: "done", model: "m", attempt: 1 },
    ]);
  });

  it("flushes batched reasoning on its timer and on close, then sends nothing more", () => {
    const sent: AnalysisActivity[] = [];
    const relay = createAnalysisActivityRelay((event) => sent.push(event), { flushMs: 400 });
    relay.report({ kind: "reasoning", id: "a", text: "one" });
    vi.advanceTimersByTime(399);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([{ kind: "reasoning", id: "a", text: "one" }]);
    relay.report({ kind: "reasoning", id: "b", text: "two" });
    relay.close();
    expect(sent.at(-1)).toEqual({ kind: "reasoning", id: "b", text: "two" });
    relay.report(running("c", "m"));
    relay.report({ kind: "reasoning", id: "c", text: "late" });
    vi.runAllTimers();
    expect(sent).toHaveLength(2);
  });

  it("splits long text into bounded events", () => {
    const sent: AnalysisActivity[] = [];
    const relay = createAnalysisActivityRelay((event) => sent.push(event));
    relay.report({ kind: "reasoning", id: "a", text: "x".repeat(MAX_REASONING_EVENT_TEXT + 5) });
    relay.close();
    expect(sent.map((event) => event.kind === "reasoning" && event.text.length)).toEqual([
      MAX_REASONING_EVENT_TEXT,
      5,
    ]);
    expect(sent.every(isAnalysisActivity)).toBe(true);
  });

  it("stops reasoning, but not call events, once the byte budget is spent", () => {
    const sent: AnalysisActivity[] = [];
    const relay = createAnalysisActivityRelay((event) => sent.push(event), { maxBytes: 200 });
    relay.report({ kind: "reasoning", id: "a", text: "x".repeat(100) });
    vi.runAllTimers();
    relay.report({ kind: "reasoning", id: "a", text: "y".repeat(100) });
    vi.runAllTimers();
    relay.report({ kind: "reasoning", id: "a", text: "z" });
    relay.report({ kind: "call", id: "a", label: "Call a", status: "done" });
    relay.close();
    expect(sent).toEqual([
      { kind: "reasoning", id: "a", text: "x".repeat(100) },
      { kind: "call", id: "a", label: "Call a", status: "done" },
    ]);
  });
});
