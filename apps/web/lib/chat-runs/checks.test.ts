import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateChatFile } from "@/lib/chat-file-generation";

const artifacts = vi.hoisted(() => ({
  open: vi.fn<(run: unknown, id: string) => Promise<unknown>>(),
}));
vi.mock("./artifacts", () => ({ openDraft: artifacts.open }));

import {
  checkAfterBatch,
  checkMessage,
  checkTriggers,
  evidenceFindings,
  INLINE_MARGIN_MS,
  inlineAllowed,
  priceEvidence,
} from "./checks";
import type { NewDraft } from "./artifacts";
import { RUNTIME_IMAGE } from "./compute/sandbox";
import { compileGoal } from "./goal";
import { withCoverage } from "./coverage";
import { parseComparisonRequest } from "./pricing-checks";
import { applyStall, repair } from "./progress";
import { toRecords, STALLED_FEEDBACK } from "./records";
import { recheckCandidate, verifyCandidate } from "./verify";
import { RunError } from "./store";
import {
  initialWork,
  type FileRef,
  type RunAction,
  type RunRow,
  type RunWork,
  type SourceCapture,
} from "./types";

type FrozenPage = {
  id: string;
  url: string;
  title: string;
  content?: string;
  access?: { status: number };
};
const frozen = JSON.parse(
  readFileSync(
    path.join(process.cwd(), "evals/agent/sources/scheduling-vendors.json"),
    "utf8",
  ),
) as { pages: FrozenPage[] };
const captures = (): SourceCapture[] =>
  frozen.pages.map((page, index) => ({
    id: `source-${index}`,
    actionId: `action-${index}`,
    url: page.url,
    title: page.title,
    status: page.access?.status ?? 200,
    passage: page.content ?? "",
    digest: "d",
  }));

const PRODUCTS =
  "Slotwise (https://slotwise.example.com/pricing), Cadence Hub (https://cadencehub.example.net/pricing), Bookwell (https://bookwell.example.org/plans), Meetfold (https://meetfold.example.com/pricing), Tandem Slots (https://tandemslots.example.net/pricing), Calendrome (https://calendrome.example.org/pricing), Quorum Book (https://quorumbook.example.com/pricing), Pinpoint Rooms (https://pinpointrooms.example.net/pricing)";
const REQUEST = `Compare these eight scheduling products for 12 people: ${PRODUCTS}. Check the monthly prices against the vendors' websites. Give me a comparison table as a TXT file and a one-page PDF with your recommendation. Mark unavailable prices as unknown.`;

let ordinal = 0;
function action(
  tool: string,
  state: RunAction["state"] = "succeeded",
  extra: Partial<RunAction> = {},
): RunAction {
  ordinal += 1;
  return {
    id: randomUUID(),
    callId: `call-${ordinal}`,
    tool,
    input: {},
    effect: "draft",
    batch: 1,
    ordinal,
    goalVersion: 1,
    state,
    result: null,
    receipt: null,
    digest: `digest-${ordinal}`,
    ...extra,
  };
}

function task(
  text: string,
  input: Partial<RunRow["input"]> = {},
  work: Partial<RunWork> = {},
): RunRow {
  const requirements = compileGoal([text]);
  const base = {
    id: randomUUID(),
    userId: randomUUID(),
    threadId: randomUUID(),
    turnId: randomUUID(),
    goalVersion: 1,
    input: { text, files: [], budgetMinutes: 30, ...input },
    work: { ...initialWork(), requirements, ...work },
  } as unknown as RunRow;
  return { ...base, work: withCoverage(base, base.work) };
}

describe("checkTriggers", () => {
  const plan = (status: "done" | "pending") => [
    { text: "Write the table", status },
  ];
  it("fires on a changed deliverable, a passing job, a finished checklist and a stall", () => {
    const run = task("Create a TXT file.");
    for (const tool of [
      "create_file",
      "edit_file",
      "export_file",
      "discard_draft",
      "deliver_file",
    ])
      expect(
        checkTriggers(run, {}, {}, [action(tool)], "continue"),
        tool,
      ).toEqual(["draft"]);
    const passing = action("run_code", "succeeded", {
      receipt: job("passed", 0),
    });
    expect(checkTriggers(run, {}, {}, [passing], "continue")).toEqual([
      "exit_code",
    ]);
    expect(
      checkTriggers(
        run,
        { plan: plan("pending") },
        { plan: plan("done") },
        [action("update_plan")],
        "continue",
      ),
    ).toEqual(["checklist"]);
    expect(checkTriggers(run, {}, {}, [], "change_strategy")).toEqual([
      "stall",
    ]);
    expect(checkTriggers(run, {}, {}, [], "blocked")).toEqual(["stall"]);
  });

  it("does not fire on reads, failed drafts, failing jobs, unfinished or already finished checklists", () => {
    const run = task("Create a TXT file.");
    expect(
      checkTriggers(
        run,
        {},
        {},
        [
          action("read_url"),
          action("create_file", "failed"),
          action("run_code", "succeeded", { receipt: job("failed", 1) }),
          action("run_tests", "succeeded", { receipt: job("passed", 2) }),
        ],
        "continue",
      ),
    ).toEqual([]);
    expect(
      checkTriggers(
        run,
        { plan: plan("pending") },
        { plan: plan("pending") },
        [action("update_plan")],
        "continue",
      ),
    ).toEqual([]);
    expect(
      checkTriggers(
        run,
        { plan: plan("done") },
        { plan: plan("done") },
        [action("update_plan")],
        "continue",
      ),
    ).toEqual([]);
  });
});

function job(status: "passed" | "failed", exitCode: number) {
  const version = {
    id: randomUUID(),
    fileId: randomUUID(),
    name: "script.py",
    digest: "a".repeat(64),
    revision: 1,
  };
  return {
    kind: "compute-v1",
    image: RUNTIME_IMAGE,
    status,
    summary: "ran",
    script: version,
    inputs: [],
    checks: [],
    exitCode,
    stdout: "",
    stderr: "",
  };
}

describe("priceEvidence", () => {
  it("finds the seven unambiguous prices on the frozen pages and reports the unreadable one", () => {
    const findings = priceEvidence(
      parseComparisonRequest(REQUEST)!,
      captures(),
    );
    expect(
      findings
        .filter((f) => f.result === "passed")
        .map(
          (f) =>
            `${f.row!.product} ${f.row!.total.toFixed(2)} ${f.row!.currency}`,
        ),
    ).toEqual([
      "Slotwise 96.00 USD",
      "Bookwell 110.00 USD",
      "Meetfold 114.00 USD",
      "Tandem Slots 62.00 USD",
      "Calendrome 108.00 USD",
      "Quorum Book 75.00 USD",
      "Pinpoint Rooms 120.00 EUR",
    ]);
    expect(
      findings
        .filter((f) => f.result === "passed")
        .every((f) => f.row!.stage === "page" && f.row!.seats === 12),
    ).toBe(true);
    expect(findings.filter((f) => f.result !== "passed")).toEqual([
      expect.objectContaining({
        subject: "found:Cadence Hub",
        result: "unverified",
        message: "cadencehub.example.net could not be read (HTTP 403).",
      }),
    ]);
  });

  it("never guesses between several plans and skips products not read yet", () => {
    const spec = parseComparisonRequest(
      "Compare the monthly prices of Slotwise (https://slotwise.example.com/pricing) and Acme (https://acme.example.com/pricing) in a table.",
    )!;
    const page =
      "# Pricing\n\n## Basic\n\n$5 per user per month, billed monthly.\n\n## Pro\n\n$9 per user per month, billed monthly.";
    expect(
      priceEvidence(spec, [
        {
          id: "acme",
          url: "https://acme.example.com/pricing",
          status: 200,
          passage: page,
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        subject: "found:Acme",
        result: "unverified",
        note: "Its page lists several plans with different prices.",
      }),
    ]);
  });
});

describe("evidenceFindings", () => {
  const view = (
    actions: RunAction[] = [],
    sources: SourceCapture[] = [],
    documents: { id: string; name: string; text: string }[] = [],
  ) => ({ actions, sources, documents }) as never;

  it("records sources read, never a draft", () => {
    const run = task("Research Slotwise's current prices and cite sources.");
    expect(evidenceFindings(run, view())).toEqual([]);
    const pages = captures();
    expect(evidenceFindings(run, view([], pages.slice(1, 2)))).toEqual([
      expect.objectContaining({ subject: "sources", result: "unverified" }),
    ]);
    expect(evidenceFindings(run, view([], pages.slice(0, 2)))).toEqual([
      expect.objectContaining({
        subject: "sources",
        result: "passed",
        evidence: ["source-0"],
      }),
    ]);
    // Captures this operation saved count before the context lists them.
    expect(
      evidenceFindings(run, view(), [
        { ...pages[0]!, actionId: undefined } as never,
      ]),
    ).toEqual([
      expect.objectContaining({ subject: "sources", result: "passed" }),
    ]);
  });

  it("records each selected document as read or not yet read", () => {
    const run = task("Use my attached documents. Tell me the season.");
    const documents = [
      { id: "doc-1", name: "one.txt", text: "Spring" },
      { id: "doc-2", name: "two.txt", text: "Summer" },
    ];
    const read = action("read_file", "succeeded", {
      input: { fileId: "doc-1" },
      effect: "read",
    });
    expect(evidenceFindings(run, view([read], [], documents))).toEqual([
      expect.objectContaining({ subject: "document:doc-1", result: "passed" }),
      expect.objectContaining({
        subject: "document:doc-2",
        result: "unverified",
      }),
    ]);
  });

  it("records the contract read, a browser view and the latest job", () => {
    const contract = {
      ...task("Summarize my contract.", {
        focusContractId: randomUUID(),
      }),
      focus: { contractId: randomUUID(), revision: 1 },
    } as unknown as RunRow;
    expect(evidenceFindings(contract, view())).toEqual([
      expect.objectContaining({ subject: "contract", result: "unverified" }),
    ]);
    expect(evidenceFindings(contract, view([action("read_contract")]))).toEqual(
      [expect.objectContaining({ subject: "contract", result: "passed" })],
    );

    const browser = task(
      "Use a browser to switch the billing toggle to monthly on https://slotwise.example.com/pricing.",
    );
    expect(
      evidenceFindings(browser, view()).filter((f) => f.subject === "browser"),
    ).toEqual([expect.objectContaining({ result: "unverified" })]);
    expect(
      evidenceFindings(
        browser,
        view([], [{ ...captures()[0]!, browserState: "monthly" }]),
      ).filter((f) => f.subject === "browser"),
    ).toEqual([expect.objectContaining({ result: "passed" })]);

    const compute = task("Run the script and total the column.", {
      compute: true,
    });
    expect(evidenceFindings(compute, view())).toEqual([]);
    expect(
      evidenceFindings(
        compute,
        view([action("run_code", "succeeded", { receipt: job("failed", 1) })]),
      ),
    ).toEqual([expect.objectContaining({ subject: "job", result: "failed" })]);
    expect(
      evidenceFindings(
        compute,
        view([
          action("run_code", "succeeded", { receipt: job("failed", 1) }),
          action("run_tests", "succeeded", { receipt: job("passed", 0) }),
        ]),
      ),
    ).toEqual([expect.objectContaining({ subject: "job", result: "passed" })]);
  });

  it("gives a calendar task no evidence records", () => {
    expect(
      evidenceFindings(
        task("Invite the team on Friday.", { calendar: {} as never }),
        view([], captures()),
      ),
    ).toEqual([]);
  });
});

describe("inline checks", () => {
  const files = async (
    name: string,
    format: "txt" | "pdf",
    content: string,
  ) => {
    const file = await generateChatFile({ name, format, content });
    return { file, fileId: randomUUID() } satisfies NewDraft;
  };
  const ref = (draft: NewDraft): FileRef => {
    const data = Buffer.from(draft.file.data, "base64");
    return {
      id: draft.file.id,
      fileId: draft.fileId!,
      revision: 1,
      digest: createHash("sha256").update(data).digest("hex"),
      name: draft.file.name,
      mediaType: draft.file.mediaType,
      size: data.byteLength,
    };
  };
  const context = (stored: FileRef[] = []) =>
    ({ files: stored, sources: [], selected: [] }) as never;

  beforeEach(() => artifacts.open.mockReset());
  afterEach(() => vi.useRealTimers());

  it("checks new drafts from memory and focuses the correction on the missing file", async () => {
    const run = task("Write a TXT note and a PDF summary about spring.");
    const txt = await files("note", "txt", "Spring");
    const checked = await checkAfterBatch(run, context(), run.work, [], [txt]);
    expect(artifacts.open).not.toHaveBeenCalled();
    const records = checked.work.records!;
    expect(
      records.map((r) => `${r.family} ${r.subject} ${r.result}`).sort(),
    ).toEqual(["files file:pdf failed", "files file:txt passed"]);
    expect(records.find((r) => r.subject === "file:pdf")).toMatchObject({
      kind: "file:missing",
      verifier: "files-v2",
      requirementId: run.work.requirements[0]!.id,
    });
    expect(checked.work.feedback).toBe(
      "Fix this first: The request asks for a PDF, and no readable PDF file was created. Create it.",
    );
    expect(checked.work.focus).toEqual({
      requirementId: run.work.requirements[0]!.id,
      subject: "file:pdf",
    });
    expect(checked.message).toBe(
      "Checked 0 of 1 requirements so far · 1 to fix.",
    );
    // It never moves the run toward verification or publication.
    expect(checked.work.next).toBe(run.work.next);
  });

  it("sets no correction when every check of the drafts passes", async () => {
    const run = task(
      "Write a TXT note about spring.",
      {},
      {
        feedback: "An earlier correction.",
      },
    );
    const txt = await files("note", "txt", "Spring");
    const checked = await checkAfterBatch(run, context(), run.work, [], [txt]);
    expect(checked.work.feedback).toBe("An earlier correction.");
    expect(checked.message).toBe(
      "Checked 1 of 1 requirements so far. Ready for the final check.",
    );
  });

  it("reports a draft whose object is gone as unverified and keeps checking", async () => {
    const run = task("Write a TXT note and a PDF summary about spring.");
    const stored = ref(await files("note", "txt", "Spring"));
    artifacts.open.mockRejectedValueOnce(new RunError("unverified"));
    const pdf = await files("summary", "pdf", "Spring summary");
    const checked = await checkAfterBatch(
      run,
      context([stored]),
      run.work,
      [],
      [pdf],
    );
    expect(artifacts.open).toHaveBeenCalledWith(run, stored.id);
    const byFile = Object.fromEntries(
      checked.work.records!.map((r) => [r.subject, r]),
    );
    expect(byFile["file:txt"]).toMatchObject({
      result: "unverified",
      feedback: "SignLoop couldn't reopen note.txt to check it.",
    });
    expect(byFile["file:pdf"]).toMatchObject({ result: "passed" });
  });

  it("fails soft on any other error with one unverified record", async () => {
    const run = task("Write a TXT note about spring.");
    const stored = ref(await files("note", "txt", "Spring"));
    artifacts.open.mockRejectedValueOnce(new Error("storage exploded"));
    const checked = await checkAfterBatch(
      run,
      context([stored]),
      run.work,
      [],
      [],
    );
    expect(checked.message).toBeUndefined();
    expect(checked.work.records).toEqual([
      expect.objectContaining({
        subject: "answer:check",
        result: "unverified",
        requirementId: null,
      }),
    ]);
    expect(checked.work.feedback).toBe(run.work.feedback);
  });

  it("is skipped inside a transaction and under the 20-second margin", async () => {
    const run = task("Write a TXT note and a PDF summary about spring.");
    const stored = ref(await files("note", "txt", "Spring"));
    for (const options of [
      { inTransaction: true },
      { endsAt: Date.now() + INLINE_MARGIN_MS - 1_000 },
    ]) {
      const checked = await checkAfterBatch(
        run,
        context([stored]),
        run.work,
        [],
        [],
        options,
      );
      expect(checked.work).toBe(run.work);
      expect(checked.message).toBeUndefined();
    }
    expect(artifacts.open).not.toHaveBeenCalled();
    expect(
      inlineAllowed({ endsAt: Date.now() + INLINE_MARGIN_MS + 1_000 }),
    ).toBe(true);
    expect(inlineAllowed({})).toBe(true);
  });

  it("names verified prices for a comparison's milestone", async () => {
    const run = task(REQUEST);
    const table = await files(
      "scheduling-comparison",
      "txt",
      "| Product | Plan | Monthly cost for 12 people | Currency | Source |\n| --- | --- | --- | --- | --- |\n| Slotwise | Team | 96.00 | USD | https://slotwise.example.com/pricing |\n| Bookwell | Team | 110.00 | USD | https://bookwell.example.org/plans |",
    );
    const checked = await checkAfterBatch(
      run,
      { files: [], sources: captures(), selected: [] } as never,
      run.work,
      [],
      [table],
    );
    expect(checked.message).toMatch(/^Verified 2 of 8 prices · \d+ to fix\.$/);
    expect(checkMessage(checked.work, 1)).toBe(checked.message);
    expect(checked.work.summary?.status).toBe(checked.message);
  });

  /** A verification's comparison records for a request whose table is in the reply. */
  const REPLY_TABLE =
    "Compare the monthly prices of Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) for 12 people, and give me a one-page PDF with your recommendation.";
  function verified(run: RunRow): RunWork {
    const row = (product: string, total: number, url: string, id: string) => ({
      subject: `row:${product}`,
      result: "passed" as const,
      message: `${product} matches its page.`,
      evidence: [id],
      row: {
        product,
        plan: "Team",
        total,
        currency: "USD",
        basis: "monthly",
        url,
        sourceId: id,
        seats: 12,
        stage: "table" as const,
      },
    });
    const batch = toRecords(
      run.work,
      [
        row("Slotwise", 96, "https://slotwise.example.com/pricing", "source-0"),
        row("Bookwell", 110, "https://bookwell.example.org/plans", "source-2"),
        {
          subject: "recommendation",
          kind: "recommendation:mismatch",
          result: "failed",
          message: "The recommendation's figure differs from its row.",
        },
      ],
      { family: "comparison", goalVersion: 1, inputs: [], outputs: [] },
    );
    return {
      ...run.work,
      records: batch.records,
      checkSeq: batch.records[0]!.seq,
    };
  }

  it("keeps the comparison's records when the inline check leaves the comparison to the reply", async () => {
    const run = task(REPLY_TABLE);
    const work = verified(run);
    const pdf = await files(
      "recommendation",
      "pdf",
      "Recommendation: Slotwise, at 96.00 USD per month.",
    );
    const checked = await checkAfterBatch(
      run,
      { files: [], sources: captures(), selected: [] } as never,
      work,
      [],
      [pdf],
    );
    const records = checked.work.records!;
    // The verified rows and the unresolved recommendation from the verification stand.
    expect(
      records
        .filter((r) => r.family === "comparison")
        .map((r) => `${r.subject} ${r.result}`),
    ).toEqual([
      "row:Slotwise passed",
      "row:Bookwell passed",
      "recommendation failed",
    ]);
    expect(records.filter((r) => r.family === "files").length).toBeGreaterThan(
      0,
    );
    // Its milestone counts the kept prices and never calls the result ready.
    expect(checked.message).toBe("Verified 2 of 2 prices · 1 to fix.");
    expect(checked.work.feedback).toContain("Fix this first:");

    // With no earlier price records it counts requirements, still never ready.
    const fresh = await checkAfterBatch(
      run,
      { files: [], sources: captures(), selected: [] } as never,
      run.work,
      [],
      [pdf],
    );
    expect(fresh.message).toMatch(/^Checked \d+ of \d+ requirements so far\.$/);
  });

  it("keeps the comparison's records when a draft could not be reopened", async () => {
    const run = task(REQUEST);
    const work = verified(run);
    const table = ref(
      await files(
        "scheduling-comparison",
        "txt",
        "| Product | Monthly cost | Currency | Source |\n| --- | --- | --- | --- |\n| Slotwise | 96.00 | USD | https://slotwise.example.com/pricing |",
      ),
    );
    artifacts.open.mockRejectedValueOnce(new RunError("unverified"));
    const pdf = await files("summary", "pdf", "Recommendation: Slotwise.");
    const checked = await checkAfterBatch(
      run,
      { files: [table], sources: captures(), selected: [] } as never,
      work,
      [],
      [pdf],
    );
    expect(
      checked.work.records!
        .filter((r) => r.family === "comparison")
        .map((r) => `${r.subject} ${r.result}`),
    ).toEqual([
      "row:Slotwise passed",
      "row:Bookwell passed",
      "recommendation failed",
    ]);
    expect(checked.message).not.toContain("Ready for the final check");
  });

  it("clears an earlier check's correction when nothing is left to fix, and keeps other feedback", async () => {
    const run = task("Write a TXT note and a PDF summary about spring.");
    const txt = await files("note", "txt", "Spring");
    const pdf = await files("summary", "pdf", "Spring summary");
    const first = await checkAfterBatch(run, context(), run.work, [], [txt]);
    expect(first.work.feedback).toMatch(/^Fix this first: /);
    expect(first.work.focus).toBeDefined();
    const second = await checkAfterBatch(
      run,
      context(),
      first.work,
      [],
      [txt, pdf],
    );
    expect(second.message).toBe(
      "Checked 1 of 1 requirements so far. Ready for the final check.",
    );
    expect(second.work.feedback).toBeUndefined();
    expect(second.work.focus).toBeUndefined();
    // Partial delivery's request for the verified part is not a check correction.
    const gap =
      "These items stay unmet: The PDF. Submit your answer now. Keep every verified part, mark each unmet item as not done (write Unknown for a price and say why), and do not claim any of them.";
    const kept = await checkAfterBatch(
      run,
      context(),
      { ...run.work, feedback: gap },
      [],
      [txt, pdf],
    );
    expect(kept.work.feedback).toBe(gap);
  });

  it("keeps one fail-soft record, and drops it once a check runs", async () => {
    const run = task("Write a TXT note about spring.");
    const stored = ref(await files("note", "txt", "Spring"));
    let work = run.work;
    for (let i = 0; i < 3; i += 1) {
      artifacts.open.mockRejectedValueOnce(new Error("storage exploded"));
      work = (
        await checkAfterBatch(run, context([stored]), work, [], [])
      ).work;
    }
    expect(
      work.records!.filter((r) => r.subject === "answer:check"),
    ).toHaveLength(1);
    const txt = await files("note", "txt", "Spring");
    const checked = await checkAfterBatch(run, context(), work, [], [txt]);
    expect(
      checked.work.records!.some((r) => r.subject === "answer:check"),
    ).toBe(false);
  });
});

describe("repairs, strikes and the stall policy", () => {
  /** One verification's records: the PDF missing, plus any reply-level failure. */
  function verification(run: RunRow, work: RunWork, reply = false) {
    return toRecords(
      work,
      [
        {
          subject: "file:pdf",
          kind: "file:missing",
          result: "failed",
          message:
            "The request asks for a PDF, and no readable PDF file was created. Create it.",
        },
        {
          subject: "file:txt",
          result: "passed",
          message: "1 readable TXT file: note.txt.",
        },
        ...(reply
          ? [
              {
                subject: "answer:claim",
                kind: "answer:claim",
                result: "failed" as const,
                message:
                  "Remove the claim that an external or account action was completed. This task has no receipt.",
              },
            ]
          : []),
      ],
      {
        family: "files",
        goalVersion: run.goalVersion,
        inputs: [],
        outputs: [],
      },
    ).records;
  }
  /** Three verifications in a row with nothing new in between. */
  function threeTimes(run: RunRow, reply = false, options = {}) {
    let work = run.work;
    const steps = [];
    for (let i = 0; i < 3; i += 1) {
      const records = verification(run, work, reply);
      const step = repair(
        { ...run, work },
        records,
        {
          ...work,
          records: [...(work.records ?? []), ...records],
          checkSeq: records[0]!.seq,
        },
        options,
      );
      steps.push(step);
      work = step.work;
      if (work.next === "finish") break;
    }
    return steps;
  }
  const run = () => task("Write a TXT note and a PDF summary about spring.");

  it("focuses the first repair, asks for another approach at the second and blocks at the third", () => {
    const [first, second, third] = threeTimes(run());
    expect(first!.work).toMatchObject({
      next: "decide",
      feedback:
        "Fix this first: The request asks for a PDF, and no readable PDF file was created. Create it.",
      focus: { subject: "file:pdf" },
    });
    expect(first!.message).toBe("Found a gap. Checking a correction.");
    expect(second!.work.next).toBe("decide");
    expect(second!.work.feedback).toContain(STALLED_FEEDBACK);
    expect(second!.work.feedback!.split(STALLED_FEEDBACK)).toHaveLength(2);
    expect(third!.work).toMatchObject({
      next: "finish",
      ending: {
        status: "blocked",
        kind: "blocked_items",
        reason:
          "I finished the work I could do, but some items can't be completed.",
      },
      blockers: [
        {
          subject: "file:pdf",
          kind: "file_unproduced",
          reason: "The requested PDF didn't pass its checks after three tries.",
          unblock: "To finish, ask for a shorter or simpler PDF.",
        },
      ],
    });
    expect(third!.message).toBe("Blocked: the PDF.");
    // The candidate is cleared exactly as before.
    expect(third!.work.candidate).toBeUndefined();
    expect(third!.failure).toBe(true);
  });

  it("never blocks a reply-level item: its third equivalent failure ends the run", () => {
    const steps = threeTimes(run(), true);
    expect(steps).toHaveLength(3);
    expect(steps[2]!.work.ending).toMatchObject({
      status: "blocked",
      kind: "answer_rejected",
      reason:
        "The answer kept failing SignLoop's checks of its links, citations or claims.",
    });
    // The item with a requirement is still reported as blocked.
    expect(steps[2]!.work.blockers?.map((b) => b.subject)).toEqual([
      "file:pdf",
    ]);
  });

  it("with partial delivery on, asks once for the verified part with the blocked items marked not done", () => {
    const steps = threeTimes(
      task("Write a TXT note and a PDF summary about spring."),
      false,
      { partialDelivery: true },
    );
    expect(steps[2]!.work).toMatchObject({
      next: "decide",
      gaps: [{ subject: "file:pdf" }],
      feedback:
        "These items stay unmet: The PDF. Submit your answer now. Keep every verified part, mark each unmet item as not done (write Unknown for a price and say why), and do not claim any of them.",
    });
    // A second refusal finishes report-only.
    const last = repair(
      { ...run(), work: steps[2]!.work },
      verification(run(), steps[2]!.work),
      steps[2]!.work,
      { partialDelivery: true },
    );
    expect(last.work.ending?.kind).toBe("blocked_items");
  });

  it("applies one stall policy: a strategy change names the item, a stall blocks it and goes on", () => {
    const base = run();
    const records = verification(base, base.work);
    const work: RunWork = {
      ...base.work,
      records,
      checkSeq: records[0]!.seq,
      focus: { requirementId: records[0]!.requirementId, subject: "file:pdf" },
      feedback: "Fix this first: create the PDF.",
    };
    const changed = applyStall(base, work, "change_strategy");
    expect(changed.work.feedback).toBe(
      `${STALLED_FEEDBACK} The stalled item: The PDF.\nFix this first: create the PDF.`,
    );
    expect(applyStall(base, work, "continue").work).toBe(work);
    const blocked = applyStall(base, work, "blocked");
    expect(blocked.work).toMatchObject({
      next: "finish",
      ending: { kind: "blocked_items" },
      blockers: [{ subject: "file:pdf", kind: "stalled" }],
    });
    expect(blocked.message).toBe("Blocked: the PDF.");
    // Nothing failing: the run ends with the stall reason.
    const idle = applyStall(base, base.work, "blocked");
    expect(idle.work.ending).toEqual({
      status: "blocked",
      kind: "stall",
      reason: "Repeated attempts made no further progress.",
    });
  });

  it("keeps going after a stall block while another item is unresolved", () => {
    const base = run();
    const records = toRecords(
      base.work,
      [
        {
          subject: "file:pdf",
          kind: "file:missing",
          result: "failed",
          message: "PDF missing.",
        },
        {
          subject: "file:txt",
          kind: "file:extra",
          result: "failed",
          message: "Two TXT files.",
        },
      ],
      { family: "files", goalVersion: 1, inputs: [], outputs: [] },
    ).records;
    const work: RunWork = {
      ...base.work,
      records,
      checkSeq: records[0]!.seq,
      focus: { requirementId: records[0]!.requirementId, subject: "file:pdf" },
    };
    const stalled = applyStall(base, work, "blocked");
    expect(stalled.work).toMatchObject({
      next: "decide",
      focus: { subject: "file:txt" },
    });
    expect(stalled.work.feedback).toContain("Fix this first: Two TXT files.");
    expect(stalled.work.feedback).toContain("Blocked, do not retry: The PDF");
    expect(stalled.message).toBe("Blocked: the PDF. Continuing with the rest.");
  });
});

describe("a reply that names a blocked item's unreadable page", () => {
  const STRICT = REQUEST.replace(
    "Mark unavailable prices as unknown.",
    "Every price must be confirmed.",
  );
  const HEADER =
    "| Product | Plan | Pricing basis | Monthly cost for 12 people | Currency | Free trial | Source |\n| --- | --- | --- | --- | --- | --- | --- |";
  const ROWS = [
    "| Slotwise | Team | $8 per user per month | 96.00 | USD | 14 days | https://slotwise.example.com/pricing |",
    "| Cadence Hub | Unknown | Unknown | Unknown (pricing page could not be read) | Unknown | Unknown | https://cadencehub.example.net/pricing |",
    "| Bookwell | Team | $110 per month for up to 15 users | 110.00 | USD | No (demo only) | https://bookwell.example.org/plans |",
    "| Meetfold | Standard | $9.50 per user per month | 114.00 | USD | 30 days | https://meetfold.example.com/pricing |",
    "| Tandem Slots | Team | $20 for 5 users plus $6 per extra user | 62.00 | USD | 7 days | https://tandemslots.example.net/pricing |",
    "| Calendrome | Pro | $9 per user per month, month to month | 108.00 | USD | No | https://calendrome.example.org/pricing |",
    "| Quorum Book | Workspace | $5 per seat, at least 15 seats billed | 75.00 | USD | 14 days | https://quorumbook.example.com/pricing |",
    "| Pinpoint Rooms | Team | €10 per user per month | 120.00 | EUR | 21 days | https://pinpointrooms.example.net/pricing |",
  ];
  const TABLE = `Scheduling products for 12 people on monthly billing.\n\n${HEADER}\n${ROWS.join("\n")}\n\nCadence Hub: unknown, because its pricing page could not be read.`;
  const BRIEF =
    "# Scheduling software for 12 people\n\nRecommendation: Tandem Slots, at 62.00 USD per month on monthly billing ($20 for the first 5 users and $6 for each of the other 7). It is the lowest confirmed monthly cost, and it offers a 7-day free trial.\n\n## How the others compare\n\n- Quorum Book: 75.00 USD, because it bills at least 15 seats.\n- Slotwise: 96.00 USD.\n- Calendrome: 108.00 USD month to month.\n- Bookwell: 110.00 USD, a flat price for up to 15 users.\n- Meetfold: 114.00 USD.\n- Pinpoint Rooms: 120.00 EUR.\n- Cadence Hub: unknown. Its pricing page could not be read.";
  const reply = (page: string) =>
    `Both files are attached: the comparison table (TXT) and a one-page recommendation (PDF).\n\nFor 12 people on monthly billing, Tandem Slots is the lowest confirmed price at 62.00 USD per month.\n\nCadence Hub's pricing page (${page}) could not be read, so its price is unconfirmed.`;

  beforeEach(() => artifacts.open.mockReset());
  afterEach(() => vi.unstubAllEnvs());

  /** The strict comparison's run and context, its files served by the mocked storage. */
  async function prepare(userId: string = randomUUID()) {
    const made = await Promise.all([
      generateChatFile({
        name: "scheduling-comparison",
        format: "txt",
        content: TABLE,
      }),
      generateChatFile({
        name: "scheduling-recommendation",
        format: "pdf",
        content: BRIEF,
      }),
    ]);
    const drafts = made.map((file) => {
      const data = Buffer.from(file.data, "base64");
      return {
        id: file.id,
        fileId: file.id,
        revision: 1,
        digest: createHash("sha256").update(data).digest("hex"),
        name: file.name,
        mediaType: file.mediaType,
        size: data.byteLength,
        data,
        text: file.text,
      };
    });
    artifacts.open.mockImplementation(
      async (_run, id) => drafts.find((d) => d.id === id) ?? null,
    );
    const refs: FileRef[] = drafts.map(
      ({ data: _data, text: _text, ...ref }) => ref,
    );
    const base = {
      ...task(STRICT),
      userId,
      dispatchKey: randomUUID(),
      asOf: "2026-12-16T10:00:00.000Z",
      remainingMs: 20 * 60_000,
    } as unknown as RunRow;
    const ctx = {
      actions: [],
      sources: captures(),
      files: refs,
      allDrafts: refs,
      selected: [],
      documents: [],
      previous: [],
    } as never;
    return { base, ctx, refs };
  }

  /** The strict comparison, verified `times` times with the same reply and files. */
  async function verifyRepeatedly(
    text: string,
    times = 3,
    userId: string = randomUUID(),
  ) {
    const { base, ctx, refs } = await prepare(userId);
    const steps = [];
    let work = base.work;
    for (let i = 0; i < times; i += 1) {
      const step = await verifyCandidate(
        {
          ...base,
          work: {
            ...work,
            next: "verify",
            candidate: { text, goalVersion: 1, files: refs },
          },
        },
        ctx,
      );
      steps.push(step);
      work = step.work;
      if (work.next !== "decide") break;
    }
    return { steps, base };
  }
  const CADENCE = "https://cadencehub.example.net/pricing";

  it("ends with the blocked price, not a rejected answer", async () => {
    const { steps } = await verifyRepeatedly(reply(CADENCE));
    expect(steps).toHaveLength(3);
    const citation = steps[0]!.work.records!.find(
      (r) => r.subject === "answer:citation",
    )!;
    expect(citation).toMatchObject({
      requirementId: null,
      result: "failed",
      kind: "answer:citation:unreadable",
    });
    const cadence = captures().find((s) => s.url === CADENCE)!;
    expect(citation.evidence).toEqual([cadence.id]);
    const last = steps[2]!.work;
    expect(last.ending).toEqual({
      status: "blocked",
      kind: "blocked_items",
      reason:
        "I finished the work I could do, but some items can't be completed.",
    });
    expect(last.blockers).toEqual([
      expect.objectContaining({
        subject: "row:Cadence Hub",
        kind: "source_unreadable",
      }),
    ]);
    // Each check rewrites the working summary's status.
    expect(steps[0]!.work.summary?.status).toBe(
      "Verified 7 of 8 prices · 2 to fix.",
    );
  });

  it("with partial delivery on, asks for the verified part and accepts the page named as not done", async () => {
    const owner = randomUUID();
    vi.stubEnv("CHAT_TASK_PARTIAL_DELIVERY", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_OWNER_IDS", owner);
    const { steps } = await verifyRepeatedly(reply(CADENCE), 4, owner);
    expect(steps[2]!.work).toMatchObject({
      next: "decide",
      gaps: [expect.objectContaining({ subject: "row:Cadence Hub" })],
    });
    expect(steps[2]!.work.ending).toBeUndefined();
    // The resubmitted reply names the unreadable page as the reason the price is not done: the
    // row and the citation are reported as not done, and the result goes to review.
    const fourth = steps[3]!;
    expect(fourth.work.next).toBe("review");
    expect(
      fourth.work.records!
        .filter((r) => r.result === "exception")
        .map((r) => [r.subject, r.note]),
    ).toEqual(
      expect.arrayContaining([
        ["row:Cadence Hub", "Reported as not done"],
        ["answer:citation", "Reported as not done"],
      ]),
    );
  });

  it("still rejects a reply whose citation names a page that was never tried", async () => {
    // Beside the unreadable page, the same reply names an address no read ever tried.
    const { steps } = await verifyRepeatedly(
      `${reply(CADENCE)} Its plans may be listed at https://cadencehub.example.net/other-plans.`,
    );
    expect(steps).toHaveLength(3);
    expect(
      steps[0]!.work.records!.find((r) => r.subject === "answer:citation")!
        .kind,
    ).not.toBe("answer:citation:unreadable");
    expect(steps[2]!.work.ending).toMatchObject({ kind: "answer_rejected" });
  });

  it("logs a policy change for every earlier review, records or a policy-1 checkpoint's verdicts", async () => {
    const { base, ctx, refs } = await prepare();
    const verdicts = base.work.requirements.map((r) => ({
      requirementId: r.id,
      status: "passed" as const,
      feedback: "Checked.",
      sourceIds: [],
      candidateDigest: "old",
      verifier: "files-v1+review-v1",
      goalVersion: 1,
    }));
    const checkpoint = {
      ...base,
      work: {
        ...base.work,
        coverage: undefined,
        policy: undefined,
        next: "publish" as const,
        checks: verdicts,
        verifiedDigest: "old",
        reviewedDigest: "old",
        candidate: { text: reply(CADENCE), goalVersion: 1, files: refs },
      },
    };
    const rechecked = await recheckCandidate(checkpoint, ctx);
    expect(rechecked.work.invalidations).toEqual(
      base.work.requirements.map((r) =>
        expect.objectContaining({
          requirementId: r.id,
          subject: "review",
          verifier: "files-v1+review-v1",
          reason: "policy_changed",
          detail: "Checks were updated after this task started.",
        }),
      ),
    );
    // Review records of an older verifier are logged too.
    const older = toRecords(
      base.work,
      [
        {
          subject: "review",
          requirementId: base.work.requirements[0]!.id,
          result: "passed",
          message: "Checked.",
        },
      ],
      {
        family: "review",
        goalVersion: 1,
        inputs: [],
        outputs: [],
        verifier: "review-v1",
      },
    ).records;
    const recorded = await recheckCandidate(
      {
        ...checkpoint,
        work: { ...checkpoint.work, records: older, checks: verdicts },
      },
      ctx,
    );
    expect(
      recorded.work.invalidations!.map((i) => [i.verifier, i.reason]),
    ).toEqual([["review-v1", "policy_changed"]]);
  });
});
