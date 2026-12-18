import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunSnapshot,
  loadWorkerRun,
} from "./store";
import { submitCommand } from "./commands";
import { compileGoal } from "./goal";
import { carryForUpdate, requirementStates, VERIFIERS } from "./records";
import type {
  Blocker,
  CheckRecord,
  CoverageSignal,
  Requirement,
  RunInput,
  RunWork,
} from "./types";

// WP2 U4: a steer keeps the check records the update cannot affect, and the snapshot carries
// each requirement's state with catalogue text only (design §2.3, §2.13). This file proves the
// two hunks that use records.ts (the steer in commands.ts, the snapshot in store.ts); which
// records stay and which state a requirement takes are records.ts's rules, tested in
// records.test.ts and completion.integration.test.ts, so they are compared here, never pinned.

const REQUEST = comparisonCase.turns[0]!.user;
const TRIAL_STEER = "Only recommend products with a confirmed free trial.";
const [R1, R2, R3, R4] = compileGoal([REQUEST]) as [
  Requirement,
  Requirement,
  Requirement,
  Requirement,
];
const PRODUCTS = [
  "Slotwise",
  "Cadence Hub",
  "Bookwell",
  "Meetfold",
  "Tandem Slots",
  "Calendrome",
  "Quorum Book",
  "Pinpoint Rooms",
];
const TXT = "scheduling-comparison.txt@0123456789abcdef";
const PDF = "scheduling-recommendation.pdf@fedcba9876543210";
/** Model-facing feedback: it must never reach the snapshot. */
const PRIVATE = "Private checker feedback quoting https://slotwise.example.com";

const signal = (
  key: string,
  requirementId: string,
  check: string,
): CoverageSignal => ({
  key,
  kind: key.split(":")[0]!,
  words: key,
  check,
  requirementId,
  by: "check",
});
const COVERAGE: CoverageSignal[] = [
  signal(
    "products:8",
    R1.id,
    `8 products: ${PRODUCTS.slice(0, 6).join(", ")}, +2`,
  ),
  signal("count:8", R1.id, "8 products"),
  signal("seats:12", R1.id, "Priced for 12 people"),
  signal("sources", R1.id, "Facts from public pages the task reads"),
  signal("billing:monthly", R2.id, "Monthly billing"),
  signal("format:txt", R3.id, "1 TXT file"),
  signal("format:pdf", R3.id, "1 PDF"),
  signal("page_limit:1", R3.id, "PDF of at most 1 page"),
  signal("recommendation", R3.id, "A recommendation that matches the table"),
  signal(
    "unknown:permitted",
    R4.id,
    "Unknown prices allowed when a page can't be read",
  ),
];
const record = (
  subject: string,
  requirementId: string,
  overrides: Partial<CheckRecord> = {},
): CheckRecord => {
  const family = overrides.family ?? "comparison";
  return {
    requirementId,
    subject,
    family,
    goalVersion: 1,
    inputDigest: "in-1",
    outputs: [TXT],
    outputDigest: "out-1",
    verifier: VERIFIERS[family],
    result: "passed",
    evidence: [],
    feedback: PRIVATE,
    seq: 5,
    ...overrides,
  };
};
/** The first-release result's checks, every one passing at goal version 1. */
const passingRecords = (): CheckRecord[] => [
  ...PRODUCTS.map((product) =>
    record(`row:${product}`, R2.id, {
      result: product === "Cadence Hub" ? "exception" : "passed",
    }),
  ),
  record("table", R1.id),
  record("trial", R3.id, { outputs: [PDF] }),
  record("recommendation", R3.id, { outputs: [PDF] }),
  record("file:txt", R3.id, { family: "files" }),
  record("file:pdf", R3.id, { family: "files", outputs: [PDF] }),
  record("pages:pdf", R3.id, { family: "files", outputs: [PDF] }),
  record("sources", R1.id, { family: "evidence" }),
  ...[R1, R2, R3, R4].map((r) =>
    record("review", r.id, { family: "review", seq: 6 }),
  ),
];
const BLOCKER: Blocker = {
  requirementId: R4.id,
  subject: "row:Cadence Hub",
  goalVersion: 1,
  seq: 5,
  kind: "generic",
  reason: "This part stayed unverified after three tries.",
  unblock: "To finish, rephrase this part or add the missing information.",
};

/** The fields of a snapshot requirement (§4.2 store.ts contract). */
const VIEW_KEYS = [
  "id",
  "criterion",
  "checked",
  "state",
  "note",
  "unblock",
  "interpretation",
  "progress",
];

/** What the snapshot must send for a work state: records.ts's view, optional fields only when set. */
const expectedRequirements = (work: RunWork, goalVersion: number) =>
  requirementStates(work, goalVersion).map((view) =>
    Object.fromEntries(
      VIEW_KEYS.flatMap((key) => {
        const value = (view as Record<string, unknown>)[key];
        return value === undefined ||
          (key === "interpretation" && !(value as string[]).length) ||
          (key !== "checked" && value === "")
          ? []
          : [[key, value]];
      }),
    ),
  );

/** The reviewer-verdict predicate the snapshot used before states existed (`checked`). */
const reviewerChecked = (work: RunWork, goalVersion: number, id: string) =>
  work.checks.some(
    (check) =>
      work.candidate?.goalVersion === goalVersion &&
      check.candidateDigest === work.reviewedDigest &&
      check.goalVersion === goalVersion &&
      check.requirementId === id &&
      (check.status === "passed" || check.status === "exception"),
  );

/** The fields a steer carries from records.ts (§4.2 commands.ts contract). */
const CARRIED = [
  "records",
  "inputSets",
  "invalidations",
  "improvements",
  "summary",
  "checkSeq",
] as const;

async function begin() {
  const owner = await taskOwner();
  const input: RunInput = { text: REQUEST, files: [], budgetMinutes: 30 };
  const result = await acceptRun(owner, randomUUID(), input);
  if (!("id" in result)) throw Error("unexpected replay");
  const dispatch = (await claimDispatches(result.id))[0]!;
  const worker = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(worker)).toBe(true);
  const read = async () => {
    const run = await loadWorkerRun(worker);
    if (!run) throw Error("Run not accessible");
    return run;
  };
  const write = async (work: RunWork) =>
    db().query("UPDATE chat_runs SET work_json=$2 WHERE id=$1", [
      result.id,
      JSON.stringify(work),
    ]);
  return { ...owner, id: result.id, read, write };
}

database("check records across a steer and in the snapshot", () => {
  setupTaskDatabase();

  it("sends each requirement's state with catalogue text only, and keeps the reviewer's checked flag", async () => {
    const a = await begin();
    const run = await a.read();
    const failing = record("file:txt", R3.id, {
      family: "files",
      result: "failed",
      note: "The requested TXT didn't pass its checks yet.",
    });
    await a.write({
      ...run.work,
      next: "decide",
      requirements: [R1, R2, R3, R4],
      coverage: COVERAGE,
      records: [
        ...passingRecords().filter(
          (r) => r.family !== "review" && r.subject !== "file:txt",
        ),
        failing,
      ],
      blockers: [BLOCKER],
      checkSeq: 6,
      assumptions: ["Dates use the ISO format."],
      improvements: ["Add each tool's annual price as a second column."],
    });
    const snapshot = (await getRunSnapshot(a.userId, a.id))!;
    expect(snapshot.requirements).toEqual(
      expectedRequirements((await a.read()).work, 1),
    );
    // The seed exercises every optional field and more than one state, so the comparison
    // above covers the whole projection.
    for (const key of ["note", "unblock", "interpretation", "progress"])
      expect(snapshot.requirements.some((r) => key in r)).toBe(true);
    expect(
      new Set(snapshot.requirements.map((r) => r.state)).size,
    ).toBeGreaterThan(1);
    for (const r of snapshot.requirements)
      expect(VIEW_KEYS).toEqual(expect.arrayContaining(Object.keys(r)));
    expect(snapshot.assumptions).toEqual(["Dates use the ISO format."]);
    expect(snapshot.improvements).toEqual([
      "Add each tool's annual price as a second column.",
    ]);
    // Records, coverage and blockers stay private: only the projected view leaves the server.
    const json = JSON.stringify(snapshot);
    expect(json).not.toContain(PRIVATE);
    for (const key of ["records", "coverage", "blockers", "checkSeq"])
      expect(snapshot).not.toHaveProperty(key);

    // The reviewer's verdict for the current candidate still decides `checked`.
    await a.write({
      ...(await a.read()).work,
      candidate: { text: "Answer", files: [], goalVersion: 1 },
      reviewedDigest: "reviewed",
      checks: [
        {
          requirementId: R1.id,
          goalVersion: 1,
          verifier: "files-v2+review-v2",
          candidateDigest: "reviewed",
          status: "passed",
          feedback: PRIVATE,
          sourceIds: [],
        },
      ],
    });
    const reviewedWork = (await a.read()).work;
    const reviewed = (await getRunSnapshot(a.userId, a.id))!;
    expect(reviewed.requirements.map((r) => r.checked)).toEqual(
      [R1, R2, R3, R4].map((r) => reviewerChecked(reviewedWork, 1, r.id)),
    );
    expect(reviewed.requirements.map((r) => r.checked)).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(reviewed.requirements).toEqual(
      expectedRequirements(reviewedWork, 1),
    );
    expect(JSON.stringify(reviewed)).not.toContain(PRIVATE);

    // An empty list of ideas is left out.
    await a.write({ ...reviewedWork, improvements: [] });
    expect(await getRunSnapshot(a.userId, a.id)).not.toHaveProperty(
      "improvements",
    );
  });

  it("carries what records.ts keeps across a steer and resets the rest", async () => {
    const a = await begin();
    const run = await a.read();
    const history = run.work.history;
    await a.write({
      ...run.work,
      next: "review",
      requirements: [R1, R2, R3, R4],
      coverage: COVERAGE,
      records: passingRecords(),
      inputSets: { "in-1": ["cap-1"] },
      blockers: [BLOCKER],
      strikes: { "x|y": { kind: "k", count: 2, inputDigest: "d" } },
      checkSeq: 6,
      verifiedSeq: 4,
      assumptions: ["Dates use the ISO format."],
      improvements: ["Add each tool's annual price as a second column."],
      summary: {
        earlier: ["read_url slotwise.example.com/pricing → succeeded"],
        status: "Verified 7 of 8 prices.",
      },
    });
    const before = (await a.read()).work;
    await submitCommand(a.userId, a.id, {
      commandId: randomUUID(),
      expectedVersion: run.version,
      action: { type: "steer", text: TRIAL_STEER },
    });
    const steered = await a.read();
    expect(steered.goalVersion).toBe(2);
    const work = steered.work;
    expect(work.next).toBe("plan");
    expect(work.amendments).toEqual([TRIAL_STEER]);
    expect(work.history).toEqual(history);
    expect(work.requirements).toEqual([]);
    expect(work.checks).toEqual([]);
    expect(work.assumptions).toEqual([]);
    // Every field records.ts carries for the version the update creates, and nothing else.
    const carried = carryForUpdate(before, TRIAL_STEER, 2);
    for (const key of CARRIED) expect(work[key]).toEqual(carried[key]);
    // Kept checks stay under the version they were made for, so they never count for the new
    // goal; the sequence keeps counting, and what was set aside is logged.
    expect(work.records!.length).toBeGreaterThan(0);
    expect(work.records!.every((r) => r.goalVersion === 1)).toBe(true);
    expect(work.checkSeq).toBeGreaterThan(before.checkSeq!);
    expect(work.invalidations!.length).toBeGreaterThan(0);
    expect(work.improvements).toEqual(before.improvements);
    expect(work.summary).toEqual(before.summary);
    for (const key of [
      "blockers",
      "strikes",
      "coverage",
      "verifiedSeq",
      "policy",
      "reviewPoints",
    ])
      expect(work).not.toHaveProperty(key);

    // Once the new goal is planned, the card shows the kept results as still valid, never checked.
    const R5 = compileGoal([REQUEST, TRIAL_STEER])[4]!;
    await a.write({ ...work, requirements: [R1, R2, R3, R4, R5] });
    const planned = (await a.read()).work;
    const snapshot = (await getRunSnapshot(a.userId, a.id))!;
    expect(snapshot.requirements).toEqual(expectedRequirements(planned, 2));
    expect(snapshot.requirements.map((r) => r.state)).toContain("kept");
    expect(snapshot.requirements.every((r) => !r.checked)).toBe(true);
    expect(snapshot.improvements).toEqual(before.improvements);
  });
});
