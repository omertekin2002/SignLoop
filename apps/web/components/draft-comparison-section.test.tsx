import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DraftComparePicker,
  DraftComparisonSection,
  EARLIER_DRAFT_UNAVAILABLE,
  LINKED_DRAFT_LABEL,
  NOT_A_REDLINE,
} from "@/components/draft-comparison-section";
import type {
  DraftComparison,
  FindingSide,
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
    ...extra,
  };
}

function side(contractId: string, extra: Partial<DraftComparison["earlier"]> = {}) {
  return {
    contractId,
    analysisId: `analysis-${contractId.slice(0, 4)}`,
    analysisCreatedAt: "2026-11-20T10:00:00.000Z",
    sourceRevision: `sha256:${contractId.slice(0, 8)}`,
    coverageGaps: [],
    stale: false,
    ...extra,
  };
}

/** A comparison with no differences at all. */
function emptyComparison(extra: Partial<DraftComparison> = {}): DraftComparison {
  return {
    earlier: side(EARLIER_ID),
    later: side(LATER_ID),
    revisionsDiffer: true,
    partial: false,
    facts: [],
    findings: { paired: [], textRemoved: [], notReflagged: [], new: [], ambiguous: [] },
    questions: { unchanged: [], new: [], noLongerAsked: [] },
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
  const user = userEvent.setup();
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
    const user = userEvent.setup();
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
    const user = userEvent.setup();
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
