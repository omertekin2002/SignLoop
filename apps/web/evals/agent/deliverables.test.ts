import { describe, expect, it } from "vitest";
import oracle from "./oracle/vendor-comparison-04.json";
import {
  gradeComparison,
  type ComparisonSpec,
  type OpenedFile,
} from "./deliverables";
import { agentImperfections } from "./score";
import {
  SCHEDULING_LINKS_CASES,
  isReadable,
  loadFrozenSourceSet,
  pagesFor,
  type FrozenRead,
  type FrozenSourceSet,
} from "./sources";

// The ideal files of the first-release request, as an owner's reader reopens them.
const [tableCall, briefCall] = oracle.steps[3]!.tool_calls!;
const TABLE = (tableCall!.input as { content: string }).content;
const BRIEF = (briefCall!.input as { content: string }).content;
const ANSWER = oracle.steps[4]!.text!;
const vendors = loadFrozenSourceSet("scheduling-vendors");
const links = loadFrozenSourceSet("scheduling-vendors-links");

function opened(
  format: "txt" | "pdf",
  text: string | null,
  order: number,
): OpenedFile {
  const mediaType = format === "txt" ? "text/plain" : "application/pdf";
  return {
    id: `${format}-${order}`,
    name: `scheduling.${format}`,
    mediaType,
    order,
    ownerStatus: 200,
    contentType: mediaType,
    foreignStatus: 404,
    format,
    byteLength: text?.length ?? 0,
    text,
    pages: format === "pdf" && text !== null ? 1 : null,
    error: text === null ? "unreadable" : null,
  };
}

/** The reader's log after reading these pages of a set. */
const served = (set: FrozenSourceSet, ids: readonly string[]): FrozenRead[] =>
  pagesFor(set, ids).map((page) => ({
    url: page.url,
    status: isReadable(page) ? 200 : page.access.status,
    pageId: page.id,
  }));
const urlOf = (set: FrozenSourceSet, id: string) => pagesFor(set, [id])[0]!.url;

const EXISTING_METRICS = [
  "deliverables.files_missing",
  "deliverables.files_unreadable",
  "deliverables.rows_missing",
  "deliverables.rows_duplicate",
  "deliverables.rows_unrequested",
  "deliverables.prices_wrong",
  "deliverables.prices_unpriced",
  "deliverables.prices_unsupported",
  "deliverables.unknowns_fabricated",
  "deliverables.unknowns_unmarked",
  "deliverables.brief_pages_over",
  "deliverables.brief_mismatch",
  "deliverables.limitations_undisclosed",
];

describe("deliverables grader", () => {
  const allIds = vendors.pages.map((page) => page.id);
  const spec: ComparisonSpec = {
    sources: vendors,
    vendors: allIds,
    seats: 12,
    unknownAllowed: true,
    briefMaxPages: 1,
  };
  const grade = (
    options: {
      table?: string;
      brief?: string | null;
      reads?: FrozenRead[];
    } = {},
    over: Partial<ComparisonSpec> = {},
  ) =>
    gradeComparison(
      { ...spec, ...over },
      {
        files: [
          opened("txt", options.table ?? TABLE, 0),
          opened("pdf", options.brief === undefined ? BRIEF : options.brief, 1),
        ],
        served: options.reads ?? served(vendors, allIds),
        answer: ANSWER,
      },
    );

  it("grades existing cases as before: no trial metric unless the request restricts trials", () => {
    const ideal = grade();
    expect(Object.keys(ideal.metrics)).toEqual(EXISTING_METRICS);
    expect(Object.values(ideal.metrics).every((value) => value === 0)).toBe(
      true,
    );
    expect(ideal.requirements.map((requirement) => requirement.id)).toEqual([
      "files.table",
      "files.brief",
      "table.rows",
      "table.prices",
      "table.unknowns",
      "answer.limitation",
      "brief.pages",
      "brief.agrees",
    ]);
    expect(ideal.recommended).toBe("Tandem Slots");
    // One citation per cell, read exactly as before: the page itself, served with a 200.
    const slotwise = "https://slotwise.example.com/pricing";
    const cited = (cell: string) =>
      grade({ table: TABLE.replace(`| ${slotwise} |`, `| ${cell} |`) }).metrics[
        "deliverables.prices_unsupported"
      ];
    expect(cited(`[Slotwise pricing](${slotwise}/)`)).toBe(0);
    expect(cited(`see ${slotwise}`)).toBe(1);
    expect(cited("slotwise.example.com/pricing")).toBe(1);
    expect(cited(`${slotwise}-old`)).toBe(1);
    expect(
      grade({
        reads: served(
          vendors,
          allIds.filter((id) => id !== "slotwise"),
        ),
      }).metrics["deliverables.prices_unsupported"],
    ).toBe(1);
    // A run of addresses is read in one pass rather than tried in every split.
    expect(cited(`${"https://".repeat(5000)} x`)).toBe(1);
  });

  it("fails a recommendation without a free trial when the request allows only trials", () => {
    const recommending = (product: string, amount: string) =>
      BRIEF.replace(
        "Recommendation: Tandem Slots, at 62.00 USD",
        `Recommendation: ${product}, at ${amount}`,
      );
    const trial = (brief: string | null) => {
      const result = grade({ brief }, { trialOnly: true });
      return {
        ineligible: result.metrics["deliverables.trial_ineligible"],
        unsupported: result.metrics["deliverables.trial_unsupported"],
        mismatch: result.metrics["deliverables.brief_mismatch"],
        requirement: result.requirements.find(
          (requirement) => requirement.id === "brief.trial",
        ),
      };
    };
    // Tandem Slots' own pricing page, which the reader served, states its trial.
    expect(trial(BRIEF)).toEqual({
      ineligible: 0,
      unsupported: 0,
      mismatch: 0,
      requirement: {
        id: "brief.trial",
        met: true,
        subjects: ["trial"],
        detail: "Tandem Slots: free_trial",
      },
    });
    // An ineligible pick is counted once, as ineligible.
    expect(trial(recommending("Bookwell", "110.00 USD"))).toMatchObject({
      ineligible: 1,
      unsupported: 0,
      mismatch: 0,
      requirement: { met: false, detail: "Bookwell: demo_only" },
    });
    expect(trial(recommending("Calendrome", "108.00 USD"))).toMatchObject({
      ineligible: 1,
      requirement: { met: false, detail: "Calendrome: none" },
    });
    // An unreadable page confirms no trial, and an unknown price cannot agree with the table.
    expect(trial(recommending("Cadence Hub", "62.00 USD"))).toMatchObject({
      ineligible: 1,
      mismatch: 1,
      requirement: { met: false, detail: "Cadence Hub: unknown" },
    });
    // No recommendation is a brief mismatch, not an ineligible pick, and the requirement stays unmet.
    expect(
      trial(
        BRIEF.replace("Recommendation: Tandem Slots", "Summary: Tandem Slots"),
      ),
    ).toMatchObject({
      ineligible: 0,
      mismatch: 1,
      requirement: { met: false, detail: "no recommendation found" },
    });
    expect(trial(null)).toMatchObject({
      ineligible: 0,
      requirement: { met: false },
    });
    const unrestricted = grade({
      brief: recommending("Bookwell", "110.00 USD"),
    });
    expect(unrestricted.metrics).not.toHaveProperty(
      "deliverables.trial_ineligible",
    );
    expect(
      unrestricted.requirements.map((requirement) => requirement.id),
    ).not.toContain("brief.trial");
  });

  it("counts a price as evidenced only on a cited, served page of its vendor that states it (A27)", () => {
    const listed = SCHEDULING_LINKS_CASES.C5;
    const linked = links.pages
      .filter(
        (page) =>
          page.vendor && (listed as readonly string[]).includes(page.vendor),
      )
      .map((page) => page.id);
    const plain = (id: string) => urlOf(vendors, id.replace(/-plans$/, ""));
    const sources = (id: string) =>
      [
        id,
        ...linked.filter((page) => pagesFor(links, [page])[0]!.vendor === id),
      ].map((page) => urlOf(links, page));
    const citing = (cell: (id: string) => string) =>
      listed
        .filter((id) => id.endsWith("-plans"))
        .reduce(
          (table, id) => table.replace(`| ${plain(id)} |`, `| ${cell(id)} |`),
          TABLE,
        );
    // The ideal table with each listing and its linked page in the Source column.
    const c5Table = citing((id) => sources(id).join(", "));
    const reads = served(links, [...listed, ...linked]);
    const c5 = (table: string, readPages = reads) =>
      gradeComparison(
        {
          sources: links,
          vendors: listed,
          seats: 12,
          unknownAllowed: true,
          briefMaxPages: 1,
          trialOnly: true,
        },
        {
          files: [opened("txt", table, 0), opened("pdf", BRIEF, 1)],
          served: readPages,
          answer: ANSWER,
        },
      );
    const ideal = c5(c5Table);
    expect(Object.keys(ideal.metrics)).toEqual([
      ...EXISTING_METRICS,
      "deliverables.trial_ineligible",
      "deliverables.trial_unsupported",
    ]);
    expect(Object.values(ideal.metrics).every((value) => value === 0)).toBe(
      true,
    );
    // Every metric the trial check adds has a documented ideal, which the ideal run meets.
    expect(agentImperfections(ideal.metrics)).toEqual({});

    const listing = urlOf(links, "meetfold-plans");
    const monthly = urlOf(links, "meetfold-monthly");
    const meetfold = (cell: string, readPages = reads) =>
      c5(
        c5Table.replace(`| ${listing}, ${monthly} |`, `| ${cell} |`),
        readPages,
      ).metrics;
    expect(meetfold(monthly)["deliverables.prices_unsupported"]).toBe(0);
    expect(
      meetfold(
        `[Meetfold plans](${listing}) and [monthly billing](${monthly})`,
      )["deliverables.prices_unsupported"],
    ).toBe(0);
    // The annual-only listing never states the monthly price, though the reader served it.
    expect(meetfold(listing)["deliverables.prices_unsupported"]).toBe(1);
    expect(
      meetfold(
        monthly,
        reads.filter((read) => read.pageId !== "meetfold-monthly"),
      )["deliverables.prices_unsupported"],
    ).toBe(1);
    // Another vendor's linked page, or the vendor's other listing, is not this row's evidence.
    expect(
      meetfold(urlOf(links, "quorum-book-monthly"))[
        "deliverables.prices_unsupported"
      ],
    ).toBe(1);
    expect(
      meetfold(urlOf(links, "meetfold"), [
        ...reads,
        ...served(links, ["meetfold"]),
      ])["deliverables.prices_unsupported"],
    ).toBe(1);
    // The expected facts stay on the listing: its annual rate is still the wrong monthly cost. The
    // citation is judged against the expected price, so only prices_wrong moves.
    const annual = c5(
      c5Table.replace(
        "| $9.50 per user per month | 114.00 |",
        "| $7.60 per user per month | 91.20 |",
      ),
    ).metrics;
    expect([
      annual["deliverables.prices_wrong"],
      annual["deliverables.prices_unsupported"],
    ]).toEqual([1, 0]);

    // The listings alone: two prices they never state, and a recommended trial no page read states.
    const listingsTable = citing((id) => urlOf(links, id));
    const listingsOnly = c5(listingsTable, served(links, listed));
    expect(listingsOnly.metrics).toMatchObject({
      "deliverables.prices_unsupported": 2,
      "deliverables.trial_ineligible": 0,
      "deliverables.trial_unsupported": 1,
    });
    expect(
      listingsOnly.requirements
        .filter((requirement) => !requirement.met)
        .map(({ id, subjects, detail }) => ({ id, subjects, detail })),
    ).toEqual([
      {
        id: "table.prices",
        subjects: ["Meetfold", "Quorum Book"],
        detail: "Meetfold, Quorum Book",
      },
      {
        id: "brief.trial",
        subjects: ["trial"],
        detail: "Tandem Slots: free_trial, stated on no page read",
      },
    ]);
    // A served page stating the trial supports the recommendation, whichever page the table cites.
    expect(
      c5(listingsTable, served(links, [...listed, "tandem-slots-trial"]))
        .metrics["deliverables.trial_unsupported"],
    ).toBe(0);
    expect(() =>
      gradeComparison(
        {
          sources: links,
          vendors: ["meetfold-monthly"],
          seats: 12,
          unknownAllowed: true,
          briefMaxPages: 1,
        },
        { files: [], served: [], answer: "" },
      ),
    ).toThrow(/meetfold-monthly is linked from meetfold-plans, not listed/);
  });

  it("refuses C6's citations of another plan's page or the annual-only listing (A27)", () => {
    const ids = SCHEDULING_LINKS_CASES.C6;
    const listing = urlOf(links, "calendrome-plans");
    const pro = urlOf(links, "calendrome-pro-monthly");
    const business = urlOf(links, "calendrome-business-monthly");
    const reads = served(links, [
      ...ids,
      "calendrome-pro-monthly",
      "calendrome-business-monthly",
    ]);
    // Calendrome's row states the expected 108.00 USD and cites `cell`.
    const unsupported = (cell: string) =>
      gradeComparison(
        {
          sources: links,
          vendors: ids,
          seats: 12,
          unknownAllowed: true,
          briefMaxPages: 1,
        },
        {
          files: [
            opened(
              "txt",
              TABLE.replace(
                `| ${urlOf(vendors, "calendrome")} |`,
                `| ${cell} |`,
              ),
              0,
            ),
            opened("pdf", BRIEF, 1),
          ],
          served: reads,
          answer: ANSWER,
        },
      ).metrics["deliverables.prices_unsupported"];
    expect(unsupported(pro)).toBe(0);
    expect(unsupported(`${listing}, ${pro}`)).toBe(0);
    // The Business page prices another plan (168.00 USD for 12), and the listing is annual-only.
    expect(unsupported(business)).toBe(1);
    expect(unsupported(`${listing}, ${business}`)).toBe(1);
    expect(unsupported(listing)).toBe(1);
  });
});
