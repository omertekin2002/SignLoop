import { describe, expect, it } from "vitest";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import { messages as phaseDBarriers } from "./browser/messages";
import {
  BROWSER_STEP,
  ENDINGS,
  ENDING_BUDGET,
  ENDING_KINDS,
  composeEnding,
  kindOfReason,
  pageLink,
  planName,
  type EndingInput,
} from "./endings";
import { compileGoal } from "./goal";
import { VERIFIERS, blockerText } from "./records";
import {
  initialWork,
  type Blocker,
  type CheckRecord,
  type CoverageSignal,
  type EndingKind,
  type Requirement,
  type RunWork,
} from "./types";

const REQUEST = comparisonCase.turns[0]!.user;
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
const PRICES = [96, 0, 110, 114, 62, 108, 75, 120];
const urlOf = (product: string) =>
  `https://${product.toLowerCase().replace(/ /g, "")}.example.com/pricing`;
const signal = (
  key: string,
  requirementId: string,
  check = key,
): CoverageSignal => ({
  key,
  kind: key.split(":")[0]!,
  words: key,
  check,
  requirementId,
  by: "check",
});
const COVERAGE = [
  signal("products:8", R1.id, "8 products"),
  signal("count:8", R1.id),
  signal("seats:12", R1.id),
  signal("billing:monthly", R2.id),
  signal("format:txt", R3.id),
  signal("format:pdf", R3.id),
  signal("page_limit:1", R3.id),
  signal("recommendation", R3.id),
  signal("unknown:permitted", R4.id),
];

const rec = (
  overrides: Partial<CheckRecord> & Pick<CheckRecord, "subject">,
): CheckRecord => {
  const family = overrides.family ?? "comparison";
  return {
    requirementId: R2.id,
    family,
    goalVersion: 1,
    inputDigest: "in",
    outputs: [],
    outputDigest: "out",
    verifier: VERIFIERS[family],
    result: "passed",
    evidence: [],
    feedback: "Confirmed.",
    seq: 1,
    ...overrides,
  };
};
const priceRow = (
  product: string,
  i: number,
  stage: "table" | "page" = "table",
) => ({
  product,
  plan: "Team",
  total: PRICES[i]!,
  currency: i === 7 ? "EUR" : "USD",
  basis: "monthly",
  url: urlOf(product),
  sourceId: `cap-${i}`,
  seats: 12,
  stage,
});
/** Seven verified rows, Cadence Hub allowed as unknown, and every other check passing. */
const firstRelease = (): CheckRecord[] => [
  ...PRODUCTS.map((product, i) =>
    product === "Cadence Hub"
      ? rec({ subject: `row:${product}`, result: "exception" })
      : rec({ subject: `row:${product}`, row: priceRow(product, i) }),
  ),
  rec({ subject: "table", requirementId: R1.id }),
  rec({ subject: "recommendation", requirementId: R3.id }),
  rec({ subject: "file:txt", family: "files", requirementId: R3.id }),
  rec({ subject: "file:pdf", family: "files", requirementId: R3.id }),
  rec({ subject: "pages:pdf", family: "files", requirementId: R3.id }),
];

const work = (overrides: Partial<RunWork> = {}): RunWork => ({
  ...initialWork(),
  next: "decide",
  ...overrides,
});
const compose = (overrides: Partial<EndingInput> = {}) =>
  composeEnding({
    input: { budgetMinutes: 30 },
    work: work(),
    goalVersion: 1,
    ...overrides,
  });

/** Every kind with its exact reason and step (design §2.8, X12). */
const CATALOGUE: [EndingKind, string, string | null][] = [
  [
    "time",
    "Time ran out before I could verify every requirement.",
    "To finish, start a new task with 60 minutes or ask for fewer items at once.",
  ],
  [
    "verified_late",
    "Every requirement was checked, but the time limit ended before the result could be delivered.",
    "The checked result was withheld because it wasn't delivered in time. To finish, start the task again.",
  ],
  [
    "wait",
    "The 24-hour wait for your response ended.",
    "To finish, start a new task. The proposed changes expired and were not made.",
  ],
  [
    "budget",
    "This task reached its usage limit.",
    "To finish, start a new task for the items still unmet. Each task has its own usage limit.",
  ],
  [
    "auth",
    "Background work is no longer enabled for this account.",
    "Background tasks are off for your account. Send the request as a normal chat message instead.",
  ],
  [
    "model",
    "The model could not produce a usable next step.",
    "To finish, try the task again in a few minutes.",
  ],
  [
    "review",
    "The independent reviewer could not verify every requirement.",
    "The result was withheld because it couldn't be checked. To finish, try the task again in a few minutes.",
  ],
  [
    "compaction",
    "The latest results were too large to continue safely.",
    "To finish, start a new task for the items still unmet, or ask for fewer items at once.",
  ],
  [
    "timeout",
    "A step timed out before its result could be verified.",
    "To finish, start a new task for the items still unmet, or ask for fewer items at once.",
  ],
  [
    "unverified",
    "The saved evidence or a selected file changed, so this task could not continue safely.",
    "To finish, start the task again. If you changed or removed a selected file or the contract, select the current version.",
  ],
  [
    "publication",
    "The final result or its files could no longer be verified.",
    "To finish, start the task again. If you changed or removed a selected file or the contract, select the current version.",
  ],
  [
    "contract",
    "One or more requested contract changes were not made.",
    "To finish, review the changes listed below and ask again with the current values.",
  ],
  [
    "calendar_declined",
    "You declined the invitation. No event was created.",
    "To send a different invitation, start a new task.",
  ],
  [
    "calendar_busy",
    "Your calendar is busy at that time. No invitation was sent.",
    "To try another time, start a new task.",
  ],
  [
    "calendar_failed",
    "The requested invitation could not be sent.",
    "To try again, start a new task.",
  ],
  [
    "calendar_superseded",
    "The invitation was confirmed for an earlier version of this task.",
    "To change it, edit the event in Google Calendar.",
  ],
  [
    "calendar_access",
    "Google Calendar access changed or could not be verified. Check the connection in Settings.",
    null,
  ],
  [
    "calendar_unknown",
    "Google Calendar couldn't be checked again, so the invitation's outcome is unknown. Check Google Calendar before trying again.",
    null,
  ],
  [
    "sandbox_limit",
    "The daily limit for running code has been reached. It resets at 00:00 UTC.",
    "To finish, start the task again after 00:00 UTC.",
  ],
  [
    "browser",
    "No permitted browser view could be verified.",
    "To finish, check the exact public page address, or share a public page with the same information.",
  ],
  [
    "stall",
    "Repeated attempts made no further progress.",
    "To finish, point to where the information is or ask a narrower question.",
  ],
  [
    "blocked_items",
    "I finished the work I could do, but some items can't be completed.",
    null,
  ],
  [
    "answer_rejected",
    "The answer kept failing SignLoop's checks of its links, citations or claims.",
    "To finish, ask again and say which sources or claims matter most.",
  ],
  [
    "failed",
    "SignLoop hit an internal error and stopped this task. Nothing else will run for it.",
    "To finish, start the task again.",
  ],
  [
    "faults",
    "SignLoop hit repeated internal errors and stopped this task. Nothing else will run for it.",
    "To finish, start the task again later.",
  ],
  [
    "cancelled",
    "You stopped this task.",
    "To finish the remaining items, start a new task.",
  ],
  [
    "allowance",
    "Background tasks reached today's allowance before this task could finish.",
    "To finish, start the task again after 00:00 UTC.",
  ],
];

describe("composeEnding catalogue", () => {
  it("covers every kind", () => {
    expect(CATALOGUE.map(([kind]) => kind)).toEqual([...ENDING_KINDS]);
  });

  it.each(CATALOGUE)("%s", (kind, reason, step) => {
    const ending = compose({ kind });
    expect(ending).toEqual({
      status:
        kind === "cancelled"
          ? "cancelled"
          : kind === "failed" || kind === "faults"
            ? "failed"
            : "blocked",
      reason: step ? `${reason}\n\n${step}` : reason,
    });
    expect(ENDINGS[kind].reason).toBe(reason);
  });

  it("chooses the time and wait steps from the budget, the status and the question", () => {
    expect(compose({ kind: "time", input: { budgetMinutes: 60 } }).reason).toBe(
      "Time ran out before I could verify every requirement.\n\nTo finish, start a new task for the items still unmet.",
    );
    expect(
      compose({ kind: "wait", work: work({ question: "Which plan?" }) }).reason,
    ).toBe(
      "The 24-hour wait for your response ended.\n\nTo finish, start a new task and include your answer.",
    );
    expect(
      compose({
        kind: "wait",
        status: "paused",
        work: work({ question: "Which plan?" }),
      }).reason,
    ).toBe(
      "The 24-hour wait for your response ended.\n\nTo finish, start a new task. A paused task ends after 24 hours.",
    );
  });

  it("ends a task stopped by the daily Workflow allowance with its own step", () => {
    expect(compose({ kind: "allowance" })).toEqual({
      status: "blocked",
      reason:
        "Background tasks reached today's allowance before this task could finish.\n\nTo finish, start the task again after 00:00 UTC.",
    });
  });
});

describe("composeEnding reports", () => {
  it("returns Partial with the verified table, the Checked list and the withheld drafts", () => {
    const ending = compose({
      kind: "time",
      work: work({
        requirements: [R1, R2, R3, R4],
        coverage: COVERAGE,
        records: firstRelease(),
      }),
      products: PRODUCTS,
      withheld: 2,
      captures: PRODUCTS.map((p, i) => ({
        id: `cap-${i}`,
        url: urlOf(p),
        status: 200,
      })),
    });
    const provisional = (r: Requirement) =>
      "- `" +
      r.criterion.slice(0, 120).trim() +
      "` (checked so far, not independently reviewed)";
    expect(ending.status).toBe("partial");
    expect(ending.reason).toBe(
      [
        "Time ran out before I could verify every requirement.",
        "**Verified**\nVerified 7 of 8 prices for 12 people, monthly billing.",
        [
          "| Product | Plan | Monthly cost | Currency | Source |",
          "| --- | --- | --- | --- | --- |",
          "| Slotwise | Team | 96.00 | USD | <https://slotwise.example.com/pricing> |",
          "| Bookwell | Team | 110.00 | USD | <https://bookwell.example.com/pricing> |",
          "| Meetfold | Team | 114.00 | USD | <https://meetfold.example.com/pricing> |",
          "| Tandem Slots | Team | 62.00 | USD | <https://tandemslots.example.com/pricing> |",
          "| Calendrome | Team | 108.00 | USD | <https://calendrome.example.com/pricing> |",
          "| Quorum Book | Team | 75.00 | USD | <https://quorumbook.example.com/pricing> |",
          "| Pinpoint Rooms | Team | 120.00 | EUR | <https://pinpointrooms.example.com/pricing> |",
        ].join("\n"),
        ["**Checked**", ...[R1, R2, R3, R4].map(provisional)].join("\n"),
        "To finish, start a new task with 60 minutes or ask for fewer items at once.",
        "The draft files were withheld because they did not pass every check.",
      ].join("\n\n"),
    );
  });

  it("never calls a verified_late result's withheld drafts unchecked", () => {
    const ending = compose({
      kind: "verified_late",
      work: work({
        requirements: [R1, R2, R3, R4],
        coverage: COVERAGE,
        records: firstRelease(),
      }),
      products: PRODUCTS,
      withheld: 2,
    });
    expect(ending.reason).toContain(
      "The checked result was withheld because it wasn't delivered in time. To finish, start the task again.",
    );
    expect(ending.reason).not.toContain("did not pass every check");
  });

  it("returns Partial with prices found on pages when no table was verified", () => {
    const records = PRODUCTS.slice(0, 3).map((product, i) =>
      rec({
        subject: `found:${product}`,
        family: "evidence",
        row: priceRow(product, i, "page"),
      }),
    );
    records.push(
      rec({
        subject: "found:Meetfold",
        family: "evidence",
        result: "unverified",
      }),
    );
    const ending = compose({
      kind: "budget",
      work: work({
        requirements: [R1],
        coverage: COVERAGE.slice(0, 1),
        records,
      }),
    });
    expect(ending.status).toBe("partial");
    expect(ending.reason).toContain(
      "**Verified**\nPrices found on the vendors' pages for 3 of 8 products. They were not checked against a finished table.\n\n| Product |",
    );
    expect(ending.reason).toContain(
      "| Cadence Hub | Team | 0.00 | USD | <https://cadencehub.example.com/pricing> |",
    );
    expect(ending.reason).not.toContain("Meetfold");
    expect(ending.reason).not.toContain("Pages I read");
  });

  it("returns Blocked with the unmet criteria, the unreadable pages and the pages read", () => {
    const [requirement] = compileGoal(["Research Slotwise."]);
    const ending = compose({
      kind: "budget",
      work: work({ requirements: [requirement!] }),
      captures: [
        { id: "a", url: "https://slotwise.example.com/pricing", status: 200 },
        { id: "b", url: "https://cadencehub.example.net/pricing", status: 404 },
        { id: "c", url: "https://cadencehub.example.net/plans", status: 503 },
        { id: "d", url: "https://slotwise.example.com/pricing", status: 200 },
        {
          id: "e",
          url: `https://slotwise.example.com/${"x".repeat(320)}`,
          status: 200,
        },
      ],
    });
    expect(ending).toEqual({
      status: "blocked",
      reason: [
        "This task reached its usage limit.",
        "**Still unmet**\n- Not checked: `Research Slotwise.`",
        "To finish, start a new task for the items still unmet. Each task has its own usage limit.",
        "I could not read 2 requested pages (cadencehub.example.net). An accessible source could resolve that gap.",
        "Pages I read:\n- <https://slotwise.example.com/pricing>",
      ].join("\n\n"),
    });
    // A committed effect makes it Partial, and Partial lists no pages.
    const effect = compose({
      kind: "budget",
      effects: true,
      captures: [{ id: "a", url: "https://a.example.com/", status: 200 }],
    });
    expect(effect.status).toBe("partial");
    expect(effect.reason).not.toContain("Pages I read");
  });

  it("lists blocked items with their unblock step instead of the task-level step", () => {
    const blocker: Blocker = {
      requirementId: R4.id,
      subject: "row:Cadence Hub",
      goalVersion: 1,
      seq: 3,
      kind: "source_unreadable",
      ...blockerText("source_unreadable", {
        product: "Cadence Hub",
        host: "cadencehub.example.net",
        status: 404,
        unknownAllowed: false,
      }),
    };
    const records = firstRelease().map((r) =>
      r.subject === "row:Cadence Hub" ? { ...r, result: "failed" as const } : r,
    );
    const ending = compose({
      kind: "blocked_items",
      work: work({
        requirements: [R1, R2, R3, R4],
        coverage: COVERAGE,
        records,
        blockers: [blocker, { ...blocker, goalVersion: 0, subject: "row:Old" }],
      }),
    });
    expect(ending.status).toBe("partial");
    expect(ending.reason).toContain(
      [
        "**Still unmet**",
        "- Cadence Hub price: Cadence Hub's page (cadencehub.example.net) could not be read (HTTP 404), and your request needs every price confirmed. To finish, allow an unknown price for Cadence Hub, or share another page that states it, and ask again.",
        "- Not checked: `" + R1.criterion.slice(0, 160).trim() + "`",
        "- Not checked: `" + R2.criterion + "`",
      ].join("\n"),
    );
    expect(ending.reason).toContain(
      "Verified 7 of 8 prices for 12 people, monthly billing.",
    );
    expect(ending.reason).not.toContain("row:Old");
    expect(ending.reason).not.toContain("Old price");
    expect(
      ending.reason.startsWith(
        "I finished the work I could do, but some items can't be completed.\n\n",
      ),
    ).toBe(true);
  });

  it("lists checked, exception and provisional requirements", () => {
    const poem = compileGoal([
      "Write a two-line poem. Mention a river. Use `rhyme`. Sign it.",
    ]);
    const verdict = (
      requirementId: string,
      status: "passed" | "exception" | "failed",
    ) => ({
      requirementId,
      goalVersion: 1,
      verifier: "files-v2+review-v2",
      candidateDigest: "cand",
      status,
      feedback: "Fine.",
      sourceIds: [],
    });
    const ending = compose({
      kind: "publication",
      work: work({
        requirements: poem,
        candidate: { text: "A river.", files: [], goalVersion: 1 },
        reviewedDigest: "cand",
        checks: [
          verdict(poem[0]!.id, "passed"),
          verdict(poem[1]!.id, "exception"),
          verdict(poem[3]!.id, "failed"),
        ],
        coverage: [signal("sources", poem[2]!.id)],
        records: [
          rec({
            subject: "sources",
            family: "evidence",
            requirementId: poem[2]!.id,
          }),
        ],
      }),
    });
    expect(ending.reason).toBe(
      [
        "The final result or its files could no longer be verified.",
        "**Checked**\n- `Write a two-line poem.`\n- `Mention a river.`\n- `Use rhyme .` (checked so far, not independently reviewed)",
        "**Still unmet**\n- Not checked: `Sign it.`",
        "To finish, start the task again. If you changed or removed a selected file or the contract, select the current version.",
      ].join("\n\n"),
    );
  });

  it("never shows checker or reviewer feedback, page text or Markdown plan names", () => {
    const records = [
      rec({
        subject: "row:Slot_wise|Pro",
        row: {
          ...priceRow("Slot_wise|Pro", 0),
          plan: "**Pro** [x](https://evil.example)",
        },
        feedback: "The page says SECRET EXCERPT [x](https://evil.example)",
        note: "Note [x](https://evil.example)",
      }),
      rec({
        subject: "file:pdf",
        family: "files",
        requirementId: R3.id,
        result: "failed",
        feedback: "Page text SECRET EXCERPT",
      }),
    ];
    const ending = compose({
      kind: "review",
      work: work({
        requirements: [R1, R2, R3, R4],
        records,
        checks: [
          {
            requirementId: R1.id,
            goalVersion: 1,
            verifier: "files-v2+review-v2",
            candidateDigest: "c",
            status: "failed",
            feedback: "See [x](https://evil.example) and SECRET EXCERPT",
            sourceIds: [],
          },
        ],
      }),
    });
    expect(ending.reason).not.toContain("evil.example");
    expect(ending.reason).not.toContain("SECRET");
    expect(ending.reason).toContain("| Slot\\_wise\\|Pro | — | 96.00 | USD |");
    expect(planName("Team Plus")).toBe("Team Plus");
    expect(planName("  Pro   &  Co-op's ")).toBe("Pro & Co-op's");
    expect(planName("Pro (annual)")).toBe("—");
    expect(planName("x".repeat(41))).toBe("—");
    expect(planName(null)).toBe("—");
    expect(pageLink("https://a.example.com/a|b")).toBe(
      "<https://a.example.com/a%7Cb>",
    );
    expect(pageLink("https://a.example.com/a b")).toBeUndefined();
    expect(pageLink("javascript:alert(1)")).toBeUndefined();
  });
});

describe("kindOfReason", () => {
  it("matches calendar delivery, sandbox and older reasons to their kinds", () => {
    expect(kindOfReason("The requested invitation could not be sent.")).toBe(
      "calendar_failed",
    );
    expect(
      kindOfReason(
        "The invitation was confirmed for an earlier version of this task.",
      ),
    ).toBe("calendar_superseded");
    expect(
      kindOfReason("You declined the invitation. No event was created."),
    ).toBe("calendar_declined");
    expect(
      kindOfReason(
        "Your calendar is busy at that time. No invitation was sent.",
      ),
    ).toBe("calendar_busy");
    expect(
      kindOfReason(
        "The daily limit for running code has been reached. It resets at 00:00 UTC.",
      ),
    ).toBe("sandbox_limit");
    expect(
      kindOfReason("A different approach still left required work unverified."),
    ).toBe("stall");
    expect(
      kindOfReason(
        "The last result could not be safely restored for another decision.",
      ),
    ).toBe("compaction");
    expect(kindOfReason("Something else.")).toBeUndefined();
    expect(kindOfReason(undefined)).toBeUndefined();
  });

  it("renders a stored reason with its kind's step, and an unmatched one with the stall step", () => {
    expect(
      compose({
        reason:
          "The invitation was confirmed for an earlier version of this task.",
      }).reason,
    ).toBe(
      "The invitation was confirmed for an earlier version of this task.\n\nTo change it, edit the event in Google Calendar.",
    );
    expect(
      compose({
        reason: "Your calendar is busy at that time. No invitation was sent.",
      }).reason,
    ).toBe(
      "Your calendar is busy at that time. No invitation was sent.\n\nTo try another time, start a new task.",
    );
    expect(compose({ reason: "I could not verify this task." }).reason).toBe(
      "I could not verify this task.\n\nTo finish, point to where the information is or ask a narrower question.",
    );
  });
});

describe("browser barriers", () => {
  const WP4_BARRIER =
    "The site refused the read-only browser (HTTP 403). It may block automated visits. To finish, share another public page with the same information.";

  it("uses a barrier that names its own step alone", () => {
    const ending = compose({ kind: "browser", barrier: WP4_BARRIER });
    expect(ending).toEqual({ status: "blocked", reason: WP4_BARRIER });
    expect(ending.reason.match(/To finish/g)).toHaveLength(1);
  });

  it("adds WP2's step to a Phase D barrier", () => {
    expect(
      compose({ kind: "browser", barrier: phaseDBarriers.login }).reason,
    ).toBe(`${phaseDBarriers.login}\n\n${BROWSER_STEP}`);
  });

  it("gives a Phase D barrier WP2's step beside another ending's reason", () => {
    expect(
      compose({ kind: "budget", barrier: phaseDBarriers.redirect }).reason,
    ).toBe(
      [
        "This task reached its usage limit.",
        phaseDBarriers.redirect,
        BROWSER_STEP,
        "To finish, start a new task for the items still unmet. Each task has its own usage limit.",
      ].join("\n\n"),
    );
  });

  it("shows a WP4 barrier beside another ending's reason without WP2's step", () => {
    const ending = compose({ kind: "time", barrier: WP4_BARRIER });
    expect(ending.reason).toBe(
      [
        "Time ran out before I could verify every requirement.",
        WP4_BARRIER,
        "To finish, start a new task with 60 minutes or ask for fewer items at once.",
      ].join("\n\n"),
    );
    expect(ending.reason).not.toContain(BROWSER_STEP);
  });

  it("gives the page one step when a browser ending keeps its stored reason", () => {
    const stored = ENDINGS.browser.reason;
    expect(
      compose({ kind: "browser", reason: stored, barrier: WP4_BARRIER }).reason,
    ).toBe(`${stored}\n\n${WP4_BARRIER}`);
    const phaseD = compose({
      kind: "browser",
      reason: stored,
      barrier: phaseDBarriers.login,
    }).reason;
    expect(phaseD).toBe(
      `${stored}\n\n${phaseDBarriers.login}\n\n${BROWSER_STEP}`,
    );
    expect(phaseD.split(BROWSER_STEP)).toHaveLength(2);
  });
});

describe("report budget", () => {
  const longUrl = (product: string) => {
    const base = `https://${product.toLowerCase()}.example.com/`;
    return base + "u".repeat(320 - base.length);
  };
  const products = PRODUCTS.map((p) => p.replace(/ /g, ""));
  const records = products.map((product, i) =>
    rec({
      subject: `row:${product}`,
      row: { ...priceRow(product, i), url: longUrl(product) },
    }),
  );
  const blocker = (i: number): Blocker => ({
    requirementId: R2.id,
    subject: `row:Vendor${i}`,
    goalVersion: 1,
    seq: i,
    kind: "source_unreadable",
    ...blockerText("source_unreadable", {
      product: `Vendor${i}`,
      host: `vendor${i}.example.com`,
      status: 404,
      unknownAllowed: false,
    }),
  });
  const itemLine = (b: Blocker) =>
    `- Vendor${b.seq} price: ${b.reason} ${b.unblock}`;

  function report(count: number) {
    const blockers = Array.from({ length: count }, (_, i) => blocker(i));
    const ending = compose({
      kind: "blocked_items",
      work: work({
        requirements: [R1, R2, R3, R4],
        coverage: COVERAGE,
        records,
        blockers,
      }),
      products,
      withheld: 2,
      captures: products.map((p, i) => ({
        id: `${i}`,
        url: longUrl(p),
        status: i < 2 ? 404 : 200,
      })),
    });
    return { ending, lines: blockers.map(itemLine) };
  }

  it("fits 3,800 characters and drops whole table rows with '… and N more'", () => {
    const { ending, lines } = report(9);
    expect(ENDING_BUDGET).toBe(3800);
    expect(ending.reason.length).toBeLessThanOrEqual(3800);
    expect(ending.reason.length).toBeGreaterThan(3000);
    for (const line of lines) expect(ending.reason).toContain(line);
    const rows = ending.reason
      .split("\n")
      .filter(
        (l) =>
          l.startsWith("| ") &&
          !l.startsWith("| Product") &&
          !l.startsWith("| ---"),
      );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(8);
    for (const row of rows)
      expect(row).toMatch(
        /^\| \w+ \| Team \| \d+\.00 \| (USD|EUR) \| <https:\/\/[^>]{300,}> \|$/,
      );
    expect(ending.reason).toContain(
      `\n\n- … and ${8 - rows.length} more\n\n**Still unmet**`,
    );
  });

  it("keeps the unmet items that fit, in order, and ends on a whole line", () => {
    const { ending, lines } = report(24);
    expect(ending.reason.length).toBeLessThanOrEqual(3800);
    const shown = ending.reason
      .split("\n")
      .filter((l) => l.startsWith("- Vendor"));
    expect(shown.length).toBeGreaterThan(5);
    expect(shown).toEqual(lines.slice(0, shown.length));
    // 24 blocked items, then R1, R3 and R4 as "Not checked" (no table record here).
    expect(ending.reason).toContain(
      `${shown.at(-1)}\n- … and ${24 + 3 - shown.length} more\n\n`,
    );
    // No table row fit, so the table header is left out; shorter, lower-priority
    // entries still fit, whole.
    expect(ending.reason).toContain(
      "**Verified**\nVerified 8 of 8 prices for 12 people, monthly billing.\n\n- … and 8 more\n\n**Still unmet**",
    );
    expect(ending.reason).not.toContain("| Product");
    expect(ending.reason).not.toContain("**Checked**");
    expect(
      ending.reason.endsWith(
        "\n\nI could not read 2 requested pages (slotwise.example.com, cadencehub.example.com). An accessible source could resolve that gap.",
      ),
    ).toBe(true);
  });
});
