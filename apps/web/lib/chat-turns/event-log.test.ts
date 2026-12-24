import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnEventBody } from "../chat-turn-events";
import { EventWriter, fitEvents, storableJson } from "./event-log";
import { EVENT_FLUSH_MS } from "./limits";

const delta = (text: string, step = 0) => ({ type: "delta", step, text }) as const;
const stepEnd = { type: "step", step: 0, commentary: true } as const;

describe("EventWriter", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  function writer(append?: (events: TurnEventBody[]) => Promise<number>) {
    const saved: TurnEventBody[][] = [];
    const synced: number[] = [];
    const onError = vi.fn();
    let seq = 0;
    const log = new EventWriter({
      append:
        append ??
        (async (events) => {
          saved.push(events);
          return (seq += events.length);
        }),
      onSynced: (value) => synced.push(value),
      onError,
    });
    return { log, saved, synced, onError };
  }

  it("joins text for up to 400 ms and writes it once", async () => {
    const { log, saved, synced } = writer();
    log.push(delta("One "));
    await vi.advanceTimersByTimeAsync(EVENT_FLUSH_MS - 1);
    log.push(delta("two"));
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toEqual([[delta("One two")]]);
    expect(synced).toEqual([1]);
    await vi.advanceTimersByTimeAsync(EVENT_FLUSH_MS * 3);
    expect(saved).toHaveLength(1);
  });

  it("writes any other event at once, after the text before it", async () => {
    const { log, saved } = writer();
    log.push(delta("Before"));
    log.push(stepEnd);
    log.push(delta("After", 1));
    await vi.advanceTimersByTimeAsync(0);
    expect(saved.flat()).toEqual([delta("Before"), stepEnd, delta("After", 1)]);
  });

  it("keeps the order when a write is slow, and hands a commit all that is left", async () => {
    const saved: string[] = [];
    let release = () => {};
    const { log } = writer(async (events) => {
      if (!saved.length) await new Promise<void>((resolve) => (release = resolve));
      saved.push(...events.map((event) => (event.type === "delta" ? event.text : event.type)));
      return saved.length;
    });
    log.push(delta("a"));
    log.push(stepEnd);
    await vi.advanceTimersByTimeAsync(0);
    log.hold();
    log.push(delta("b", 1));
    log.push({ ...stepEnd, step: 1 });
    const commit = log.commit(async (events) => {
      saved.push(`commit:${events.length}`);
      return 9;
    });
    release();
    await commit;
    expect(saved).toEqual(["a", "step", "commit:2"]);
  });

  it("reports a failed write, and drops a step that is given up", async () => {
    const { log, onError } = writer(async () => {
      throw new Error("database");
    });
    log.push(stepEnd);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledOnce();
    log.push(delta("dropped"));
    await log.discard();
    const left = vi.fn(async (events: TurnEventBody[]) => events.length);
    await log.commit(left);
    expect(left).toHaveBeenCalledWith([]);
  });
});

describe("what the log can store", () => {
  it("splits text over the row limit by its UTF-8 bytes, never inside a character", () => {
    const text = "😀ş".repeat(20_000);
    const parts = fitEvents(delta(text));
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts)
      expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(60_000);
    expect(parts.map((part) => (part.type === "delta" ? part.text : "")).join("")).toBe(text);
    expect(parts.every((part) => part.type === "delta" && !/\p{Surrogate}/u.test(part.text))).toBe(true);
    expect(() => fitEvents({ type: "error", error: "x".repeat(70_000), retrying: false })).toThrow();
  });
  it("removes what jsonb refuses", () => {
    expect(storableJson({ a: "x\0y\ud800", b: ["\0"], c: undefined, d: 1 })).toEqual({
      a: "xy\ufffd", b: [""], d: 1,
    });
  });
});
