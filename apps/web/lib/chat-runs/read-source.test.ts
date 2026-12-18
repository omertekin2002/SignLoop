import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import { EMPTY_USAGE, MAX_NO_PROGRESS_STREAK } from "./budget";
import type { TaskContext } from "./context";
import { applyStall, batchProgress, recordProgress } from "./progress";
import { canonicalDigest } from "./store";
import { taskMenu } from "./task-tools";
import {
  initialWork,
  type RunAction,
  type RunRow,
  type SourceCapture,
} from "./types";

function makeRun(): RunRow {
  return {
    id: randomUUID(),
    userId: "owner-1",
    threadId: randomUUID(),
    status: "working",
    version: 1,
    goalVersion: 1,
    generation: 1,
    dispatchKey: randomUUID(),
    workflowId: "wf-1",
    runtimeVersion: 2,
    input: {
      text: "Compare 24 sources and create a TXT file.",
      files: [],
      budgetMinutes: 30,
    },
    work: initialWork(),
    usage: { ...EMPTY_USAGE },
    remainingMs: 30 * 60_000,
    wakeInMs: 0,
    leaseLive: false,
    slot: null,
    expiresAt: null,
    asOf: new Date("2026-12-17T00:00:00.000Z"),
    lastSeq: 0,
    commandSeq: 0,
    message: "",
    turnId: randomUUID(),
    inputDigest: "digest",
  };
}

function makeSource(passage: string): SourceCapture {
  return {
    id: randomUUID(),
    url: "https://vendor.example.com/pricing",
    title: "Pricing",
    status: 200,
    passage,
    digest: "d1",
    actionId: randomUUID(),
  };
}

function makeReadAction(sourceId: string, offset?: number): RunAction {
  const input =
    offset === undefined ? { id: sourceId } : { id: sourceId, offset };
  return {
    id: randomUUID(),
    callId: randomUUID(),
    tool: "read_source",
    input,
    effect: "read",
    batch: 1,
    ordinal: 0,
    goalVersion: 1,
    state: "succeeded",
    result: {},
    receipt: null,
    digest: canonicalDigest(["read_source", input]),
  };
}

function makeContext(
  sources: SourceCapture[],
  actions: RunAction[] = [],
): TaskContext {
  return {
    previous: [],
    documents: [],
    selected: [],
    allDrafts: [],
    files: [],
    sources,
    actions,
    focus: null,
    guard: createContractEgressGuard(),
  };
}

describe("read_source paging and repeat protection", () => {
  it("returns a real nextOffset for long passages and handles surrogate boundaries safely", async () => {
    const longPassage = "a".repeat(11_999) + "😀" + "b".repeat(5_000);
    const source = makeSource(longPassage);
    const run = makeRun();
    const menu = taskMenu(
      run,
      makeContext([source]),
      new AbortController().signal,
    );

    const first = await menu.execute(makeReadAction(source.id));
    expect(first.failed).toBeUndefined();
    const firstOut = first.output as {
      nextOffset: number | null;
      alreadyRead?: boolean;
      content: string;
    };
    expect(firstOut.nextOffset).toBe(11_999);
    expect(firstOut.alreadyRead).toBeUndefined();

    const second = await menu.execute(
      makeReadAction(source.id, firstOut.nextOffset!),
    );
    const secondOut = second.output as {
      nextOffset: number | null;
      alreadyRead?: boolean;
      content: string;
    };
    expect(secondOut.nextOffset).toBeNull();
    expect(secondOut.alreadyRead).toBeUndefined();
    expect(secondOut.content).toContain("😀");

    // Starting on a trailing surrogate skips it instead of emitting invalid UTF-16.
    const midSurrogate = await menu.execute(makeReadAction(source.id, 12_000));
    const midOut = midSurrogate.output as { content: string };
    expect(midOut.content).not.toMatch(/\p{Cs}/u);
  });

  it("counts the actual start of a Unicode window and rejects offsets past the last character", async () => {
    const source = makeSource("😀text");
    const menu = taskMenu(
      makeRun(),
      makeContext([source], [makeReadAction(source.id, 1)]),
      new AbortController().signal,
    );
    expect(
      (await menu.execute(makeReadAction(source.id, 2))).output,
    ).toMatchObject({
      alreadyRead: true,
      content: expect.stringContaining("text"),
    });
    for (const offset of [source.passage.length, 200_000]) {
      expect(
        (await menu.execute(makeReadAction(source.id, offset))).failed,
      ).toBe(true);
    }
  });

  it("flags a repeated read_source window on the second read and denies the third", async () => {
    const source = makeSource("Short captured pricing text.");
    const run = makeRun();

    const once = makeReadAction(source.id);
    const menuSecond = taskMenu(
      run,
      makeContext([source], [once]),
      new AbortController().signal,
    );
    const second = await menuSecond.execute(makeReadAction(source.id));
    expect(second.failed).toBeUndefined();
    expect(second.output).toMatchObject({
      alreadyRead: true,
      nextOffset: null,
      note: expect.stringContaining("already read"),
    });

    const twice = [makeReadAction(source.id), makeReadAction(source.id, 0)];
    const menuThird = taskMenu(
      run,
      makeContext([source], twice),
      new AbortController().signal,
    );
    const third = await menuThird.execute(makeReadAction(source.id));
    expect(third.failed).toBe(true);
    expect(third.output).toMatchObject({
      error: expect.stringContaining("already read"),
    });
  });

  it("stops a 24-source read_source loop via recordProgress + applyStall instead of looping indefinitely", () => {
    const run = makeRun();
    const sources = Array.from({ length: 24 }, (_, i) =>
      makeSource(`Vendor ${i} pricing`),
    );
    const ctx = makeContext(sources);
    let work = run.work;
    let sawChangeStrategy = false;
    let sawBlocked = false;

    for (let i = 0; i < 24; i++) {
      const action = makeReadAction(sources[i]!.id);
      const { key, progress } = batchProgress([action], ctx);
      expect(progress).toBe(false);
      const recorded = recordProgress(run, work, key, progress);
      work = recorded.work;
      if (recorded.stall === "change_strategy") sawChangeStrategy = true;
      if (recorded.stall === "blocked") {
        sawBlocked = true;
        const applied = applyStall(run, work, recorded.stall);
        work = applied.work;
        break;
      }
      work = applyStall(run, work, recorded.stall).work;
    }

    expect(sawChangeStrategy).toBe(true);
    expect(sawBlocked).toBe(true);
    expect(work.progress.length).toBe(MAX_NO_PROGRESS_STREAK + 2);
    expect(work.next).toBe("finish");
    expect(work.ending?.status).toBe("blocked");
  });

  it("retains more than 16 progress entries so cycles longer than 16 are not forgotten", () => {
    const run = makeRun();
    let work = run.work;
    for (let i = 0; i < 20; i++) {
      work = recordProgress(run, work, [`step-${i}`], true).work;
    }
    expect(work.progress.length).toBe(20);
  });
});
