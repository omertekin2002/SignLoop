import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CARRY_AMBIGUOUS,
  CARRY_CONFLICT,
  CARRY_NEEDS_ANALYSIS,
  DraftComparePicker,
  DraftComparisonCard,
  DraftComparisonSection,
  DraftComparisonView,
  EARLIER_DRAFT_UNAVAILABLE,
  LINKED_DRAFT_LABEL,
  NOT_A_REDLINE,
  useBriefComparison,
} from "@/components/draft-comparison-section";
import type {
  AttributionMove,
  ComparedDecision,
  DraftComparison,
  DraftComparisonQuestions,
  FindingSide,
  QuestionSide,
  UnclearSide,
} from "@/lib/draft-comparison";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  apiClient: { get: mocks.get },
}));
vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    className,
  }: {
    children: ReactNode;
    href: string;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

const LATER_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const EARLIER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "22222222-3333-4444-8555-666666666666";

function finding(number: number, type: string, extra: Partial<FindingSide> = {}): FindingSide {
  return {
    number,
    type,
    severity: 6,
    explanation: `About ${type.toLowerCase()}.`,
    quotation: null,
    itemKey: null,
    decision: null,
    ...extra,
  };
}

function question(text: string, extra: Partial<QuestionSide> = {}): QuestionSide {
  return { text, itemKey: null, decision: null, ...extra };
}

/** The per-item shape of `questions`, with no keys or decisions. */
function questionItemsOf(questions: DraftComparisonQuestions): DraftComparison["questionItems"] {
  return {
    unchanged: questions.unchanged.map((text) => ({
      earlier: question(text),
      later: question(text),
    })),
    new: questions.new.map((text) => question(text)),
    noLongerAsked: questions.noLongerAsked.map((text) => question(text)),
  };
}

function unclearItem(
  kind: UnclearSide["kind"],
  value: string,
  quotation: string,
  extra: Partial<UnclearSide> = {},
): UnclearSide {
  return { kind, value, quotation, itemKey: null, decision: null, ...extra };
}

function side(contractId: string, extra: Partial<DraftComparison["earlier"]> = {}) {
  return {
    contractId,
    analysisId: `analysis-${contractId.slice(0, 4)}`,
    analysisCreatedAt: "2026-11-20T10:00:00.000Z",
    sourceRevision: `sha256:${contractId.slice(0, 8)}`,
    coverageGaps: [],
    stale: false,
    canCarryDecisions: true,
    ...extra,
  };
}

/** A comparison with no differences at all; `questionItems` follows `questions` unless given. */
function emptyComparison(extra: Partial<DraftComparison> = {}): DraftComparison {
  const questions = extra.questions ?? { unchanged: [], new: [], noLongerAsked: [] };
  return {
    earlier: side(EARLIER_ID),
    later: side(LATER_ID),
    revisionsDiffer: true,
    partial: false,
    facts: [],
    findings: { paired: [], textRemoved: [], notReflagged: [], new: [], ambiguous: [] },
    questions,
    questionItems: questionItemsOf(questions),
    unclear: { paired: [], textRemoved: [], noLongerUnclear: [], new: [] },
    attributionMoves: [],
    ...extra,
  };
}

/** One item in every bucket. */
const FULL: DraftComparison = emptyComparison({
  facts: [
    {
      kind: "payment",
      status: "changed",
      before: { value: { amount: "£10", frequency: "Monthly" }, quotation: "pay £10 per month" },
      after: { value: { amount: "£100", frequency: "Monthly" }, quotation: "pay £100 per month" },
    },
    {
      kind: "fee",
      status: "added",
      before: null,
      after: { value: { text: "Setup fee of £30" }, quotation: null },
    },
    {
      kind: "penalty",
      status: "removed",
      before: { value: { text: "Early exit fee of £200" }, quotation: null },
      after: null,
    },
    {
      kind: "notice",
      status: "wordingChanged",
      before: { value: { days: 30, text: null }, quotation: "30 days' notice" },
      after: { value: { days: 30, text: null }, quotation: "thirty days' notice" },
    },
    {
      kind: "term",
      status: "unchanged",
      before: { value: { start: null, end: null, minimumTerm: "12 months" }, quotation: null },
      after: { value: { start: null, end: null, minimumTerm: "12 months" }, quotation: null },
    },
  ],
  findings: {
    paired: [
      {
        status: "changed",
        earlier: finding(2, "Auto-renewal", { severity: 8, explanation: "Renews for 3 years." }),
        later: finding(1, "Auto-renewal", { severity: 3, explanation: "Renews for 1 year." }),
      },
      {
        status: "unchanged",
        earlier: finding(5, "Governing law"),
        later: finding(4, "Governing law"),
      },
    ],
    textRemoved: [
      finding(1, "Unlimited liability", {
        severity: 9,
        quotation: "liability is unlimited",
      }),
    ],
    notReflagged: [finding(3, "Exclusivity", { quotation: "no other supplier" })],
    new: [finding(2, "Late fees")],
    ambiguous: [
      {
        type: "Termination",
        earlier: [finding(4, "Termination")],
        later: [finding(3, "Termination"), finding(5, "Termination")],
      },
    ],
  },
  questions: {
    unchanged: ["Who owns the work product?"],
    new: ["Can the setup fee be waived?"],
    noLongerAsked: ["Can liability be capped?"],
  },
});

function serve({
  comparison = FULL,
  compareError,
  earlierTitle = "Lease v1",
}: {
  comparison?: DraftComparison;
  compareError?: unknown;
  earlierTitle?: string;
} = {}) {
  mocks.get.mockImplementation(async (url: string) => {
    const { pathname, searchParams } = new URL(url, "https://app.test");
    if (pathname === `/contracts/${LATER_ID}/compare`) {
      expect(searchParams.get("earlier")).toBe(EARLIER_ID);
      if (compareError) throw compareError;
      return { data: comparison };
    }
    if (pathname === `/contracts/${EARLIER_ID}`) {
      return { data: { title: earlierTitle, analyses: [] } };
    }
    throw new Error(`unexpected ${url}`);
  });
}

function renderSection(onUnavailable = vi.fn(), onStop = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup({ delay: null });
  render(
    <QueryClientProvider client={client}>
      <DraftComparisonSection
        contractId={LATER_ID}
        contractTitle="Lease v2"
        earlierId={EARLIER_ID}
        onStop={onStop}
        onUnavailable={onUnavailable}
      />
    </QueryClientProvider>,
  );
  return { user, onUnavailable, onStop };
}

const section = () => screen.getByRole("region", { name: /^Changes since/ });
const group = (name: RegExp) => within(section()).getByRole("region", { name });

beforeEach(() => {
  vi.clearAllMocks();
});

describe("DraftComparisonSection", () => {
  it("names the earlier draft and says it compares stored analyses, not a redline", async () => {
    serve();
    renderSection();

    expect(
      await screen.findByRole("region", { name: "Changes since Lease v1" }),
    ).toBeInTheDocument();
    expect(within(section()).getByText(NOT_A_REDLINE)).toBeInTheDocument();
    await within(section()).findByText("Late fees");
  });

  it("puts each finding bucket under its own label", async () => {
    serve();
    renderSection();
    await screen.findByText("Late fees");

    const removed = group(/^Quotation removed from the text/);
    expect(within(removed).getByText("Unlimited liability")).toBeInTheDocument();
    expect(within(removed).getByText("“liability is unlimited”")).toBeInTheDocument();
    expect(within(removed).getByText("Severity 9/10")).toBeInTheDocument();

    const notReflagged = group(/^Not flagged this time/);
    expect(within(notReflagged).getByText("Exclusivity")).toBeInTheDocument();
    expect(notReflagged).toHaveTextContent("isn't evidence of a fix");

    expect(within(group(/^New in this draft/)).getByText("Late fees")).toBeInTheDocument();

    const changed = group(/^Changed \(1\)/);
    expect(within(changed).getByText("Renews for 3 years.")).toBeInTheDocument();
    expect(within(changed).getByText("Renews for 1 year.")).toBeInTheDocument();
    expect(within(changed).getByText("Severity 8/10")).toBeInTheDocument();
    expect(within(changed).getByText("Severity 3/10")).toBeInTheDocument();

    const ambiguous = group(/^Couldn't be matched/);
    expect(within(ambiguous).getAllByText("Termination")).toHaveLength(4);

    // Unchanged findings are only a count until opened.
    expect(within(section()).queryByText("Governing law")).not.toBeInTheDocument();
  });

  it("never lists a finding that wasn't flagged again under a fixed or removed label", async () => {
    serve();
    renderSection();
    await screen.findByText("Late fees");

    expect(within(group(/^Quotation removed from the text/)).queryByText("Exclusivity")).toBeNull();
    const headings = within(section()).getAllByRole("heading").map((h) => h.textContent ?? "");
    expect(headings.some((heading) => /fixed|resolved/i.test(heading))).toBe(false);
    // The only finding headed "removed" is the one whose quotation left the text.
    const exclusivity = within(section()).getByText("Exclusivity");
    expect(exclusivity.closest("section")).toBe(group(/^Not flagged this time/));
  });

  it("shows each cited fact's before and after values, with reworded clauses labelled", async () => {
    serve();
    const { user } = renderSection();
    await screen.findByText("Late fees");

    const changed = group(/^Changed value/);
    expect(changed).toHaveTextContent("Payment");
    expect(changed).toHaveTextContent("£10 · Monthly");
    expect(changed).toHaveTextContent("£100 · Monthly");

    const added = group(/^Only in this draft's analysis/);
    expect(added).toHaveTextContent("Setup fee of £30");
    expect(added).toHaveTextContent("Not stated");

    expect(group(/^Only in the earlier draft's analysis/)).toHaveTextContent(
      "Early exit fee of £200",
    );

    const reworded = group(/^Same value, reworded clause/);
    expect(reworded).toHaveTextContent("Notice period");
    expect(reworded).toHaveTextContent("“30 days' notice”");
    expect(reworded).toHaveTextContent("“thirty days' notice”");

    await user.click(within(section()).getByRole("button", { name: "1 unchanged fact" }));
    expect(within(section()).getByText("Term: Minimum term 12 months")).toBeInTheDocument();
  });

  it("lists new and no-longer-asked questions, with unchanged ones collapsed", async () => {
    serve();
    const { user } = renderSection();
    await screen.findByText("Late fees");

    expect(group(/^New questions/)).toHaveTextContent("Can the setup fee be waived?");
    expect(group(/^No longer asked/)).toHaveTextContent("Can liability be capped?");
    expect(within(section()).queryByText("Who owns the work product?")).toBeNull();
    await user.click(within(section()).getByRole("button", { name: "1 unchanged question" }));
    expect(within(section()).getByText("Who owns the work product?")).toBeInTheDocument();
  });

  it("puts the partial notice, coverage gaps and a stale side before any change list", async () => {
    serve({
      comparison: {
        ...FULL,
        partial: true,
        earlier: side(EARLIER_ID, {
          stale: true,
          coverageGaps: [{ label: "Text extraction", text: "Page 3 could not be read." }],
        }),
        later: side(LATER_ID, {
          coverageGaps: [{ label: "Analysis coverage", text: "Sections 17 to 20 were not analysed." }],
        }),
      },
    });
    renderSection();
    await screen.findByText("Late fees");

    const partial = within(section()).getByText("Partial comparison");
    const stale = within(section()).getByText(
      "Lease v1's analysis is out of date. Re-run its analysis before relying on this comparison.",
    );
    const earlierGap = within(section()).getByText("Page 3 could not be read.");
    const laterGap = within(section()).getByText("Sections 17 to 20 were not analysed.");
    expect(within(section()).getByText("Lease v1 · Text extraction")).toBeInTheDocument();
    expect(within(section()).getByText("Lease v2 · Analysis coverage")).toBeInTheDocument();
    expect(within(section()).getByRole("link", { name: "Open Lease v1" })).toHaveAttribute(
      "href",
      `/contracts/${EARLIER_ID}`,
    );

    const firstList = within(section()).getByRole("heading", { name: "Findings" });
    for (const notice of [partial, stale, earlierGap, laterGap]) {
      expect(
        notice.compareDocumentPosition(firstList) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("marks a stale later side by this contract's title", async () => {
    serve({
      comparison: { ...FULL, partial: true, later: side(LATER_ID, { stale: true }) },
    });
    renderSection();

    expect(
      await screen.findByText(
        "Lease v2's analysis is out of date. Re-run its analysis before relying on this comparison.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Lease v2" })).toHaveAttribute(
      "href",
      `/contracts/${LATER_ID}`,
    );
  });

  it("says when both analyses read the same text", async () => {
    serve({ comparison: { ...FULL, revisionsDiffer: false } });
    renderSection();
    expect(await screen.findByText("Both analyses read the same text.")).toBeInTheDocument();
  });

  it("says there are no differences between the analyses and still shows collapsed unchanged counts", async () => {
    serve({
      comparison: emptyComparison({
        partial: true,
        later: side(LATER_ID, { sourceRevision: null }),
        facts: [
          {
            kind: "term",
            status: "unchanged",
            before: { value: { start: null, end: null, minimumTerm: "12 months" }, quotation: null },
            after: { value: { start: null, end: null, minimumTerm: "12 months" }, quotation: null },
          },
        ],
        findings: {
          paired: [{ status: "unchanged", earlier: finding(1, "Liability"), later: finding(1, "Liability") }],
          textRemoved: [],
          notReflagged: [],
          new: [],
          ambiguous: [],
        },
        questions: { unchanged: ["Who signs?"], new: [], noLongerAsked: [] },
      }),
    });
    const { user } = renderSection();

    expect(
      await screen.findByText("No differences between the two analyses."),
    ).toBeInTheDocument();
    // The "not a redline" note is under the title and again with the empty result.
    expect(within(section()).getAllByText(NOT_A_REDLINE)).toHaveLength(2);
    expect(within(section()).getByText("Partial comparison")).toBeInTheDocument();
    expect(section()).not.toHaveTextContent(/nothing else/i);
    expect(within(section()).queryByRole("heading", { name: "Findings" })).toBeNull();

    await user.click(within(section()).getByRole("button", { name: "1 unchanged finding" }));
    expect(within(section()).getByText("Liability")).toBeInTheDocument();
    await user.click(within(section()).getByRole("button", { name: "1 unchanged fact" }));
    expect(within(section()).getByText("Term: Minimum term 12 months")).toBeInTheDocument();
    await user.click(within(section()).getByRole("button", { name: "1 unchanged question" }));
    expect(within(section()).getByText("Who signs?")).toBeInTheDocument();
  });

  it("shows Unclear items still Unclear on both drafts as unchanged, behind a toggle", async () => {
    const item = unclearItem("obligation", "Keep the locker tidy", "Lockers must be kept tidy.");
    serve({
      comparison: emptyComparison({
        unclear: { paired: [{ earlier: item, later: item }], textRemoved: [], noLongerUnclear: [], new: [] },
      }),
    });
    const { user } = renderSection();

    expect(
      await screen.findByText("No differences between the two analyses."),
    ).toBeInTheDocument();
    await user.click(
      within(section()).getByRole("button", { name: "1 item still Unclear on both drafts" }),
    );
    expect(within(section()).getByText("Obligation: Keep the locker tidy")).toBeInTheDocument();
  });

  it("tolerates a response from before Unclear items were compared", async () => {
    const { unclear: _unclear, ...withoutUnclear } = FULL;
    serve({ comparison: withoutUnclear as DraftComparison });
    renderSection();

    await screen.findByText("Late fees");
    expect(
      within(section()).queryByRole("heading", { name: "Unclear who owes, pays or holds this" }),
    ).toBeNull();
  });

  it("lists items whose party moved after the facts, open, with both labels and quotations", async () => {
    const moves: AttributionMove[] = [
      {
        kind: "obligation",
        move: "toOtherParty",
        earlier: { text: "Keep the locker tidy", quotation: "The Member keeps lockers tidy.", reading: { owed_by: "The Member" } },
        later: { text: "Keep the locker tidy", quotation: "The Club keeps lockers tidy.", reading: { owed_by: "The Club" } },
      },
      {
        kind: "exit-right",
        move: "toUnclear",
        earlier: { text: "End it on a month's notice", quotation: "Either party may end it.", reading: { held_by: "either" } },
        later: { text: "End it on a month's notice", quotation: "It may be ended.", reading: { held_by: null } },
      },
    ];
    serve({ comparison: emptyComparison({ attributionMoves: moves }) });
    renderSection();

    const heading = await within(section()).findByRole("heading", {
      name: "Who owes, pays or holds this changed",
    });
    expect(screen.queryByText("No differences between the two analyses.")).toBeNull();
    const region = within(section()).getByRole("region", { name: "Who owes, pays or holds this changed" });
    expect(region).toContainElement(heading);
    expect(
      within(region).getByText(
        "Who owes, pays or holds each item is each analysis's reading of its quoted clause; check both quotations.",
      ),
    ).toBeInTheDocument();
    const items = within(region).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Obligation: Keep the locker tidy");
    expect(items[0]).toHaveTextContent("Earlier draftOwed by The Member“The Member keeps lockers tidy.”");
    expect(items[0]).toHaveTextContent("This draftOwed by The Club“The Club keeps lockers tidy.”");
    expect(items[1]).toHaveTextContent("Exit right: End it on a month's notice");
    expect(items[1]).toHaveTextContent("Earlier draftEither party“Either party may end it.”");
    expect(items[1]).toHaveTextContent("This draftUnclear who holds this right“It may be ended.”");
    expect(region).not.toHaveTextContent(/\byou\b|resolved|better|worse/i);
    // After the cited facts, before the questions.
    const headings = within(section())
      .getAllByRole("heading", { level: 3 })
      .map((element) => element.textContent);
    expect(headings.indexOf("Who owes, pays or holds this changed")).toBe(
      headings.indexOf("Cited facts") + 1,
    );
    expect(headings.indexOf("Questions to ask")).toBe(headings.indexOf("Cited facts") + 2);
  });

  it("leaves out the moved-party section when nothing moved, or for a response from before it existed", async () => {
    const { attributionMoves: _moves, ...older } = FULL;
    serve({ comparison: older as DraftComparison });
    renderSection();

    await screen.findByText("Late fees");
    expect(
      within(section()).queryByRole("heading", { name: "Who owes, pays or holds this changed" }),
    ).toBeNull();
  });

  it("reports an earlier draft that is gone (404) and asks for another", async () => {
    serve({ compareError: Object.assign(new Error("Not found"), { response: { status: 404 } }) });
    const { onUnavailable } = renderSection();

    expect(await screen.findByRole("alert")).toHaveTextContent(EARLIER_DRAFT_UNAVAILABLE);
    await waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
  });

  it("offers a retry for any other error, without giving up on the draft", async () => {
    serve({ compareError: Object.assign(new Error("Boom"), { response: { status: 500 } }) });
    const { onUnavailable, user } = renderSection();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The comparison could not be loaded.",
    );
    expect(onUnavailable).not.toHaveBeenCalled();
    serve();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Late fees")).toBeInTheDocument();
  });

  it("marks retained results as outdated and offers a retry when a background refetch fails", async () => {
    serve();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup({ delay: null });
    render(
      <QueryClientProvider client={client}>
        <DraftComparisonSection
          contractId={LATER_ID}
          contractTitle="Lease v2"
          earlierId={EARLIER_ID}
          onStop={vi.fn()}
          onUnavailable={vi.fn()}
        />
      </QueryClientProvider>,
    );
    await screen.findByText("Late fees");

    serve({ compareError: Object.assign(new Error("Boom"), { response: { status: 500 } }) });
    await client.refetchQueries({ queryKey: ["contract", LATER_ID, "compare", EARLIER_ID] });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The comparison could not be refreshed, so the results below may be out of date.",
    );
    expect(screen.getByText("Late fees")).toBeInTheDocument();

    serve();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByText("Late fees")).toBeInTheDocument();
  });

  it("asks again on mount, even within the app's freshness window, since the earlier draft may have changed elsewhere", async () => {
    // As the app's own client: fetched data counts as fresh for 60 seconds.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    client.setQueryData(["contract", LATER_ID, "compare", EARLIER_ID], FULL);
    client.setQueryData(["contract", EARLIER_ID], { title: "Lease v1" });
    // Since that answer, the earlier draft was deleted.
    serve({ compareError: Object.assign(new Error("Not found"), { response: { status: 404 } }) });
    const onUnavailable = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <DraftComparisonSection
          contractId={LATER_ID}
          contractTitle="Lease v2"
          earlierId={EARLIER_ID}
          onStop={vi.fn()}
          onUnavailable={onUnavailable}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(onUnavailable).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert")).toHaveTextContent(EARLIER_DRAFT_UNAVAILABLE);
  });

  it("stops comparing from its header", async () => {
    serve();
    const { user, onStop } = renderSection();
    await user.click(await screen.findByRole("button", { name: "Stop comparing" }));
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe("DraftComparisonSection decisions", () => {
  const ANALYSIS_LATER = side(LATER_ID).analysisId;
  const DECISIONS_URL = `/api/contracts/${LATER_ID}/decisions`;
  const decision = (state: ComparedDecision["state"], reason: string): ComparedDecision => ({
    id: `decision-${reason.length}`,
    state,
    reason,
    updatedAt: "2026-11-21T10:00:00.000Z",
  });
  const RENEWAL_KEY = "v1:finding:00000000000000a2";
  const QUESTION_KEY = "v1:question:00000000000000b1";

  /** An item in every decision case. */
  function decided(
    overrides: { renewalLater?: Partial<FindingSide>; later?: Partial<DraftComparison["later"]> } = {},
  ): DraftComparison {
    const questions = {
      unchanged: ["Who owns the work product?"],
      new: ["Can the setup fee be waived?"],
      noLongerAsked: ["Can liability be capped?"],
    };
    return emptyComparison({
      later: side(LATER_ID, overrides.later),
      findings: {
        paired: [
          {
            status: "changed",
            earlier: finding(2, "Auto-renewal", {
              itemKey: "v1:finding:00000000000000a1",
              decision: decision("open", "Ask them to drop the renewal."),
            }),
            later: finding(1, "Auto-renewal", { itemKey: RENEWAL_KEY, ...overrides.renewalLater }),
          },
          {
            status: "unchanged",
            earlier: finding(3, "Liability cap", {
              itemKey: "v1:finding:00000000000000c1",
              decision: decision("resolved", "They agreed to cap liability."),
            }),
            later: finding(2, "Liability cap", {
              itemKey: "v1:finding:00000000000000c2",
              decision: decision("accepted", "Capped at fees paid, fine."),
            }),
          },
          {
            status: "unchanged",
            earlier: finding(4, "Governing law", {
              itemKey: "v1:finding:00000000000000d1",
              decision: decision("accepted", "English law is fine."),
            }),
            later: finding(3, "Governing law", { itemKey: null }),
          },
          {
            status: "unchanged",
            earlier: finding(5, "Payment terms", { itemKey: "v1:finding:00000000000000e1" }),
            later: finding(4, "Payment terms", { itemKey: "v1:finding:00000000000000e2" }),
          },
        ],
        textRemoved: [
          finding(1, "Unlimited liability", {
            quotation: "liability is unlimited",
            decision: decision("open", "Push back on unlimited liability."),
          }),
        ],
        notReflagged: [
          finding(6, "Exclusivity", {
            quotation: "no other supplier",
            decision: decision("resolved", "Exclusivity limited to one region."),
          }),
        ],
        new: [finding(5, "Late fees")],
        ambiguous: [],
      },
      questions,
      questionItems: {
        unchanged: [
          {
            earlier: question("Who owns the work product?", {
              itemKey: "v1:question:00000000000000b0",
              decision: decision("accepted", "We keep the work product."),
            }),
            later: question("Who owns the work product?", { itemKey: QUESTION_KEY }),
          },
        ],
        new: [question("Can the setup fee be waived?")],
        noLongerAsked: [
          question("Can liability be capped?", {
            itemKey: "v1:question:00000000000000f0",
            decision: decision("open", "Still waiting on the cap answer."),
          }),
        ],
      },
    });
  }

  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  function renderWithClient() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The "Before you sign" card's decisions list for this contract, already loaded.
    client.setQueryData(["clarify-decisions", LATER_ID], []);
    const user = userEvent.setup({ delay: null });
    render(
      <QueryClientProvider client={client}>
        <DraftComparisonSection
          contractId={LATER_ID}
          contractTitle="Lease v2"
          earlierId={EARLIER_ID}
          onStop={vi.fn()}
          onUnavailable={vi.fn()}
        />
      </QueryClientProvider>,
    );
    return { client, user };
  }

  const carryButtons = () =>
    within(section()).queryAllByRole("button", { name: /^Carry to this draft/ });
  const compareCalls = () =>
    mocks.get.mock.calls.filter(([url]) => String(url).startsWith(`/contracts/${LATER_ID}/compare`))
      .length;

  it("offers Carry to this draft only on paired items with an earlier decision, a key and no decision here", async () => {
    serve({ comparison: decided() });
    renderWithClient();
    await screen.findByText("Late fees");

    expect(carryButtons().map((button) => button.textContent)).toEqual([
      "Carry to this draft for finding: Auto-renewal",
      "Carry to this draft for question: Who owns the work product?",
    ]);
    // Unchanged items holding decisions are listed without opening their toggles.
    const changed = group(/^Changed \(1\)/);
    expect(changed).toHaveTextContent("Your decision on the earlier draft:");
    expect(changed).toHaveTextContent("Still open");
    expect(changed).toHaveTextContent("Ask them to drop the renewal.");
    expect(within(section()).getByText("They agreed to cap liability.")).toBeInTheDocument();
    expect(within(section()).getByText("Decided on this draft:")).toBeInTheDocument();
    expect(within(section()).getByText("Capped at fees paid, fine.")).toBeInTheDocument();
    expect(within(section()).getByText("English law is fine.")).toBeInTheDocument();
    expect(within(section()).getByText(CARRY_AMBIGUOUS)).toBeInTheDocument();
    expect(within(section()).getByText("We keep the work product.")).toBeInTheDocument();
    expect(within(section()).queryByRole("button", { name: /carry all/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows earlier decisions read-only on removed, not-flagged and no-longer-asked items, never as fixed", async () => {
    serve({ comparison: decided() });
    renderWithClient();
    await screen.findByText("Late fees");

    for (const [name, reason] of [
      [/^Quotation removed from the text/, "Push back on unlimited liability."],
      [/^Not flagged this time/, "Exclusivity limited to one region."],
      [/^No longer asked/, "Still waiting on the cap answer."],
    ] as const) {
      const region = group(name);
      expect(region).toHaveTextContent("Your decision on the earlier draft:");
      expect(within(region).getByText(reason)).toBeInTheDocument();
      expect(within(region).queryByRole("button")).toBeNull();
      expect(region).not.toHaveTextContent(/fixed/i);
    }
    expect(group(/^Not flagged this time/)).toHaveTextContent("isn't evidence of a fix");
  });

  it("says why nothing can be carried while this draft's analysis is stale or unsourced", async () => {
    serve({ comparison: decided({ later: { stale: true, canCarryDecisions: false } }) });
    renderWithClient();
    await screen.findByText("Late fees");

    expect(carryButtons()).toHaveLength(0);
    // Auto-renewal, Governing law and the unchanged question; Liability cap is decided here already.
    expect(within(section()).getAllByText(CARRY_NEEDS_ANALYSIS)).toHaveLength(3);
    expect(within(section()).getByText("Ask them to drop the renewal.")).toBeInTheDocument();
  });

  it("renders no carry control and no contract link when read-only, even with decisions and stale sides", async () => {
    const onStop = vi.fn();
    const user = userEvent.setup({ delay: null });
    // No QueryClientProvider and no fetch: the read-only view needs neither.
    render(
      <DraftComparisonCard earlierTitle="Lease v1" onStop={onStop}>
        <DraftComparisonView
          comparison={{
            ...decided(),
            earlier: side(EARLIER_ID, { stale: true }),
            later: side(LATER_ID, { stale: true, canCarryDecisions: false }),
          }}
          titles={{ earlier: "Lease v1", later: "Lease v2" }}
          readOnly
        />
      </DraftComparisonCard>,
    );

    expect(section()).toHaveAttribute("id", "compare");
    expect(within(section()).getByText("Late fees")).toBeInTheDocument();
    // Both stale notes, without their "Open ‹title›" links.
    expect(within(section()).getAllByText(/analysis is out of date/)).toHaveLength(2);
    expect(carryButtons()).toHaveLength(0);
    expect(within(section()).queryByText(CARRY_NEEDS_ANALYSIS)).toBeNull();
    expect(within(section()).queryByText("Decided on this draft:")).toBeNull();
    expect(within(section()).queryAllByRole("link")).toEqual([]);
    // Without focusOnMount the heading is not a focus target, as on the contract page.
    expect(within(section()).getByRole("heading", { level: 2 })).not.toHaveAttribute("tabindex");

    await user.click(within(section()).getByRole("button", { name: "Stop comparing" }));
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("saves exactly the earlier decision on this draft's item, then shows it as decided here", async () => {
    serve({ comparison: decided() });
    const { client, user } = renderWithClient();
    await screen.findByText("Late fees");
    const before = compareCalls();
    fetchMock.mockResolvedValueOnce(json({ id: "saved" }));
    // After the save, the comparison finds the carried decision on this draft's item.
    serve({
      comparison: decided({
        renewalLater: { decision: decision("open", "Ask them to drop the renewal.") },
      }),
    });

    await user.click(carryButtons()[0]!);

    await waitFor(() => expect(carryButtons()).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(DECISIONS_URL);
    expect(init).toMatchObject({ method: "PUT" });
    expect(JSON.parse(init.body)).toEqual({
      analysisId: ANALYSIS_LATER,
      itemKey: RENEWAL_KEY,
      state: "open",
      reason: "Ask them to drop the renewal.",
      itemLabel: "Finding: Auto-renewal",
      expectedUpdatedAt: null,
      requireLatestAnalysis: true,
    });
    const changed = group(/^Changed \(1\)/);
    expect(changed).toHaveTextContent("Decided on this draft:");
    expect(compareCalls()).toBeGreaterThan(before);
    // The "Before you sign" card's list refetches, so it shows the decision on its item.
    expect(client.getQueryState(["clarify-decisions", LATER_ID])?.isInvalidated).toBe(true);
    expect(within(section()).queryByRole("alert")).toBeNull();
    // Nothing but the one decision save: no chat or analysis request.
    expect(fetchMock.mock.calls.map(([each]) => each)).toEqual([DECISIONS_URL]);
  });

  it("shows a carried decision at once from the save's answer, and puts it in the checklist's list", async () => {
    serve({ comparison: decided() });
    const { client, user } = renderWithClient();
    await screen.findByText("Late fees");
    const stored = {
      id: "carried-1",
      contractId: LATER_ID,
      analysisId: ANALYSIS_LATER,
      itemKey: RENEWAL_KEY,
      sourceRevision: `sha256:${"c".repeat(64)}`,
      state: "open",
      reason: "Ask them to drop the renewal.",
      itemLabel: "Finding: Auto-renewal",
      createdAt: "2026-11-22T10:00:00.000Z",
      updatedAt: "2026-11-22T10:00:00.000Z",
    };
    fetchMock.mockResolvedValueOnce(json(stored));
    // The comparison's refresh never answers: the carried decision shows without it.
    const before = compareCalls();
    mocks.get.mockImplementation((url: string) =>
      String(url).startsWith(`/contracts/${LATER_ID}/compare`)
        ? new Promise(() => {})
        : Promise.reject(new Error(`unexpected ${url}`)),
    );

    await user.click(carryButtons()[0]!);

    await waitFor(() => expect(carryButtons()).toHaveLength(1));
    const changed = group(/^Changed \(1\)/);
    expect(changed).toHaveTextContent("Decided on this draft:");
    expect(client.getQueryData(["clarify-decisions", LATER_ID])).toEqual([stored]);
    // Written from the answer, so the checklist's list is not read again; the comparison is.
    expect(client.getQueryState(["clarify-decisions", LATER_ID])?.isInvalidated).toBe(false);
    await waitFor(() => expect(compareCalls()).toBeGreaterThan(before));
    expect(fetchMock.mock.calls.map(([each]) => each)).toEqual([DECISIONS_URL]);
  });

  it("carries an unchanged question's decision with the question as its label", async () => {
    serve({ comparison: decided() });
    const { user } = renderWithClient();
    await screen.findByText("Late fees");
    fetchMock.mockResolvedValueOnce(json({ id: "saved" }));

    await user.click(carryButtons()[1]!);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      analysisId: ANALYSIS_LATER,
      itemKey: QUESTION_KEY,
      state: "accepted",
      reason: "We keep the work product.",
      itemLabel: "Who owns the work product?",
      expectedUpdatedAt: null,
      requireLatestAnalysis: true,
    });
  });

  const UNCLEAR_KEY = "v1:unclear:exit-right:00000000000000c9";
  function withUnclear(laterKey: string | null = UNCLEAR_KEY): DraftComparison {
    return {
      ...decided(),
      unclear: {
        paired: [
          {
            earlier: unclearItem("exit-right", "Ends on transfer", "This agreement ends on transfer.", {
              itemKey: "v1:unclear:exit-right:00000000000000c8",
              decision: decision("open", "Who can end it on transfer?"),
            }),
            later: unclearItem("exit-right", "Ends on transfer", "This agreement ends on transfer.", {
              itemKey: laterKey,
            }),
          },
        ],
        textRemoved: [
          unclearItem("fee", "Locker fee of £5", "A locker fee of £5 is payable.", {
            decision: decision("accepted", "Paid at the desk, fine."),
          }),
        ],
        noLongerUnclear: [
          unclearItem("obligation", "Keep the locker tidy", "Lockers must be kept tidy.", {
            decision: decision("resolved", "The member keeps it tidy."),
          }),
        ],
        new: [unclearItem("penalty", "Late return fee", "A late return fee applies.")],
      },
    };
  }
  const unclearSection = () =>
    within(section()).getByRole("heading", { name: "Unclear who owes, pays or holds this" })
      .parentElement!;

  it("lists Unclear items after Findings, earlier decisions read-only, never as resolved or attributed", async () => {
    serve({ comparison: withUnclear() });
    renderWithClient();
    await screen.findByText("Late fees");

    const headings = within(section())
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual([
      "Findings",
      "Unclear who owes, pays or holds this",
      "Cited facts",
      "Questions to ask",
    ]);
    const unclear = unclearSection();
    const removed = within(unclear).getByRole("region", { name: /^Quotation removed from the text \(1\)/ });
    expect(removed).toHaveTextContent("Fee: Locker fee of £5");
    expect(removed).toHaveTextContent("“A locker fee of £5 is payable.”");
    expect(within(removed).getByText("Paid at the desk, fine.")).toBeInTheDocument();
    expect(within(removed).queryByRole("button")).toBeNull();
    const notListed = within(unclear).getByRole("region", { name: /^Not listed as Unclear this time \(1\)/ });
    expect(notListed).toHaveTextContent("Obligation: Keep the locker tidy");
    expect(within(notListed).getByText("The member keeps it tidy.")).toBeInTheDocument();
    expect(within(notListed).queryByRole("button")).toBeNull();
    const added = within(unclear).getByRole("region", { name: /^New in this draft \(1\)/ });
    expect(added).toHaveTextContent("Penalty: Late return fee");
    expect(added).toHaveTextContent("“A late return fee applies.”");
    // Group copy never claims the item was settled or now names a party.
    for (const region of [removed, notListed, added]) {
      expect(region.querySelector("p.text-caption")?.textContent ?? "").not.toMatch(
        /resolved|attributed|now (owed|paid|held)|fixed/i,
      );
    }
    // The pair holding a decision is listed without opening its toggle.
    expect(
      within(unclear).getByRole("button", { name: "1 item still Unclear on both drafts" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(within(unclear).getByText("Who can end it on transfer?")).toBeInTheDocument();
    expect(
      within(unclear).getByRole("button", { name: /^Carry to this draft/ }).textContent,
    ).toBe("Carry to this draft for Exit right: Ends on transfer");
  });

  it("carries an Unclear item's decision to this draft's item with the checklist's label", async () => {
    serve({ comparison: withUnclear() });
    const { user } = renderWithClient();
    await screen.findByText("Late fees");
    fetchMock.mockResolvedValueOnce(json({ id: "saved" }));

    await user.click(
      within(unclearSection()).getByRole("button", { name: /^Carry to this draft/ }),
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(DECISIONS_URL);
    expect(JSON.parse(init.body)).toEqual({
      analysisId: ANALYSIS_LATER,
      itemKey: UNCLEAR_KEY,
      state: "open",
      reason: "Who can end it on transfer?",
      itemLabel: "Exit right: Ends on transfer",
      expectedUpdatedAt: null,
      requireLatestAnalysis: true,
    });
  });

  it("offers no carry onto an Unclear item this draft lists more than once", async () => {
    serve({ comparison: withUnclear(null) });
    renderWithClient();
    await screen.findByText("Late fees");

    const unclear = unclearSection();
    expect(within(unclear).queryByRole("button", { name: /^Carry to this draft/ })).toBeNull();
    expect(within(unclear).getByText(CARRY_AMBIGUOUS)).toBeInTheDocument();
  });

  it("shows a conflict when the item was already decided here, and refetches", async () => {
    serve({ comparison: decided() });
    const { user } = renderWithClient();
    await screen.findByText("Late fees");
    const before = compareCalls();
    fetchMock.mockResolvedValueOnce(json({ error: "changed", decision: null }, 409));
    serve({
      comparison: decided({ renewalLater: { decision: decision("resolved", "Settled in another tab.") } }),
    });

    await user.click(carryButtons()[0]!);

    expect(await within(section()).findByRole("alert")).toHaveTextContent(CARRY_CONFLICT);
    expect(await within(section()).findByText("Settled in another tab.")).toBeInTheDocument();
    expect(compareCalls()).toBeGreaterThan(before);
  });

  it("shows any other failure inline and leaves the button usable", async () => {
    serve({ comparison: decided() });
    const { user } = renderWithClient();
    await screen.findByText("Late fees");
    fetchMock.mockResolvedValueOnce(json({ error: "boom" }, 500));

    await user.click(carryButtons()[0]!);

    expect(await within(section()).findByRole("alert")).toHaveTextContent(
      "The decision could not be carried. Try again.",
    );
    await waitFor(() => expect(carryButtons()[0]).toBeEnabled());
    expect(carryButtons()).toHaveLength(2);
  });

  it("disables only the item whose carry is in flight", async () => {
    serve({ comparison: decided() });
    const { user } = renderWithClient();
    await screen.findByText("Late fees");
    fetchMock.mockReturnValueOnce(new Promise(() => {}));

    await user.click(carryButtons()[0]!);

    await waitFor(() => expect(carryButtons()[0]).toBeDisabled());
    expect(carryButtons()[1]).toBeEnabled();
  });
});

describe("DraftComparePicker", () => {
  function servePicker(
    items: { id: string; title: string }[],
    details: Record<string, { title: string; analyses: { id: string }[] } | "missing"> = {},
  ) {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url, "https://app.test");
      const detailId = pathname.match(/^\/contracts\/([^/]+)$/)?.[1];
      if (detailId && details[detailId]) {
        const detail = details[detailId];
        if (detail === "missing") {
          throw Object.assign(new Error("Request failed with status code 404"), {
            response: { status: 404, data: { error: "Contract not found" } },
          });
        }
        return { data: { ...detail, createdAt: "2026-10-20T09:00:00.000Z" } };
      }
      if (pathname !== "/contracts") throw new Error(`unexpected ${url}`);
      const limit = Number(searchParams.get("limit"));
      const offset = Number(searchParams.get("offset"));
      const q = searchParams.get("q")?.toLowerCase() ?? "";
      const matching = items.filter((item) => item.title.toLowerCase().includes(q));
      return {
        data: {
          data: matching.slice(offset, offset + limit).map((item) => ({
            ...item,
            createdAt: "2026-11-01T09:00:00.000Z",
            projectTitle: null,
          })),
          total: matching.length,
          limit,
          offset,
        },
      };
    });
  }

  function renderPicker(linked?: { id: string; title: string }) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup({ delay: null });
    const onPick = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <DraftComparePicker
          contractId={LATER_ID}
          linked={linked}
          open
          onOpenChange={() => {}}
          onPick={onPick}
        />
      </QueryClientProvider>,
    );
    return { user, onPick };
  }

  it("lists the owner's other analysed contracts, never the current one", async () => {
    servePicker([
      { id: LATER_ID, title: "Lease v2" },
      { id: EARLIER_ID, title: "Lease v1" },
      { id: OTHER_ID, title: "Supplier agreement" },
    ]);
    const { user, onPick } = renderPicker();

    const list = await screen.findByRole("list", { name: "Analysed contracts" });
    const options = within(list).getAllByRole("button");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining("Lease v1"),
      expect.stringContaining("Supplier agreement"),
    ]);
    expect(within(list).queryByText("Lease v2")).toBeNull();
    const [url] = mocks.get.mock.calls[0]!;
    expect(new URL(url as string, "https://app.test").searchParams.get("status")).toBe("analyzed");

    await user.click(options[0]!);
    expect(onPick).toHaveBeenCalledWith(EARLIER_ID);
  });

  it("searches analysed contracts by title", async () => {
    servePicker([
      { id: EARLIER_ID, title: "Lease v1" },
      { id: OTHER_ID, title: "Supplier agreement" },
    ]);
    const { user } = renderPicker();
    await screen.findByText("Supplier agreement");

    await user.type(screen.getByLabelText("Search analysed contracts"), "lease");
    await waitFor(() =>
      expect(
        new URL(mocks.get.mock.calls.at(-1)![0] as string, "https://app.test").searchParams.get("q"),
      ).toBe("lease"),
    );
    expect(await screen.findByText("Lease v1")).toBeInTheDocument();
    expect(screen.queryByText("Supplier agreement")).toBeNull();
  });

  it("says when the current contract is the only analysed one", async () => {
    servePicker([{ id: LATER_ID, title: "Lease v2" }]);
    renderPicker();
    expect(
      await screen.findByText(/You have no other analysed contracts yet/),
    ).toBeInTheDocument();
  });

  it("lists the linked earlier draft first, once, and picks it only when chosen", async () => {
    servePicker(
      [
        { id: OTHER_ID, title: "Supplier agreement" },
        { id: EARLIER_ID, title: "Lease v1" },
      ],
      { [EARLIER_ID]: { title: "Lease v1", analyses: [{ id: "analysis-1" }] } },
    );
    const { user, onPick } = renderPicker({ id: EARLIER_ID, title: "Lease v1" });

    const list = await screen.findByRole("list", { name: "Analysed contracts" });
    const linked = await within(list).findByRole("button", {
      name: new RegExp(`${LINKED_DRAFT_LABEL.replace(/[()]/g, "\\$&")}.*Lease v1`),
    });
    await waitFor(() => expect(linked).toBeEnabled());
    const options = within(list).getAllByRole("button");
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining(LINKED_DRAFT_LABEL),
      expect.stringContaining("Supplier agreement"),
    ]);
    expect(within(list).getAllByText("Lease v1")).toHaveLength(1);
    expect(onPick).not.toHaveBeenCalled();

    await user.click(linked);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(EARLIER_ID);
  });

  it("shows a linked draft with no analysis disabled, as not analysed yet", async () => {
    servePicker([{ id: OTHER_ID, title: "Supplier agreement" }], {
      [EARLIER_ID]: { title: "Lease v1", analyses: [] },
    });
    const { user, onPick } = renderPicker({ id: EARLIER_ID, title: "Lease v1" });

    expect(await screen.findByText("Not analysed yet")).toBeInTheDocument();
    const linked = screen.getByRole("button", { name: /Earlier draft \(linked\)/ });
    expect(linked).toBeDisabled();
    await user.click(linked);
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Supplier agreement/ })).toBeEnabled();
  });

  it("shows only the linked draft when it is the only other one, and not-analysed", async () => {
    servePicker([{ id: LATER_ID, title: "Lease v2" }], {
      [EARLIER_ID]: { title: "Lease v1", analyses: [] },
    });
    renderPicker({ id: EARLIER_ID, title: "Lease v1" });
    expect(await screen.findByText("Not analysed yet")).toBeInTheDocument();
    expect(screen.queryByText(/You have no other analysed contracts yet/)).toBeNull();
  });

  it("leaves out a linked draft that was deleted", async () => {
    servePicker([{ id: OTHER_ID, title: "Supplier agreement" }], { [EARLIER_ID]: "missing" });
    renderPicker({ id: EARLIER_ID, title: "Lease v1" });
    await screen.findByText("Supplier agreement");
    await waitFor(() =>
      expect(screen.queryByText(LINKED_DRAFT_LABEL)).not.toBeInTheDocument(),
    );
  });

  it("hides the linked draft while a search does not match it", async () => {
    servePicker(
      [
        { id: OTHER_ID, title: "Supplier agreement" },
        { id: EARLIER_ID, title: "Lease v1" },
      ],
      { [EARLIER_ID]: { title: "Lease v1", analyses: [{ id: "analysis-1" }] } },
    );
    const { user } = renderPicker({ id: EARLIER_ID, title: "Lease v1" });
    await screen.findByText(LINKED_DRAFT_LABEL);

    await user.type(screen.getByLabelText("Search analysed contracts"), "supplier");
    await waitFor(() => expect(screen.queryByText(LINKED_DRAFT_LABEL)).toBeNull());
    expect(await screen.findByText("Supplier agreement")).toBeInTheDocument();
  });

  it("never offers the current contract as its own linked draft", async () => {
    servePicker([{ id: OTHER_ID, title: "Supplier agreement" }]);
    renderPicker({ id: LATER_ID, title: "Lease v2" });
    await screen.findByText("Supplier agreement");
    expect(screen.queryByText(LINKED_DRAFT_LABEL)).toBeNull();
    expect(screen.queryByText("Lease v2")).toBeNull();
  });
});

describe("useBriefComparison", () => {
  const compareCalls = () =>
    mocks.get.mock.calls.filter(([url]) => String(url).includes("/compare"));

  function renderBriefHook(
    props: Partial<Parameters<typeof useBriefComparison>[0]> = {},
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  ) {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook(
      (next: Partial<Parameters<typeof useBriefComparison>[0]>) =>
        useBriefComparison({
          contractId: LATER_ID,
          earlierId: EARLIER_ID,
          earlierTitle: "Lease v1 (linked)",
          analysisId: FULL.later.analysisId,
          enabled: true,
          ...next,
        }),
      { wrapper, initialProps: props },
    );
  }

  it("loads the comparison with the earlier draft, named by the title the page knows", async () => {
    serve();
    const { result } = renderBriefHook();
    expect(result.current).toEqual({ status: "loading", earlierTitle: "Lease v1 (linked)" });
    await waitFor(() => expect(result.current?.status).toBe("loaded"));
    expect(result.current).toEqual({
      status: "loaded",
      earlierTitle: "Lease v1 (linked)",
      comparison: FULL,
    });
    expect(compareCalls()).toHaveLength(1);
    // It never fetches the earlier contract's detail for a title.
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it("makes no request, and gives no comparison, without an earlier draft or for a historical analysis", () => {
    serve();
    const { result, rerender } = renderBriefHook({ earlierId: null });
    expect(result.current).toBeUndefined();
    rerender({ enabled: false });
    expect(result.current).toBeUndefined();
    rerender({ earlierId: LATER_ID });
    expect(result.current).toBeUndefined();
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("shares the section's request and its earlier title when the comparison is on screen", async () => {
    serve();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DraftComparisonSection
          contractId={LATER_ID}
          contractTitle="Lease v2"
          earlierId={EARLIER_ID}
          onStop={vi.fn()}
          onUnavailable={vi.fn()}
        />
      </QueryClientProvider>,
    );
    const { result } = renderBriefHook({ earlierTitle: null }, client);
    await waitFor(() => expect(result.current?.status).toBe("loaded"));
    await waitFor(() => expect(result.current?.earlierTitle).toBe("Lease v1"));
    expect(compareCalls()).toHaveLength(1);
  });

  it("reports a deleted or unanalysed earlier draft as unavailable, and any other failure as an error", async () => {
    serve({ compareError: Object.assign(new Error("Not found"), { response: { status: 404 } }) });
    const gone = renderBriefHook();
    await waitFor(() =>
      expect(gone.result.current).toEqual({ status: "unavailable", earlierTitle: "Lease v1 (linked)" }),
    );

    serve({ compareError: Object.assign(new Error("Boom"), { response: { status: 500 } }) });
    const failed = renderBriefHook({ earlierTitle: null });
    await waitFor(() => expect(failed.result.current).toEqual({ status: "error", earlierTitle: null }));
  });

  it("doesn't pass on a comparison of an analysis other than the one the brief describes", async () => {
    serve();
    const { result } = renderBriefHook({ analysisId: "a-newer-analysis" });
    await waitFor(() => expect(result.current?.status).toBe("error"));
  });
});
