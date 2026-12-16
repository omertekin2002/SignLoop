import { describe, expect, it } from "vitest";
import {
  appAssumptions,
  attributeFinding,
  planGaps,
  requestSignals,
  requiresUnsupportedAction,
  withCoverage,
} from "./coverage";
import { compileGoal, planTask } from "./goal";
import { TASK_POLICY_VERSION } from "./policy-version";
import { parseComparisonRequest } from "./pricing-checks";
import { requiresUnsupportedAction as reexported } from "./verify";
import { initialWork, type CoverageSignal, type RunRow } from "./types";

const PRODUCTS =
  "Slotwise (https://slotwise.example.com/pricing), Cadence Hub (https://cadencehub.example.net/pricing), Bookwell (https://bookwell.example.org/plans), Meetfold (https://meetfold.example.com/pricing), Tandem Slots (https://tandemslots.example.net/pricing), Calendrome (https://calendrome.example.org/pricing), Quorum Book (https://quorumbook.example.com/pricing), Pinpoint Rooms (https://pinpointrooms.example.net/pricing)";
const REQUEST = `Compare these eight scheduling products for 12 people: ${PRODUCTS}. Check the monthly prices against the vendors' websites. Give me a comparison table as a TXT file and a one-page PDF with your recommendation. Mark unavailable prices as unknown.`;
const STRICT = REQUEST.replace(
  "Mark unavailable prices as unknown.",
  "Every price must be confirmed.",
);
const TRIAL_STEER = "Only recommend products with a confirmed free trial.";

/** A run whose requirements were compiled from the request and its amendments. */
function run(
  text: string,
  amendments: string[] = [],
  input: Partial<RunRow["input"]> = {},
): RunRow {
  const work = { ...initialWork(), amendments };
  work.requirements = compileGoal([text, ...amendments]);
  return {
    input: { text, files: [], budgetMinutes: 30, ...input },
    work,
  } as unknown as RunRow;
}

/** Each signal as "R{n} {key} {by}", with R{n} the requirement's position. */
function shape(task: RunRow, signals = requestSignals(task)) {
  const ids = task.work.requirements.map((r) => r.id);
  return signals.map(
    (s) => `R${ids.indexOf(s.requirementId) + 1} ${s.key} ${s.by}`,
  );
}
const keys = (signals: readonly CoverageSignal[]) => signals.map((s) => s.key);

describe("requestSignals", () => {
  it("interprets the first-release request and attributes each signal to its criterion", () => {
    const task = run(REQUEST);
    const signals = requestSignals(task);
    const sources = signals.filter((s) => s.kind === "sources");
    expect(shape(task, signals)).toEqual([
      "R1 products:8 check",
      "R1 count:8 check",
      "R1 seats:12 check",
      "R2 billing:monthly check",
      "R4 unknown:allowed check",
      "R3 recommendation check",
      "R3 format:txt check",
      "R3 format:pdf check",
      "R3 page_limit:1 check",
      `R1 ${sources[0]!.key} check`,
      `R2 ${sources[1]!.key} check`,
    ]);
    const check = (key: string) => signals.find((s) => s.key === key)!.check;
    expect(check("products:8")).toBe(
      "8 products: Slotwise, Cadence Hub, Bookwell, Meetfold, Tandem Slots, Calendrome +2",
    );
    expect(check("count:8")).toBe("8 products");
    expect(check("seats:12")).toBe("Priced for 12 people");
    expect(check("billing:monthly")).toBe("Monthly billing");
    expect(check("unknown:allowed")).toBe(
      "Unknown prices allowed when a page can't be read",
    );
    expect(check("format:txt")).toBe("1 TXT file");
    expect(check("format:pdf")).toBe("1 PDF");
    expect(check("page_limit:1")).toBe("PDF of at most 1 page");
    expect(check("recommendation")).toBe(
      "A recommendation that matches the table",
    );
    expect(sources.map((s) => s.check)).toEqual([
      "Facts from public pages the task reads",
      "Facts from public pages the task reads",
    ]);
    // The owner's own wording, at most 80 characters.
    expect(signals.find((s) => s.kind === "unknown")!.words).toBe(
      "Mark unavailable prices as unknown",
    );
    expect(signals.every((s) => s.words.length <= 80)).toBe(true);
    // The permission requirement is the one that carries the unknown signal.
    expect(task.work.requirements[3]!.exception).toBeDefined();
  });

  it("reads the strict variant as every price confirmed, on the same requirement", () => {
    const task = run(STRICT);
    const unknown = requestSignals(task).filter((s) => s.kind === "unknown");
    expect(shape(task, unknown)).toEqual(["R4 unknown:confirmed check"]);
    expect(unknown[0]).toMatchObject({
      check: "Every price must be confirmed",
      words: "Every price must be confirmed.",
    });
  });

  it("attributes the trial steer to the amendment, which also covers its 'only'", () => {
    const task = run(REQUEST, [TRIAL_STEER]);
    const signals = requestSignals(task);
    expect(
      shape(
        task,
        signals.filter((s) => s.kind === "trial"),
      ),
    ).toEqual(["R5 trial check"]);
    expect(signals.find((s) => s.kind === "trial")!.check).toBe(
      "Recommend only products with a confirmed free trial",
    );
    // A confirmed trial is not a price confirmation: the permission stays on R4.
    expect(
      shape(
        task,
        signals.filter((s) => s.kind === "unknown"),
      ),
    ).toEqual(["R4 unknown:allowed check"]);
    const strict = run(STRICT, [TRIAL_STEER]);
    expect(
      shape(
        strict,
        requestSignals(strict).filter((s) => s.kind === "unknown"),
      ),
    ).toEqual(["R4 unknown:confirmed check"]);
    // Later clarifications take precedence for the recommendation.
    expect(
      shape(
        task,
        signals.filter((s) => s.kind === "recommendation"),
      ),
    ).toEqual(["R5 recommendation check"]);
    expect(signals.some((s) => s.kind === "only")).toBe(false);
  });

  it("reads a draft-only request as a check, and a real send as an action", () => {
    const draft = run(
      "Write the email to the landlord. Draft only, do not send it.",
    );
    expect(shape(draft)).toEqual(["R2 draft_only check"]);
    expect(requestSignals(draft)[0]!.check).toBe(
      "A draft only; nothing is sent",
    );
    const send = run("Send an invitation to the team.");
    expect(shape(send)).toEqual(["R1 action check"]);
    expect(requestSignals(send)[0]!.check).toBe(
      "A real-world action this pilot can't take",
    );
    // A contract task records its decision through its own tool.
    expect(
      requestSignals(
        run("Record a decision to accept the Term item.", [], {
          focusContractId: "00000000-0000-4000-8000-000000000000",
        }),
      ),
    ).toEqual([]);
  });

  it("puts a named recipient to the reviewer", () => {
    const task = run("Draft an email to Alice Smith about the lease renewal.");
    expect(shape(task)).toEqual(["R1 recipient:alice smith review"]);
    expect(requestSignals(task)[0]).toMatchObject({
      words: "Alice Smith",
      check: "Addressed to Alice Smith",
    });
    expect(
      keys(requestSignals(run("Share the notes with Bob Jones."))),
    ).toEqual(["recipient:bob jones"]);
  });

  it("finds no recipient where a sending word is a noun or names a subject", () => {
    for (const text of [
      "Research the market share for Apple and Google in 2025 and summarize it.",
      "What is the market share to Apple today?",
      "The email to Bob should be short.",
      "Draft a proposal for Acme Corp.",
      "Draft a reply with Bob's notes.",
    ])
      expect(
        keys(requestSignals(run(text))).filter((key) =>
          key.startsWith("recipient"),
        ),
        text,
      ).toEqual([]);
  });

  it("checks a format exclusion and puts other exclusions to the reviewer", () => {
    const task = run(
      "Write a summary of the notes as a TXT file, without the PDF.",
    );
    expect(shape(task)).toEqual([
      "R1 format:txt check",
      "R1 exclusion:pdf check",
    ]);
    expect(requestSignals(task)[1]!.check).toBe("No PDF");
    const phrase = run("Summarize the article without any marketing claims.");
    expect(requestSignals(phrase)).toMatchObject([
      {
        key: "exclusion:any marketing claims",
        check: "Excluding: any marketing claims",
        by: "review",
      },
    ]);
    // Waiving something, or having no preference, excludes nothing.
    for (const text of [
      "Write a short poem about rivers. No rhyme needed.",
      "Summarize the history of jazz. I have no preference on length.",
      "Write a cover letter. No particular preference for tone, no signature required.",
    ])
      expect(
        keys(requestSignals(run(text))).filter((key) =>
          key.startsWith("exclusion"),
        ),
        text,
      ).toEqual([]);
    // A page limit, a web restriction or unknown prices are not exclusions.
    expect(
      keys(
        requestSignals(
          run(
            "Give me a PDF of no more than one page. Leave no price unknown.",
          ),
        ),
      ).filter((key) => key.startsWith("exclusion")),
    ).toEqual([]);
  });

  it("puts every comparison signal to the reviewer when nothing is compared mechanically", () => {
    const task = run(
      "Compare Slotwise (https://slotwise.example.com/features) and Bookwell (https://bookwell.example.org/features) for my team and recommend one.",
    );
    const spec = parseComparisonRequest(requestFor(task))!;
    expect(spec.pricing || spec.wantsTable).toBe(false);
    const comparison = requestSignals(task).filter((s) =>
      ["products", "count", "seats", "recommendation"].includes(s.kind),
    );
    expect(comparison.map((s) => `${s.key} ${s.by}`)).toEqual([
      "products:2 review",
      "recommendation review",
    ]);
    expect(comparison[1]!.check).toBe("A recommendation");
  });

  it("reads 'annually … Use monthly prices.' as one monthly billing signal", () => {
    const task = run(
      "Compare Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) annually. Use monthly prices.",
    );
    const billing = requestSignals(task).filter((s) => s.kind === "billing");
    expect(shape(task, billing)).toEqual(["R2 billing:monthly check"]);
    expect(billing[0]!.words).toBe("monthly");
  });

  it("gives a calendar task no signals", () => {
    expect(
      requestSignals(
        run("Invite Alice Smith to a meeting on Friday.", [], {
          calendar: { mode: "invite" } as never,
        }),
      ),
    ).toEqual([]);
  });

  it("marks local-only, documents and quotations", () => {
    const task = run(
      "Use only my attached document. Quote the clause verbatim.",
      [],
      { files: [{ id: "f" } as never] },
    );
    expect(requestSignals(task).map((s) => `${s.kind} ${s.by}`)).toEqual([
      "local_only menu",
      "documents check",
      "quotation check",
    ]);
  });
});

describe("planGaps", () => {
  it("names each interpreted constraint no checklist item mentions", () => {
    const signals = requestSignals(run(REQUEST));
    expect(
      planGaps(
        [
          { text: "Read the eight pricing pages for Slotwise and the others" },
          { text: "Write the TXT table, marking unknown prices" },
          { text: "Recommend one product" },
        ],
        signals,
      ),
    ).toEqual(["1 PDF"]);
    expect(
      planGaps(
        [
          { text: "Read Slotwise and seven more pages" },
          { text: "Write a one-page PDF and a TXT table of all 8" },
          { text: "Recommend one; unknown prices allowed" },
        ],
        signals,
      ),
    ).toEqual([]);
  });
});

describe("appAssumptions", () => {
  it("states the checker's silent defaults for a pricing comparison only", () => {
    const silent =
      "Compare Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) prices in a table.";
    expect(
      appAssumptions(
        requestSignals(run(silent)),
        parseComparisonRequest(silent),
      ),
    ).toEqual([
      "No billing period was given, so SignLoop checks monthly prices.",
      "No team size was given, so prices are compared for one person.",
      "An unreadable price is reported as unconfirmed, not marked unknown, unless you allow it.",
    ]);
    expect(
      appAssumptions(
        requestSignals(run(REQUEST)),
        parseComparisonRequest(REQUEST),
      ),
    ).toEqual([]);
    expect(
      appAssumptions([], parseComparisonRequest("Write a haiku.")),
    ).toEqual([]);
  });
});

describe("withCoverage and planTask", () => {
  it("sets coverage and the policy version together, from the work's requirements", () => {
    const task = run(REQUEST);
    const covered = withCoverage(
      { ...task, work: { ...task.work, requirements: [] } },
      task.work,
    );
    expect(covered.policy).toBe(TASK_POLICY_VERSION);
    expect(covered.coverage).toEqual(requestSignals(task));
    expect(covered.coverage!.length).toBeGreaterThan(0);
    // No requirements, no signals: coverage is still written with the policy.
    const empty = withCoverage(task, { ...task.work, requirements: [] });
    expect(empty).toMatchObject({ coverage: [], policy: TASK_POLICY_VERSION });
  });

  it("plans with coverage, the policy and app assumptions ahead of the worker's", () => {
    const silent =
      "Compare Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) prices in a table for 4 people. Check the monthly prices.";
    const task = run(silent);
    const planned = planTask({
      ...task,
      work: {
        ...initialWork(),
        assumptions: ["Prices are rounded to cents."],
        improvements: ["Add a chart."],
      },
    });
    expect(planned.policy).toBe(TASK_POLICY_VERSION);
    expect(keys(planned.coverage!)).toContain("seats:4");
    expect(planned.assumptions).toEqual([
      "An unreadable price is reported as unconfirmed, not marked unknown, unless you allow it.",
      "Prices are rounded to cents.",
    ]);
    expect(planned.improvements).toEqual(["Add a chart."]);
  });
});

describe("attributeFinding", () => {
  it("attributes only the five reply-integrity checks to none; the reply's disclosure to the unknown-price wording", () => {
    const task = run(REQUEST);
    const work = withCoverage(task, task.work);
    const ids = work.requirements.map((r) => r.id);
    for (const subject of [
      "answer:citation",
      "answer:claim",
      "answer:internal_id",
      "answer:link",
      "answer:file_claim",
    ])
      expect(attributeFinding(work, { subject }), subject).toBeNull();
    // R4 holds "Mark unavailable prices as unknown".
    expect(attributeFinding(work, { subject: "answer:disclosure" })).toBe(
      ids[3],
    );
    expect(attributeFinding(work, { subject: "answer:exception" })).toBe(
      ids[3],
    );
    // A calendar answer belongs to the latest instruction's first requirement.
    const calendar = run("Invite the team on Friday. Add a short agenda.", [
      "Make it 30 minutes.",
    ]);
    const latest = calendar.work.requirements.find(
      (r) => r.instruction === 1,
    )!.id;
    expect(
      attributeFinding(calendar.work, { subject: "answer:calendar" }),
    ).toBe(latest);
  });

  it("attributes reply checks to none, jobs and edits to the criterion naming them", () => {
    const task = run(
      "Read the attached workbook. Run a script that totals each column. Change the heading of the report.",
    );
    const [, second, third] = task.work.requirements.map((r) => r.id);
    expect(
      attributeFinding(task.work, { subject: "answer:citation" }),
    ).toBeNull();
    expect(attributeFinding(task.work, { subject: "job" })).toBe(second);
    expect(attributeFinding(task.work, { subject: "edit" })).toBe(third);
    expect(
      attributeFinding(task.work, { subject: "job", requirementId: null }),
    ).toBeNull();
  });
});

it("moves requiresUnsupportedAction unchanged and re-exports it from verify", () => {
  expect(reexported).toBe(requiresUnsupportedAction);
  expect(requiresUnsupportedAction("Send the PDF to Alice.")).toBe(true);
  expect(requiresUnsupportedAction("Send me a PDF of it.")).toBe(false);
});

function requestFor(task: RunRow) {
  return [task.input.text, ...task.work.amendments].join(
    "\n\nOwner amendment\n",
  );
}
