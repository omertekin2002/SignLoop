import { describe, expect, it } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import { compileGoal } from "./goal";
import {
  ALL_PASS_STATUS,
  CHECK_LIMITS,
  STALLED_FEEDBACK,
  VERIFIERS,
  blockItems,
  blockerText,
  boundCheckState,
  carryForUpdate,
  checkStateBytes,
  checkSummary,
  coverageDigest,
  coverageSatisfied,
  focusedFeedback,
  inputDigestOf,
  interpretation,
  invalidateForPolicy,
  itemLabel,
  mergeRecords,
  requirementStates,
  reviewerOnly,
  satisfied,
  strikeItems,
  toRecords,
  topicsOf,
  unresolved,
} from "./records";
import {
  initialWork,
  type Blocker,
  type CheckRecord,
  type CoverageSignal,
  type Requirement,
  type RunWork,
  type Verdict,
} from "./types";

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

const signal = (
  key: string,
  requirementId: string,
  by: CoverageSignal["by"] = "check",
  check = key,
  words = key,
): CoverageSignal => ({
  key,
  kind: key.split(":")[0]!,
  words,
  check,
  requirementId,
  by,
});

/** The first-release interpretation (design §2.1's attribution). */
const COVERAGE: CoverageSignal[] = [
  signal(
    "products:8",
    R1.id,
    "check",
    `8 products: ${PRODUCTS.slice(0, 6).join(", ")}, +2`,
  ),
  signal("count:8", R1.id, "check", "8 products"),
  signal("seats:12", R1.id, "check", "Priced for 12 people"),
  signal("sources", R1.id, "check", "Facts from public pages the task reads"),
  signal("billing:monthly", R2.id, "check", "Monthly billing"),
  signal("sources", R2.id, "check", "Facts from public pages the task reads"),
  signal(
    "format:txt",
    R3.id,
    "check",
    "1 TXT file",
    "comparison table as a TXT file",
  ),
  signal(
    "format:pdf",
    R3.id,
    "check",
    "1 PDF",
    "one-page PDF with your recommendation",
  ),
  signal("page_limit:1", R3.id, "check", "PDF of at most 1 page"),
  signal(
    "recommendation",
    R3.id,
    "check",
    "A recommendation that matches the table",
  ),
  signal(
    "unknown:permitted",
    R4.id,
    "check",
    "Unknown prices allowed when a page can't be read",
  ),
];

let seqCounter = 0;
const rec = (
  overrides: Partial<CheckRecord> & Pick<CheckRecord, "subject">,
): CheckRecord => {
  const family = overrides.family ?? "comparison";
  return {
    requirementId: R1.id,
    family,
    goalVersion: 1,
    inputDigest: "in-1",
    outputs: [TXT],
    outputDigest: "out-1",
    verifier: VERIFIERS[family],
    result: "passed",
    evidence: [],
    feedback: "Confirmed.",
    seq: ++seqCounter,
    ...overrides,
  };
};

const work = (overrides: Partial<RunWork> = {}): RunWork => ({
  ...initialWork(),
  next: "decide",
  requirements: [R1, R2, R3, R4],
  coverage: COVERAGE,
  ...overrides,
});

/** Every check of the first-release result passing at goal version 1. */
function firstReleaseRecords(goalVersion = 1, seq = 5): CheckRecord[] {
  return [
    ...PRODUCTS.map((product) =>
      rec({
        subject: `row:${product}`,
        requirementId: R2.id,
        goalVersion,
        seq,
        result: product === "Cadence Hub" ? "exception" : "passed",
        outputs: [TXT],
        row:
          product === "Cadence Hub"
            ? undefined
            : {
                product,
                plan: "Team",
                total: 96,
                currency: "USD",
                basis: "monthly",
                url: `https://${product.toLowerCase().replace(/ /g, "")}.example.com/pricing`,
                sourceId: `cap-${product}`,
                seats: 12,
                stage: "table",
              },
      }),
    ),
    rec({
      subject: "table",
      requirementId: R1.id,
      goalVersion,
      seq,
      outputs: [TXT],
    }),
    rec({
      subject: "trial",
      requirementId: R3.id,
      goalVersion,
      seq,
      outputs: [PDF],
    }),
    rec({
      subject: "recommendation",
      requirementId: R3.id,
      goalVersion,
      seq,
      outputs: [PDF],
    }),
    rec({
      subject: "file:txt",
      family: "files",
      requirementId: R3.id,
      goalVersion,
      seq,
      outputs: [TXT],
    }),
    rec({
      subject: "file:pdf",
      family: "files",
      requirementId: R3.id,
      goalVersion,
      seq,
      outputs: [PDF],
    }),
    rec({
      subject: "pages:pdf",
      family: "files",
      requirementId: R3.id,
      goalVersion,
      seq,
      outputs: [PDF],
    }),
    rec({
      subject: "sources",
      family: "evidence",
      requirementId: R1.id,
      goalVersion,
      seq,
    }),
    ...[R1, R2, R3, R4].map((r) =>
      rec({
        subject: "review",
        family: "review",
        requirementId: r.id,
        goalVersion,
        seq: seq + 1,
      }),
    ),
  ];
}

describe("toRecords and mergeRecords", () => {
  it("stamps versions, digests, bounds and attribution", () => {
    const before = work({ checkSeq: 4 });
    const long = "x".repeat(2000);
    const batch = toRecords(
      before,
      [
        {
          subject: "row:Slotwise",
          result: "passed",
          message: long,
          evidence: Array.from({ length: 12 }, (_, i) => `c${i}`),
        },
        {
          subject: "file:pdf",
          result: "failed",
          kind: "file:missing",
          message: long,
          note: "Missing.",
        },
        {
          subject: "answer:citation",
          result: "failed",
          kind: "answer:citation",
          message: "Cite.",
        },
        { subject: "job", result: "passed", message: "Ran." },
        {
          subject: "review",
          result: "failed",
          message: "No.",
          requirementId: R4.id,
        },
      ],
      {
        family: "files",
        goalVersion: 3,
        inputs: ["b", "a", "b"],
        outputs: Array.from({ length: 10 }, (_, i) => `f${i}.txt@${i}`),
      },
    );
    expect(batch.goalVersion).toBe(3);
    expect(batch.inputSets).toEqual({
      [inputDigestOf(["a", "b"])]: ["a", "b"],
    });
    const [row, pdf, citation, job, review] = batch.records;
    expect(inputDigestOf(["b", "a"])).toBe(row!.inputDigest);
    expect(row).toMatchObject({
      requirementId: R2.id, // rows go to the requirement holding the prices wording
      family: "files",
      goalVersion: 3,
      verifier: "files-v2",
      result: "passed",
      seq: 5,
    });
    expect(row!.feedback).toHaveLength(CHECK_LIMITS.passFeedback);
    expect(row!.evidence).toHaveLength(8);
    expect(row!.outputs).toHaveLength(8);
    expect(row).not.toHaveProperty("kind");
    expect(pdf).toMatchObject({
      requirementId: R3.id,
      kind: "file:missing",
      note: "Missing.",
    });
    expect(pdf!.feedback).toHaveLength(CHECK_LIMITS.failFeedback);
    expect(citation!.requirementId).toBeNull();
    expect(job!.requirementId).toBe(R1.id); // the latest instruction's first requirement
    expect(review!.requirementId).toBe(R4.id);
    const attributed = toRecords(
      before,
      [{ subject: "job", result: "passed", message: "Ran." }],
      {
        family: "answer",
        goalVersion: 3,
        inputs: [],
        outputs: [],
        attribute: () => R2.id,
      },
    );
    expect(attributed.records[0]!.requirementId).toBe(R2.id);
    expect(attributed.inputSets).toEqual({});
  });

  it("keeps the worst result and every failure message when findings share an item", () => {
    const context = {
      family: "answer" as const,
      goalVersion: 1,
      inputs: ["c1"],
      outputs: ["answer@0"],
    };
    const mixed = toRecords(
      work({ checkSeq: 2 }),
      [
        {
          subject: "answer:citation",
          result: "failed",
          kind: "answer:citation",
          message: "Citation 1 is not a captured source.",
          evidence: ["c1"],
        },
        {
          subject: "answer:citation",
          result: "passed",
          message: "Other citations fine.",
          evidence: ["c2"],
        },
      ],
      context,
    );
    expect(mixed.records).toHaveLength(1);
    expect(mixed.records[0]).toMatchObject({
      requirementId: null,
      subject: "answer:citation",
      result: "failed",
      kind: "answer:citation",
      feedback: "Citation 1 is not a captured source.",
      evidence: ["c1", "c2"],
      seq: 3,
    });
    const twice = toRecords(
      work({ checkSeq: 2 }),
      [
        {
          subject: "answer:citation",
          result: "failed",
          kind: "answer:citation",
          message: "Citation 1 is not a captured source.",
        },
        {
          subject: "answer:citation",
          result: "unverified",
          message: "Citation 3 could not be checked.",
        },
        {
          subject: "answer:citation",
          result: "failed",
          kind: "answer:citation",
          message: "Citation 2 is not a captured source.",
          outputs: ["answer@1"],
        },
        {
          subject: "answer:citation",
          result: "failed",
          kind: "answer:citation",
          message: "Citation 1 is not a captured source.",
        },
      ],
      context,
    ).records;
    expect(twice).toHaveLength(1);
    expect(twice[0]).toMatchObject({
      result: "failed",
      kind: "answer:citation",
      feedback:
        "Citation 1 is not a captured source. Citation 2 is not a captured source. Citation 3 could not be checked.",
      outputs: ["answer@0", "answer@1"],
    });
    // The merged failure takes a strike and stays unresolved.
    const merged = mergeRecords(work({ checkSeq: 2 }), ["answer"], mixed);
    expect(unresolved(merged, 1).map((i) => i.subject)).toEqual([
      "answer:citation",
    ]);
    expect(strikeItems(merged, mixed.records).work.strikes).toEqual({
      "reply|answer:citation": {
        kind: "answer:citation",
        count: 1,
        inputDigest: inputDigestOf(["c1"]),
      },
    });
    // Passing findings of one item keep each confirmation.
    const passed = toRecords(
      work(),
      [
        { subject: "job", result: "passed", message: "Ran." },
        { subject: "job", result: "passed", message: "Saved." },
      ],
      context,
    ).records;
    expect(passed).toMatchObject([
      { result: "passed", feedback: "Ran. Saved." },
    ]);
  });

  it("replaces the families a check ran and logs why a passing record stopped counting", () => {
    const passing = rec({
      subject: "file:pdf",
      family: "files",
      outputDigest: "o1",
      inputDigest: "i1",
      seq: 1,
    });
    const evidenceOnly = rec({
      subject: "file:txt",
      family: "files",
      outputDigest: "o2",
      inputDigest: "i2",
      seq: 1,
    });
    const other = rec({ subject: "sources", family: "evidence", seq: 1 });
    const start = work({
      records: [passing, evidenceOnly, other],
      checkSeq: 1,
    });
    const next = mergeRecords(start, ["files"], {
      goalVersion: 1,
      inputSets: {},
      records: [
        { ...passing, result: "failed", outputDigest: "o9", seq: 2 },
        { ...evidenceOnly, result: "failed", inputDigest: "i9", seq: 2 },
      ],
    });
    expect(next.records!.map((r) => [r.subject, r.result])).toEqual([
      ["sources", "passed"],
      ["file:pdf", "failed"],
      ["file:txt", "failed"],
    ]);
    expect(next.checkSeq).toBe(2);
    expect(next.invalidations).toEqual([
      expect.objectContaining({
        subject: "file:pdf",
        reason: "output_changed",
        seq: 2,
        detail: "A later draft no longer passes this check.",
      }),
      expect.objectContaining({
        subject: "file:txt",
        reason: "evidence_changed",
        detail:
          "The pages or files this check read changed, and it no longer passes.",
      }),
    ]);
    // An empty result of a family that ran removes its records.
    const empty = mergeRecords(
      next,
      ["files"],
      toRecords(next, [], {
        family: "files",
        goalVersion: 1,
        inputs: [],
        outputs: [],
      }),
    );
    expect(empty.records!.map((r) => r.subject)).toEqual(["sources"]);
    expect(empty.invalidations).toHaveLength(2);
  });

  it("lets a fresh record replace one kept from an earlier goal version", () => {
    const kept = rec({ subject: "row:Slotwise", goalVersion: 1, seq: 1 });
    const keptOther = rec({ subject: "row:Bookwell", goalVersion: 1, seq: 1 });
    const fresh = { ...kept, goalVersion: 2, seq: 3 };
    const next = mergeRecords(
      work({ records: [kept, keptOther], checkSeq: 2 }),
      ["comparison"],
      [fresh],
    );
    expect(next.records!.map((r) => [r.subject, r.goalVersion])).toEqual([
      ["row:Bookwell", 1],
      ["row:Slotwise", 2],
    ]);
    expect(next.invalidations ?? []).toEqual([]);
  });

  it("logs policy changes and keeps only the newest 40 invalidations", () => {
    const review = rec({ subject: "review", family: "review", seq: 3 });
    let state = invalidateForPolicy(work({ checkSeq: 9 }), [review]);
    expect(state.invalidations).toEqual([
      {
        seq: 9,
        goalVersion: 1,
        requirementId: R1.id,
        subject: "review",
        verifier: "review-v2",
        reason: "policy_changed",
        detail: "Checks were updated after this task started.",
      },
    ]);
    for (let i = 0; i < 45; i++)
      state = invalidateForPolicy({ ...state, checkSeq: 10 + i }, [review]);
    expect(state.invalidations).toHaveLength(40);
    expect(state.invalidations![0]!.seq).toBe(15);
    expect(state.invalidations!.at(-1)!.seq).toBe(54);
  });
});

describe("requirementStates", () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const requirements: Requirement[] = ids.map((id, i) => ({
    id,
    instruction: 0,
    criterion: `Criterion ${id}.`,
    evidence: "",
    dependsOn: [],
    ...(i === 1 ? { exception: "allowed" } : {}),
  }));
  const verdict = (
    requirementId: string,
    status: Verdict["status"],
  ): Verdict => ({
    requirementId,
    goalVersion: 2,
    verifier: "files-v2+review-v2",
    candidateDigest: "cand",
    status,
    feedback: "Reviewer feedback that must stay private.",
    sourceIds: [],
  });
  const states = requirementStates(
    {
      ...initialWork(),
      requirements,
      candidate: { text: "Answer", files: [], goalVersion: 2 },
      reviewedDigest: "cand",
      checks: [
        verdict("a", "passed"),
        verdict("b", "exception"),
        verdict("c", "failed"),
      ],
      coverage: [
        signal(
          "sources",
          "c",
          "check",
          "Facts from public pages the task reads",
        ),
        signal("recipient:ana", "c", "review", "Addressed to Ana"),
        signal("format:pdf", "f", "check", "1 PDF"),
      ],
      records: [
        rec({
          subject: "sources",
          family: "evidence",
          requirementId: "c",
          goalVersion: 2,
        }),
        rec({
          subject: "file:txt",
          family: "files",
          requirementId: "d",
          goalVersion: 2,
          result: "failed",
          note: "The TXT is missing.",
        }),
        rec({
          subject: "found:Slotwise",
          family: "evidence",
          requirementId: "h",
          goalVersion: 2,
          result: "failed",
        }),
        rec({
          subject: "quotation",
          family: "answer",
          requirementId: "h",
          goalVersion: 2,
          result: "failed",
        }),
        rec({ subject: "row:Slotwise", requirementId: "g", goalVersion: 1 }),
        rec({
          subject: "file:pdf",
          family: "files",
          requirementId: "f",
          goalVersion: 2,
          verifier: "files-v1",
        }),
      ],
      blockers: [
        {
          requirementId: "e",
          subject: "file:pdf",
          goalVersion: 2,
          seq: 3,
          kind: "file_unproduced",
          ...blockerText("file_unproduced", { format: "pdf" }),
        },
        {
          requirementId: "f",
          subject: "row:X",
          goalVersion: 1,
          seq: 1,
          kind: "generic",
          reason: "old",
          unblock: "old",
        },
      ],
    },
    2,
  );

  it("gives each requirement one of the seven states in precedence order", () => {
    expect(states.map((s) => [s.id, s.state, s.checked])).toEqual([
      ["a", "checked", true],
      ["b", "exception", true],
      ["c", "provisional", false], // a failed verdict is not current progress; the check signal holds
      ["d", "failed", false],
      ["e", "blocked", false],
      ["f", "pending", false], // a stale verifier and an older goal's blocker never count
      ["g", "kept", false],
      ["h", "failed", false], // found: rows never fail a requirement; other checks do
    ]);
    expect(states[2]!.interpretation).toEqual([
      "Facts from public pages the task reads",
      "Addressed to Ana",
    ]);
    expect(states[3]!.note).toBe("The TXT is missing.");
    expect(states[7]!.note).toBe("This part didn't pass its check yet.");
    expect(states[4]).toMatchObject({
      note: "The requested PDF didn't pass its checks after three tries.",
      unblock: "To finish, ask for a shorter or simpler PDF.",
    });
    expect(JSON.stringify(states)).not.toContain("Reviewer feedback");
  });

  it("puts price progress on the requirement holding billing", () => {
    const view = requirementStates(
      work({
        records: firstReleaseRecords(1).filter(
          (r) => r.subject !== "row:Bookwell",
        ),
      }),
      1,
    );
    expect(view.find((r) => r.id === R2.id)!.progress).toEqual({
      done: 6,
      total: 8,
      unit: "verified",
    });
    expect(view.filter((r) => r.progress)).toHaveLength(1);
    const found = requirementStates(
      work({
        records: [
          rec({ subject: "found:Slotwise", family: "evidence" }),
          rec({
            subject: "found:Bookwell",
            family: "evidence",
            result: "unverified",
          }),
        ],
      }),
      1,
    );
    expect(found.find((r) => r.id === R2.id)!.progress).toEqual({
      done: 1,
      total: 8,
      unit: "found",
    });
    expect(
      requirementStates(work(), 1).every(
        (r) => !r.progress && r.state === "pending",
      ),
    ).toBe(true);
  });
});

describe("satisfied and coverageSatisfied", () => {
  const rows = (result: CheckRecord["result"] = "passed") => [
    rec({ subject: "table" }),
    rec({ subject: "row:A" }),
    rec({ subject: "row:B", result }),
  ];
  const cases: [string, CheckRecord[], boolean][] = [
    ["products:2", [rec({ subject: "table" })], true],
    ["count:2", [rec({ subject: "table", result: "failed" })], false],
    ["seats:12", rows(), true],
    ["billing:monthly", rows("exception"), true],
    ["unknown:permitted", rows("failed"), false],
    ["seats:12", [rec({ subject: "row:A" })], false], // no complete table
    ["trial", [rec({ subject: "trial" })], true],
    [
      "recommendation",
      [rec({ subject: "recommendation", result: "exception" })],
      false,
    ],
    ["format:pdf", [rec({ subject: "file:pdf", family: "files" })], true],
    ["format:pdf", [rec({ subject: "file:txt", family: "files" })], false],
    ["exclusion:pdf", [rec({ subject: "exclude:pdf", family: "files" })], true],
    ["page_limit:1", [rec({ subject: "pages:pdf", family: "files" })], true],
    ["page_limit:1", [], false],
    ["sources", [rec({ subject: "sources", family: "evidence" })], true],
    [
      "documents",
      [
        rec({ subject: "document:1", family: "evidence" }),
        rec({ subject: "document:2", family: "evidence" }),
      ],
      true,
    ],
    [
      "documents",
      [
        rec({ subject: "document:1", family: "evidence" }),
        rec({ subject: "document:2", family: "evidence", result: "failed" }),
      ],
      false,
    ],
    ["quotation", [rec({ subject: "quotation", family: "answer" })], true],
    ["draft_only", [rec({ subject: "action", family: "answer" })], true],
    ["action", [rec({ subject: "action", family: "answer" })], true],
  ];
  it.each(cases)("%s", (key, records, expected) => {
    expect(satisfied(signal(key, "r"), records, 0)).toBe(expected);
  });

  it("counts only records written after the given sequence, from current verifiers, for check signals", () => {
    const table = rec({ subject: "table", seq: 4 });
    expect(satisfied(signal("products:2", "r"), [table], 3)).toBe(true);
    // verifiedSeq is checkSeq when the verification began: seq 4 came before it.
    expect(satisfied(signal("products:2", "r"), [table], 4)).toBe(false);
    expect(
      satisfied(
        signal("products:2", "r"),
        [{ ...table, verifier: "comparison-v1" }],
        0,
      ),
    ).toBe(false);
    expect(satisfied(signal("products:2", "r", "review"), [table], 0)).toBe(
      false,
    );
    expect(satisfied(signal("local_only", "r", "menu"), [table], 0)).toBe(
      false,
    );
  });

  it("requires every check signal satisfied by the latest verification or put to the reviewer", () => {
    const coverage = [
      signal("format:pdf", "r1"),
      signal("trial", "r1"),
      signal("recipient:ana", "r2", "review"),
      signal("local_only", "r2", "menu"),
    ];
    const base: RunWork = {
      ...initialWork(),
      candidate: { text: "a", files: [], goalVersion: 2 },
      coverage,
      verifiedSeq: 4, // checkSeq when the verification began; it wrote seq 5
      records: [
        rec({ subject: "file:pdf", family: "files", goalVersion: 2, seq: 5 }),
        rec({ subject: "trial", goalVersion: 2, seq: 4 }), // before this verification
      ],
      reviewPoints: ["recipient:ana"],
    };
    expect(coverageSatisfied(base)).toBe(false);
    expect(
      coverageSatisfied({ ...base, reviewPoints: ["recipient:ana", "trial"] }),
    ).toBe(true);
    expect(coverageSatisfied({ ...base, reviewPoints: ["trial"] })).toBe(false);
    expect(
      coverageSatisfied(
        { ...base, reviewPoints: ["recipient:ana", "trial"] },
        3,
      ),
    ).toBe(false);
    expect(coverageSatisfied({ ...base, coverage: undefined })).toBe(false);
    expect(coverageSatisfied({ ...base, coverage: [] })).toBe(true);
    expect(
      coverageSatisfied({ ...base, candidate: undefined, coverage: [] }),
    ).toBe(false);
    const { verifiedSeq: _seq, ...unverified } = base;
    expect(
      coverageSatisfied({ ...unverified, reviewPoints: ["recipient:ana"] }),
    ).toBe(false);
  });

  it("counts none of the records written before a verification stamped verifiedSeq", () => {
    // An inline check wrote the trial record at seq 3; the verification begins at
    // checkSeq 3, stamps verifiedSeq = 3, and re-runs only the files family.
    const before: RunWork = {
      ...initialWork(),
      candidate: { text: "a", files: [], goalVersion: 2 },
      coverage: [signal("format:pdf", "r1"), signal("trial", "r1")],
      records: [rec({ subject: "trial", goalVersion: 2, seq: 3 })],
      checkSeq: 3,
    };
    const verifying: RunWork = { ...before, verifiedSeq: before.checkSeq };
    const batch = toRecords(
      verifying,
      [{ subject: "file:pdf", result: "passed", message: "PDF ok." }],
      { family: "files", goalVersion: 2, inputs: [], outputs: [PDF] },
    );
    expect(batch.records[0]!.seq).toBe(4);
    const after = mergeRecords(verifying, ["files"], batch);
    expect(coverageSatisfied(after)).toBe(false);
    expect(coverageSatisfied({ ...after, reviewPoints: ["trial"] })).toBe(true);
    expect(
      satisfied(signal("trial", "r1"), after.records!, after.verifiedSeq),
    ).toBe(false);
    expect(satisfied(signal("trial", "r1"), after.records!, 0)).toBe(true);
  });

  it("digests coverage independently of signal order and lists each requirement's checks", () => {
    expect(coverageDigest(COVERAGE)).toBe(
      coverageDigest([...COVERAGE].reverse()),
    );
    expect(coverageDigest(COVERAGE)).not.toBe(
      coverageDigest(
        COVERAGE.map((s) =>
          s.kind === "seats" ? { ...s, key: "seats:13" } : s,
        ),
      ),
    );
    expect(interpretation(COVERAGE, R3.id)).toEqual([
      "1 TXT file",
      "1 PDF",
      "PDF of at most 1 page",
      "A recommendation that matches the table",
    ]);
    expect(interpretation(COVERAGE, R1.id)[0]).toMatch(
      /^8 products: Slotwise, Cadence Hub/,
    );
    expect(interpretation(undefined, R1.id)).toEqual([]);
  });

  it("names the requirements only the reviewer judged", () => {
    const records = firstReleaseRecords(1, 5);
    expect(reviewerOnly(work({ records, verifiedSeq: 4 }), 1)).toEqual([]);
    // A verification that began at checkSeq 5 wrote none of the seq-5 records.
    expect(
      reviewerOnly(work({ records, verifiedSeq: 5 }), 1).map((r) => r.id),
    ).toEqual([R1.id, R2.id, R3.id, R4.id]);
    const poem = compileGoal(["Write a two-line poem. Mention a river."]);
    expect(reviewerOnly({ ...initialWork(), requirements: poem }, 1)).toEqual(
      poem,
    );
  });
});

describe("strikes, blockers and focus", () => {
  const failure = (overrides: Partial<CheckRecord> = {}) =>
    rec({
      subject: "row:Cadence Hub",
      requirementId: R2.id,
      result: "failed",
      kind: "row:basis",
      inputDigest: "pages-1",
      feedback: "Cadence Hub's price does not match its page.",
      ...overrides,
    });

  it("blocks an item on its third equivalent failure and continues with the rest", () => {
    let state = work({ checkSeq: 7 });
    const other = failure({
      subject: "file:pdf",
      requirementId: R3.id,
      kind: "file:missing",
      feedback: "Create the PDF.",
    });
    const counts: number[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const records = [failure({ outputDigest: `draft-${attempt}` }), other];
      state = mergeRecords(state, ["comparison"], [records[0]!]);
      state = mergeRecords(state, ["files"], [records[1]!]);
      const struck = strikeItems(state, records);
      state = struck.work;
      counts.push(state.strikes!["" + R2.id + "|row:Cadence Hub"]!.count);
      if (attempt === 2) {
        expect(focusedFeedback(state, 1)).toBe(
          [
            "Fix this first: Cadence Hub's price does not match its page.",
            STALLED_FEEDBACK,
            "Also unresolved:",
            "- Create the PDF.",
          ].join("\n"),
        );
      }
      if (attempt < 3) expect(struck.reached).toEqual([]);
      else {
        expect(struck.reached.map((r) => r.subject)).toEqual([
          "row:Cadence Hub",
          "file:pdf",
        ]);
        const blocked = blockItems(
          state,
          [
            {
              ...struck.reached[0]!,
              detail: {
                host: "cadencehub.example.net",
                status: 403,
                unknownAllowed: false,
              },
            },
          ],
          1,
        );
        expect(blocked.blocked).toEqual([
          {
            requirementId: R2.id,
            subject: "row:Cadence Hub",
            goalVersion: 1,
            seq: state.checkSeq,
            kind: "price_unsupported",
            reason:
              "Cadence Hub: the draft price still didn't match its page after three tries.",
            unblock:
              "To finish, share the page with Cadence Hub's monthly price, or ask again for Cadence Hub alone.",
          },
        ]);
        expect(blocked.message).toBe(
          "Blocked: Cadence Hub price. Continuing with the rest.",
        );
        expect(blocked.work.strikes).not.toHaveProperty(
          `${R2.id}|row:Cadence Hub`,
        );
        expect(blocked.work.progress.at(-1)).toEqual({
          fingerprint: `blocked:${R2.id}|row:Cadence Hub`,
          goalVersion: 1,
          progress: true,
        });
        expect(unresolved(blocked.work, 1).map((i) => i.subject)).toEqual([
          "file:pdf",
        ]);
        expect(focusedFeedback(blocked.work, 1)).toBe(
          [
            "Fix this first: Create the PDF.",
            "Blocked, do not retry: Cadence Hub price: Cadence Hub: the draft price still didn't match its page after three tries.",
          ].join("\n"),
        );
        // Blocked items take no more strikes, and are blocked once per goal version.
        expect(
          strikeItems(blocked.work, [failure()]).work.strikes,
        ).not.toHaveProperty(`${R2.id}|row:Cadence Hub`);
        expect(
          blockItems(blocked.work, [struck.reached[0]!], 1).blocked,
        ).toEqual([]);
        const last = blockItems(blocked.work, [{ ...struck.reached[1]! }], 1);
        expect(last.message).toBe("Blocked: the PDF.");
        expect(last.work.blockers).toHaveLength(2);
      }
    }
    expect(counts).toEqual([1, 2, 3]);
  });

  it("restarts on new evidence or another kind, not on a changed draft, and drops passing items", () => {
    const key = `${R2.id}|row:Cadence Hub`;
    let state = strikeItems(work(), [failure()]).work;
    state = strikeItems(state, [
      failure({ outputDigest: "another-draft" }),
    ]).work;
    expect(state.strikes![key]!.count).toBe(2);
    expect(
      strikeItems(state, [failure({ inputDigest: "pages-2" })]).work.strikes![
        key
      ],
    ).toEqual({
      kind: "row:basis",
      count: 1,
      inputDigest: "pages-2",
    });
    expect(
      strikeItems(state, [failure({ kind: "row:currency" })]).work.strikes![
        key
      ]!.count,
    ).toBe(1);
    expect(
      strikeItems(state, [failure({ result: "passed" })]).work.strikes,
    ).toEqual({});
    expect(
      strikeItems(state, [failure({ family: "evidence" })]).work.strikes![key]!
        .count,
    ).toBe(2);
    expect(
      strikeItems(state, [failure(), failure()]).work.strikes![key]!.count,
    ).toBe(3);
  });

  it("never blocks an item without a requirement", () => {
    const citation = rec({
      subject: "answer:citation",
      family: "answer",
      requirementId: null,
      result: "failed",
      kind: "answer:citation",
      feedback: "Cite a captured source.",
    });
    let state = work({ records: [citation] });
    for (let i = 0; i < 3; i++) state = strikeItems(state, [citation]).work;
    expect(state.strikes!["reply|answer:citation"]!.count).toBe(3);
    const reached = strikeItems(work({ strikes: state.strikes }), [
      citation,
    ]).reached;
    const blocked = blockItems(
      state,
      reached.length
        ? reached
        : [
            {
              requirementId: null,
              subject: "answer:citation",
              record: citation,
            },
          ],
      1,
    );
    expect(blocked.blocked).toEqual([]);
    expect(blocked.work).toBe(state);
    expect(unresolved(state, 1).map((i) => i.key)).toEqual([
      "reply|answer:citation",
    ]);
    expect(itemLabel(state, null, "answer:citation")).toBe("The reply");
  });

  it("orders unresolved items smallest first", () => {
    const failing = (
      subject: string,
      requirementId: string | null,
      family: CheckRecord["family"] = "comparison",
    ) =>
      rec({
        subject,
        requirementId,
        family,
        result: "failed",
        feedback: subject,
      });
    const state = work({
      records: [
        failing("answer:citation", null, "answer"),
        failing("quotation", R4.id, "answer"),
        failing("review", R1.id, "review"),
        failing("table", R1.id),
        failing("sources", R2.id, "evidence"), // evidence never counts as unresolved
        failing("document:9", R2.id, "answer"),
        failing("file:txt", R3.id, "files"),
        failing("pages:pdf", R3.id, "files"),
        failing("trial", R3.id),
        failing("row:Slotwise", R2.id),
        failing("row:Bookwell", R2.id),
        rec({
          subject: "row:Meetfold",
          requirementId: R2.id,
          result: "unverified",
        }),
      ],
    });
    expect(unresolved(state, 1).map((i) => i.subject)).toEqual([
      "row:Bookwell",
      "row:Slotwise",
      "trial",
      "pages:pdf",
      "file:txt",
      "document:9",
      "table",
      "review",
      "quotation",
      "answer:citation",
    ]);
    expect(unresolved(state, 2)).toEqual([]);
  });

  it("writes the block messages and catalogue text of every blocker kind", () => {
    const base = work({ coverage: COVERAGE });
    const block = (subject: string, detail = {}, kind?: string) =>
      blockItems(
        base,
        [
          {
            requirementId: R3.id,
            subject,
            record: rec({ subject, result: "failed", kind }),
            detail,
          },
        ],
        1,
      );
    expect(block("pages:pdf").blocked[0]).toMatchObject({
      kind: "page_limit",
      reason: "The PDF stayed longer than 1 page.",
      unblock: "To finish, allow a longer PDF or ask for less content.",
    });
    expect(block("pages:pdf").message).toBe("Blocked: the PDF.");
    expect(block("action").blocked[0]!.kind).toBe("unsupported_action");
    expect(block("action").message).toBe("Blocked: one requirement.");
    expect(block("review").blocked[0]!.kind).toBe("review_failed");
    expect(block("document:1").blocked[0]!.kind).toBe("document_unread");
    expect(block("edit").blocked[0]!.kind).toBe("generic");
    expect(block("edit", { kind: "stalled" }).blocked[0]).toMatchObject({
      kind: "stalled",
      reason: "Repeated attempts on this part made no progress.",
    });
    expect(
      block(
        "row:Cadence Hub",
        { host: "cadencehub.example.net", status: 404 },
        "row:unknown_not_permitted",
      ).blocked[0],
    ).toMatchObject({
      kind: "source_unreadable",
      reason:
        "Cadence Hub's page (cadencehub.example.net) could not be read (HTTP 404), and your request needs every price confirmed.",
      unblock:
        "To finish, allow an unknown price for Cadence Hub, or share another page that states it, and ask again.",
    });
    expect(
      block("sources", { host: "a.example.org", status: 500 }).blocked[0],
    ).toMatchObject({
      reason: "a.example.org could not be read (HTTP 500).",
      unblock: "To finish, share another public page with this information.",
    });
    expect(
      blockItems(
        base,
        ["file:txt", "file:pdf"].map((subject) => ({
          requirementId: R3.id,
          subject,
          record: rec({ subject }),
        })),
        1,
      ).message,
    ).toBe("Blocked: 2 items.");
    for (const kind of [
      "file_unproduced",
      "review_failed",
      "document_unread",
      "generic",
      "unsupported_action",
    ] as const)
      expect(blockerText(kind).unblock).toMatch(/^To finish, /);
  });

  it("summarizes checks for the decision prompt", () => {
    const records = [
      ...firstReleaseRecords(1).filter((r) => r.family !== "review"),
      rec({ subject: "row:Old", goalVersion: 0, evidence: ["cap-1"] }),
    ];
    expect(checkSummary(work({ records }), 1)).toEqual({
      status: ALL_PASS_STATUS,
      verified: expect.arrayContaining([
        "Slotwise price",
        "The PDF",
        "`" + R1.criterion.slice(0, 60).trim() + "`",
      ]),
      stillValid: ["Old price (sources: cap-1)"],
    });
    const failing = records.map((r) =>
      r.subject === "file:pdf" ? { ...r, result: "failed" as const } : r,
    );
    const blocker: Blocker = {
      requirementId: R2.id,
      subject: "row:Cadence Hub",
      goalVersion: 1,
      seq: 1,
      kind: "price_unsupported",
      ...blockerText("price_unsupported", { product: "Cadence Hub" }),
    };
    const summary = checkSummary(
      work({ records: failing, blockers: [blocker] }),
      1,
    )!;
    expect(summary.status).toBeUndefined();
    expect(summary.unresolved).toEqual(["The PDF"]);
    expect(summary.blocked).toEqual([
      "Cadence Hub price: Cadence Hub: the draft price still didn't match its page after three tries.",
    ]);
    expect(checkSummary(work(), 1)).toBeUndefined();
  });
});

describe("carryForUpdate", () => {
  it("keeps the rows on the trial steer and invalidates trial, recommendation, brief and review", () => {
    const records = firstReleaseRecords(1, 5);
    const blocker: Blocker = {
      requirementId: R4.id,
      subject: "row:Cadence Hub",
      goalVersion: 1,
      seq: 5,
      kind: "generic",
      ...blockerText("generic"),
    };
    const before = work({
      records,
      checkSeq: 6,
      inputSets: { "in-1": ["cap-1"], unused: ["cap-2"] },
      assumptions: ["No team size was given.", "Dates use ISO format."],
      improvements: ["Add a yearly column."],
      summary: {
        earlier: ["read_url slotwise.example.com/pricing → succeeded"],
        status: "Verified 7 of 8 prices.",
      },
      blockers: [blocker],
      strikes: { x: { kind: "k", count: 2, inputDigest: "d" } },
      invalidations: [],
    });
    expect(topicsOf(TRIAL_STEER)).toEqual(["trial", "recommendation"]);
    const carried = carryForUpdate(before, TRIAL_STEER, 2);
    const keptSubjects = carried.records!.map((r) => r.subject);
    expect(keptSubjects).toEqual([
      ...PRODUCTS.map((p) => `row:${p}`),
      "table",
      "file:txt",
      "sources",
    ]);
    expect(carried.records!.every((r) => r.goalVersion === 1)).toBe(true);
    expect(carried.checkSeq).toBe(7);
    expect(carried.inputSets).toEqual({ "in-1": ["cap-1"] });
    expect(carried.improvements).toEqual(["Add a yearly column."]);
    expect(carried.summary).toEqual(before.summary);
    expect(carried).not.toHaveProperty("blockers");
    expect(carried).not.toHaveProperty("strikes");
    const reasons = carried.invalidations!.map((i) => [
      i.subject,
      i.reason,
      i.detail,
    ]);
    expect(reasons).toEqual([
      ["trial", "affected_by_update", "Your update affects this check."],
      [
        "recommendation",
        "affected_by_update",
        "Your update affects this check.",
      ],
      ["file:pdf", "affected_by_update", "Your update affects this check."],
      ["pages:pdf", "affected_by_update", "Your update affects this check."],
      ...[R1, R2, R3, R4].map(() => [
        "review",
        "goal_changed",
        "Your update needs a fresh review of every requirement.",
      ]),
      ["row:Cadence Hub", "goal_changed", "Set aside by your update"],
      ["assumption", "goal_changed", "Assumption set aside by your update"],
      ["assumption", "goal_changed", "Assumption set aside by your update"],
    ]);
    expect(carried.invalidations!.every((i) => i.seq === 7)).toBe(true);
    // The steer's new goal sees the kept records as kept, never as checked.
    const R5 = compileGoal([REQUEST, TRIAL_STEER])[4]!;
    const next: RunWork = {
      ...initialWork(),
      ...carried,
      requirements: [R1, R2, R3, R4, R5],
    };
    // R4's unknown row is attributed to R2 here, so R4 kept nothing of its own.
    expect(requirementStates(next, 2).map((r) => r.state)).toEqual([
      "kept",
      "kept",
      "kept",
      "pending",
      "pending",
    ]);
    expect(checkSummary(next, 2)?.stillValid).toContain("Slotwise price");
  });

  it("logs earlier checks that had not passed instead of dropping them", () => {
    const unread = rec({
      subject: "found:Cadence Hub",
      requirementId: R2.id,
      family: "evidence",
      goalVersion: 1,
      seq: 5,
      result: "unverified",
    });
    const failed = rec({
      subject: "file:txt",
      requirementId: R3.id,
      goalVersion: 1,
      seq: 5,
      result: "failed",
    });
    const records = [...firstReleaseRecords(1, 5), unread, failed];
    const carried = carryForUpdate(
      work({ records, checkSeq: 6 }),
      TRIAL_STEER,
      2,
    );
    expect(carried.records).not.toContainEqual(unread);
    expect(carried.records).not.toContainEqual(failed);
    for (const r of [unread, failed])
      expect(carried.invalidations).toContainEqual(
        expect.objectContaining({
          seq: 7,
          goalVersion: 1,
          requirementId: r.requirementId,
          subject: r.subject,
          verifier: r.verifier,
          reason: "goal_changed",
          detail: "This check hadn't passed yet. Set aside by your update",
        }),
      );
    // Every earlier record is either kept or named by an invalidation.
    for (const r of records)
      expect(
        carried.records!.includes(r) ||
          carried.invalidations!.some(
            (i) =>
              i.subject === r.subject &&
              i.requirementId === r.requirementId &&
              i.goalVersion === r.goalVersion,
          ),
      ).toBe(true);
  });

  it("invalidates dependents and everything mechanical when no topic is recognized", () => {
    const records = firstReleaseRecords(1, 5);
    const billing = carryForUpdate(work({ records }), "Use annual prices.", 2);
    expect(billing.records!.map((r) => r.subject)).toEqual([
      "table",
      "sources",
    ]);
    const vague = carryForUpdate(work({ records }), "Make it better.", 2);
    expect(vague.records).toEqual([]);
    const named = carryForUpdate(work({ records }), "Drop Bookwell.", 2);
    expect(named.records!.map((r) => r.subject)).toEqual(["sources"]);
    // A negation that names nothing recognized has an unknown reach.
    for (const steer of [
      "Not those vendors, compare different ones.",
      "No, that's not what I asked. Compare prices for teams.",
    ]) {
      expect(topicsOf(steer)).toEqual(["exclusion"]);
      const rejected = carryForUpdate(work({ records }), steer, 2);
      expect(rejected.records).toEqual([]);
      expect(
        rejected.invalidations!.filter(
          (i) => i.reason === "affected_by_update",
        ),
      ).toHaveLength(records.filter((r) => r.family !== "review").length);
    }
    // A negation of a named format, product or other topic stays classified.
    expect(
      carryForUpdate(work({ records }), "No PDF, please.", 2).records!.map(
        (r) => r.subject,
      ),
    ).toEqual([
      ...PRODUCTS.map((p) => `row:${p}`),
      "table",
      "trial",
      "recommendation",
      "file:txt",
      "sources",
    ]);
    expect(
      carryForUpdate(work({ records }), "Not Bookwell.", 2).records!.map(
        (r) => r.subject,
      ),
    ).toEqual(["sources"]);
    expect(
      carryForUpdate(
        work({ records }),
        "Not yearly. Use annual prices.",
        2,
      ).records!.map((r) => r.subject),
    ).toEqual(billing.records!.map((r) => r.subject));
    const format = carryForUpdate(
      work({ records }),
      "Make the PDF two pages long.",
      2,
    );
    expect(format.records!.map((r) => r.subject)).toEqual([
      ...PRODUCTS.map((p) => `row:${p}`),
      "table",
      "trial",
      "recommendation",
      "file:txt",
      "sources",
    ]);
  });

  it("classifies amendment topics", () => {
    expect(
      topicsOf("Also compare https://zoomly.example.com/pricing."),
    ).toContain("products");
    expect(topicsOf("Compare ten vendors instead.")).toContain("count");
    expect(topicsOf("Price it for 20 users.")).toEqual(["seats"]);
    expect(topicsOf("Use yearly billing.")).toEqual(["billing"]);
    expect(topicsOf("Every price must be confirmed.")).toEqual(["unknown"]);
    expect(topicsOf("Leave unknown prices blank.")).toEqual(["unknown"]);
    expect(topicsOf("Send it as a DOCX file.")).toEqual(["format"]);
    expect(topicsOf("Keep it to a 2-page summary.")).toEqual(["page_limit"]);
    expect(topicsOf("Nothing except the table.")).toEqual(["exclusion"]);
    expect(topicsOf("Make it better.")).toEqual([]);
  });
});

describe("boundCheckState", () => {
  const big = (n: number, ch: string) => ch.repeat(n);
  function worstCase(): RunWork {
    const records: CheckRecord[] = Array.from({ length: 80 }, (_, i) =>
      rec({
        subject:
          i < 20 ? `found:${big(150, "p")}${i}` : `row:${big(150, "q")}${i}`,
        goalVersion: i < 10 ? 1 : 2,
        requirementId: big(16, "r"),
        inputDigest: `d${i % 12}`,
        outputs: Array.from(
          { length: 8 },
          (_, j) => `${big(60, "f")}${j}.txt@${big(16, "0")}`,
        ),
        outputDigest: big(32, "o"),
        result: i % 2 ? "passed" : "failed",
        evidence: Array.from({ length: 8 }, () => crypto.randomUUID()),
        feedback: big(i % 2 ? 160 : 640, "x"),
        kind: big(80, "k"),
        note: big(200, "n"),
        row: {
          product: big(80, "p"),
          plan: big(40, "l"),
          total: 1,
          currency: "USD",
          basis: big(80, "b"),
          url: "https://e.example.com/" + big(298, "u"),
          sourceId: crypto.randomUUID(),
          seats: 1,
          stage: "table",
        },
      }),
    );
    const blocker = (i: number): Blocker => ({
      requirementId: big(16, "r"),
      subject: `row:${big(150, "q")}${i}`,
      goalVersion: 2,
      seq: i,
      kind: "generic",
      reason: big(300, "y"),
      unblock: big(300, "z"),
    });
    return {
      ...work(),
      records,
      inputSets: Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [
          `d${i}`,
          Array.from({ length: 70 }, () => crypto.randomUUID()),
        ]),
      ),
      invalidations: Array.from({ length: 60 }, (_, i) => ({
        seq: i,
        goalVersion: 1,
        requirementId: big(16, "r"),
        subject: big(150, "s"),
        verifier: "files-v2",
        reason: "affected_by_update" as const,
        detail: big(200, "d"),
      })),
      blockers: Array.from({ length: 30 }, (_, i) => blocker(i)),
      gaps: Array.from({ length: 30 }, (_, i) => blocker(i)),
      coverage: Array.from({ length: 60 }, (_, i) => ({
        ...signal(`format:${i}`, big(16, "r")),
        words: big(80, "w"),
        check: big(120, "c"),
      })),
      reviewPoints: Array.from({ length: 60 }, (_, i) => `${big(60, "k")}${i}`),
      improvements: Array.from({ length: 8 }, () => big(240, "i")),
      summary: {
        earlier: Array.from({ length: 40 }, () => big(300, "e")),
        status: big(900, "s"),
      },
      strikes: Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `${big(16, "r")}|${big(150, "q")}${i}`,
          { kind: big(80, "k"), count: 2, inputDigest: big(32, "d") },
        ]),
      ),
      focus: { requirementId: big(16, "r"), subject: big(150, "q") },
    };
  }

  it("keeps the check state at or under 128 KiB and every list at its cap", () => {
    const state = worstCase();
    expect(checkStateBytes(state)).toBeGreaterThan(CHECK_LIMITS.stateBytes);
    const bounded = boundCheckState(state);
    expect(checkStateBytes(bounded)).toBeLessThanOrEqual(
      CHECK_LIMITS.stateBytes,
    );
    expect(bounded.records!.length).toBeLessThanOrEqual(64);
    expect(bounded.records!.every((r) => r.goalVersion === 2)).toBe(true);
    expect(bounded.invalidations!.length).toBeLessThanOrEqual(40);
    expect(bounded.blockers).toHaveLength(24);
    expect(bounded.gaps).toHaveLength(24);
    expect(bounded.coverage).toHaveLength(48);
    expect(bounded.reviewPoints).toHaveLength(48);
    expect(bounded.improvements).toHaveLength(5);
    expect(bounded.summary!.earlier).toHaveLength(24);
    expect(bounded.summary!.earlier.every((l) => l.length <= 160)).toBe(true);
    expect(bounded.summary!.status).toHaveLength(600);
    expect(Object.keys(bounded.strikes!)).toHaveLength(48);
    expect(Object.keys(bounded.inputSets!).length).toBeLessThanOrEqual(8);
    expect(
      Object.values(bounded.inputSets!).every((ids) => ids.length <= 64),
    ).toBe(true);
    const referenced = new Set(bounded.records!.map((r) => r.inputDigest));
    expect(
      Object.keys(bounded.inputSets!).every((d) => referenced.has(d)),
    ).toBe(true);
    // Small states are untouched apart from their caps.
    const small = work({ records: firstReleaseRecords() });
    expect(boundCheckState(small).records).toEqual(small.records);
  });

  it("keeps a worst-case checkpoint under the 1 MiB work_json check", () => {
    const state = boundCheckState(worstCase());
    const verdicts: Verdict[] = Array.from({ length: 36 }, (_, i) => ({
      requirementId: big(16, String(i % 10)),
      goalVersion: 2,
      verifier: "files-v2+review-v2",
      candidateDigest: big(64, "c"),
      status: "passed",
      feedback: big(640, "v"),
      sourceIds: Array.from({ length: 48 }, () => crypto.randomUUID()),
    }));
    const checkpoint: RunWork = {
      ...state,
      amendments: Array.from({ length: 12 }, () => big(2000, "a")),
      requirements: Array.from({ length: 36 }, (_, i) => ({
        id: big(16, String(i % 10)),
        instruction: 0,
        criterion: big(400, "c"),
        evidence: "Independent review of the result",
        dependsOn: Array.from({ length: 8 }, () => big(16, "d")),
      })),
      checks: verdicts,
      assumptions: Array.from({ length: 8 }, () => big(240, "a")),
      // The pending exchange at its 480,000-byte limit and the 20,000-character replay.
      pending: [{ role: "assistant", content: big(480_000 - 40, "p") }],
      history: [{ role: "assistant", content: big(20_000, "h") }],
      candidate: { text: big(64_000, "t"), files: [], goalVersion: 2 },
      plan: Array.from({ length: 12 }, () => ({
        text: big(200, "l"),
        status: "pending" as const,
      })),
      progress: Array.from({ length: 16 }, () => ({
        goalVersion: 2,
        fingerprint: big(64, "f"),
        progress: false,
      })),
      feedback: big(2600, "f"),
    };
    expect(Buffer.byteLength(JSON.stringify(checkpoint))).toBeLessThan(
      1024 * 1024,
    );
  });
});
