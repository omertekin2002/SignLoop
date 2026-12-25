import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { get: mocks.get },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

import { ContractDecisionSections } from "@/components/contract-decision-sections";
import { ContractSourceProvider } from "@/components/contract-source";
import { ContractSectionDisclosureProvider } from "@/components/contract-section-disclosure";
import type { AnalysisResult } from "@/lib/schemas";

const EMPTY_LIST = "None identified in this analysis.";
const OBLIGATIONS = "Obligations in the contract";
const TERM = "Term, renewal and how it ends";
const WITHHELD_TITLE = "Regional comparisons not shown";
const CONFIRMED_DESCRIPTION =
  "Compared with typical practice in the jurisdiction you confirmed. General information, not legal advice.";
const UNCONFIRMED_DESCRIPTION =
  "Generated without a confirmed jurisdiction — treat as general information, not local law.";

type Comparison = AnalysisResult["normal_in_region"][number];

const noticeComparison: Comparison = {
  topic: "Notice period",
  jurisdiction: "England and Wales",
  typical_range: "30–90 days",
  yours: "60 days",
  label: "typical",
};

function Sections({ result, party }: { result: unknown; party?: string | null }) {
  return (
    <ContractDecisionSections
      party={party}
      contractId="11111111-2222-4333-8444-555555555555"
      // Saved reports and streamed partial results can hold values the schema would reject.
      result={result as Partial<AnalysisResult>}
      extractionWarning={null}
      riskBadge="MEDIUM"
      analyzedOn="Jan 2, 10:00"
      model={null}
      stale={false}
      partyCard={<h2>Which party are you?</h2>}
      jurisdictionCard={<h2>Jurisdiction</h2>}
    />
  );
}

function renderDetails(result: unknown) {
  return render(<Sections result={result} />);
}

/** A labelled group: the section holding the only heading with exactly this name. */
function section(heading: string, scope: HTMLElement = document.body) {
  const element = within(scope).getByRole("heading", { name: heading }).closest("section");
  if (!element) throw new Error(`No section for ${heading}`);
  return within(element);
}

/** One of the brief's groups, by its card title. */
function card(title: string) {
  return within(screen.getByRole("region", { name: title }));
}

function blankParagraphs(container: HTMLElement) {
  return Array.from(container.querySelectorAll("p")).filter(
    (paragraph) => !paragraph.textContent?.trim(),
  );
}

describe("ContractDecisionSections details", () => {
  it("renders parties, obligations, fees and the term's start and end once", () => {
    renderDetails({
      parties: ["Acme Ltd", "Jane Doe"],
      obligations: ["Pay rent monthly"],
      summary: {
        payments: { fees: ["Late fee of £25"] },
        term: { start: "2026-01-01", end: "2026-12-31" },
      },
    });

    expect(section("Parties").getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Acme Ltd",
      "Jane Doe",
    ]);
    expect(card(OBLIGATIONS).getByRole("listitem")).toHaveTextContent("Pay rent monthly");
    expect(section("Fees").getByRole("listitem")).toHaveTextContent("Late fee of £25");
    // The start and end appear once, in the Term group; the old "Term dates" box is gone.
    expect(section("Term").getByText("Starts: 2026-01-01")).toBeInTheDocument();
    expect(section("Term").getByText("Ends: 2026-12-31")).toBeInTheDocument();
    expect(card(TERM).getAllByText(/2026-01-01/)).toHaveLength(1);
    expect(card(TERM).getAllByText(/2026-12-31/)).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Term dates" })).toBeNull();
    // Only the key points and key dates are empty.
    expect(screen.getAllByText(EMPTY_LIST)).toHaveLength(2);
  });

  it("falls back for empty or non-string items and a missing term", () => {
    renderDetails({
      parties: [],
      obligations: ["", "   ", 42, null, { text: "Pay rent" }],
      summary: { payments: { fees: "Late fee" }, term: { start: null, end: "" } },
    });

    for (const group of [section("Parties"), section("Fees"), card(OBLIGATIONS)]) {
      expect(group.queryByRole("list")).not.toBeInTheDocument();
      expect(group.getByText(EMPTY_LIST)).toBeInTheDocument();
    }
    expect(section("Term").getByText("Not specified")).toBeInTheDocument();
    expect(section("Term").queryByText(/Starts:|Ends:/)).toBeNull();
  });

  it("keeps the string items of a mixed list", () => {
    renderDetails({ parties: ["Acme Ltd", 7, " ", "Jane Doe"] });

    expect(section("Parties").getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Acme Ltd",
      "Jane Doe",
    ]);
  });

  it("explains withheld regional comparisons", () => {
    renderDetails({ comparisons_withheld: true, normal_in_region: [noticeComparison] });

    const note = screen.getByRole("note");
    expect(within(note).getByText(WITHHELD_TITLE)).toBeInTheDocument();
    expect(note).toHaveTextContent(/No jurisdiction was confirmed when this analysis ran/);
    expect(screen.queryByText("Regional comparisons")).not.toBeInTheDocument();
    expect(screen.queryByText("Typical: 30–90 days")).not.toBeInTheDocument();
  });

  it("describes comparisons against a confirmed jurisdiction", () => {
    renderDetails({ comparisons_withheld: false, normal_in_region: [noticeComparison] });

    expect(screen.getByText("Regional comparisons")).toBeInTheDocument();
    const description = screen.getByText(CONFIRMED_DESCRIPTION);
    expect(description).not.toHaveClass("text-highlight");
    expect(screen.queryByText(UNCONFIRMED_DESCRIPTION)).not.toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();

    const item = section("Notice period (typical)");
    expect(item.getByText("Jurisdiction: England and Wales")).toBeInTheDocument();
    expect(item.getByText("Typical: 30–90 days")).toBeInTheDocument();
    expect(item.getByText("Your contract: 60 days")).toBeInTheDocument();
  });

  it("warns that comparisons from reports without the flag are unconfirmed", () => {
    renderDetails({
      normal_in_region: [{ ...noticeComparison, jurisdiction: null, yours: null, label: "unusual" }],
    });

    expect(screen.getByText(UNCONFIRMED_DESCRIPTION)).toHaveClass("text-highlight");
    expect(screen.queryByText(CONFIRMED_DESCRIPTION)).not.toBeInTheDocument();
    const item = section("Notice period (unusual)");
    expect(item.queryByText(/Jurisdiction:/)).not.toBeInTheDocument();
    expect(item.getByText("Your contract: Not specified")).toBeInTheDocument();
  });

  it("warns when a comparison lacks a jurisdiction even though one was confirmed", () => {
    renderDetails({
      comparisons_withheld: false,
      normal_in_region: [noticeComparison, { ...noticeComparison, topic: "Deposit", jurisdiction: "Unknown" }],
    });

    expect(screen.getByText(UNCONFIRMED_DESCRIPTION)).toBeInTheDocument();
    expect(screen.queryByText(CONFIRMED_DESCRIPTION)).not.toBeInTheDocument();
  });

  it("shows no comparison section when there are none", () => {
    renderDetails({ comparisons_withheld: false, normal_in_region: [] });

    expect(screen.queryByText("Regional comparisons")).not.toBeInTheDocument();
    expect(screen.queryByText(WITHHELD_TITLE)).not.toBeInTheDocument();
  });

  it("renders the disclaimer only when it is not blank", () => {
    const disclaimer = "This analysis is general information, not legal advice.";
    const { container, rerender } = renderDetails({ disclaimer });
    expect(screen.getByText(disclaimer)).toBeInTheDocument();

    rerender(<Sections result={{ disclaimer: "   " }} />);
    expect(screen.queryByText(disclaimer)).not.toBeInTheDocument();
    expect(blankParagraphs(container)).toHaveLength(0);

    rerender(<Sections result={{ disclaimer: 42 }} />);
    expect(blankParagraphs(container)).toHaveLength(0);
    expect(screen.queryByText("42")).not.toBeInTheDocument();
  });
});

describe("ContractDecisionSections project context used", () => {
  const PROJECT_CONTEXT = {
    documents: [
      {
        id: "brief-id",
        title: "Client brief",
        documentType: "brief",
        charactersRead: 3_000,
        charactersTotal: 41_200,
        truncated: true,
      },
      {
        id: "prior-id",
        title: "Prior agreement",
        documentType: "prior_contract",
        charactersRead: 1_234,
        charactersTotal: 1_234,
        truncated: false,
      },
    ],
    notRead: 2,
  };
  const NOTE =
    "Used as background for the analysis. SignLoop doesn't quote project documents as contract evidence.";

  it("lists each project document with how much of it the analysis read, and the background-only note", () => {
    renderDetails({ project_context: PROJECT_CONTEXT });

    const used = card("Project context used");
    expect(used.getByText(NOTE)).toBeInTheDocument();
    expect(
      used
        .getByRole("list", { name: "Project documents read" })
        .querySelectorAll("li")
        .length,
    ).toBe(2);
    expect(
      used.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual([
      "Client brief (brief) · read 3,000 of 41,200 characters",
      "Prior agreement (prior contract) · whole document, 1,234 characters",
    ]);
    expect(used.getByText("2 more documents weren't read")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Project context used" })).toHaveAttribute(
      "id",
      "project-context",
    );
  });

  it("loads collapsed behind its document count, keeping the note in view", async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <ContractSectionDisclosureProvider>
        <Sections result={{ project_context: PROJECT_CONTEXT }} />
      </ContractSectionDisclosureProvider>,
    );

    const toggle = screen.getByRole("button", { name: "Project context used: 2 documents" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(card("Project context used").getByText(NOTE)).toBeVisible();
    expect(screen.queryByRole("list", { name: "Project documents read" })).toBeNull();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("list", { name: "Project documents read" })).toBeVisible();
  });

  it("marks each document deleted from the project since, for the latest analysis only", () => {
    const change = { added: 1, removed: [{ id: "prior-id", title: "Prior agreement" }] };
    const props = {
      contractId: "11111111-2222-4333-8444-555555555555",
      result: { project_context: PROJECT_CONTEXT } as Partial<AnalysisResult>,
      extractionWarning: null,
      riskBadge: "MEDIUM",
      analyzedOn: "Jan 2, 10:00",
      model: null,
      stale: false,
      partyCard: <h2>Which party are you?</h2>,
      jurisdictionCard: <h2>Jurisdiction</h2>,
      projectContextChange: change,
    };
    const { unmount } = render(<ContractDecisionSections {...props} latest />);
    expect(
      card("Project context used").getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual([
      "Client brief (brief) · read 3,000 of 41,200 characters",
      "Prior agreement (prior contract) · whole document, 1,234 characters (deleted from the project since)",
    ]);
    unmount();

    // An earlier analysis from history is not what the change describes.
    render(<ContractDecisionSections {...props} latest={false} />);
    expect(screen.queryByText(/deleted from the project since/)).toBeNull();
  });

  it("shows no card for a contract in no project, an older analysis, or a project with nothing read", () => {
    for (const result of [
      {},
      { project_context: { documents: [], notRead: 0 } },
      { project_context: { documents: "malformed", notRead: 1 } },
    ]) {
      const { unmount } = renderDetails(result);
      expect(screen.queryByRole("region", { name: "Project context used" })).toBeNull();
      expect(screen.queryByText(NOTE)).toBeNull();
      unmount();
    }
  });
});

describe("ContractDecisionSections against your project", () => {
  const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
  const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
  const REVISION = `sha256:${"a".repeat(64)}`;
  const SOURCE = {
    contract_id: CONTRACT_ID,
    revision: REVISION,
    index_unit: "unicode-code-points" as const,
  };
  const TEXT = "2. Fees. The Client pays a monthly fee of 1,200 GBP. 5. Delivery is due on 1 June.";
  const TITLE = "Against your project";
  const NOTE =
    "SignLoop compared the contract with the parts of your project documents it read (see Project context used). It lists differences it could quote on both sides; it doesn't say which version is right, and it can't show what either document leaves out.";
  const FEE_QUOTE = "The Client pays a monthly fee of 1,200 GBP.";
  const BRIEF_QUOTE = "The budget is 1,000 GBP a month.";

  function citation(quote: string) {
    const start = TEXT.indexOf(quote);
    return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
  }

  const FEE = {
    topic: "Monthly fee",
    contract_says: "The contract sets a monthly fee of 1,200 GBP.",
    project_says: "The client brief budgets 1,000 GBP a month.",
    contract_citation: citation(FEE_QUOTE),
    project_citation: { document_id: "brief-id", title: "Client brief", quote: BRIEF_QUOTE },
  };
  const DELIVERY = {
    topic: "Delivery date",
    contract_says: "The contract sets delivery for 1 June.",
    project_says: "The proposal promises delivery in May.",
    contract_citation: citation("Delivery is due on 1 June."),
    project_citation: { document_id: "proposal-id", title: "Proposal", quote: "Delivery in May." },
  };
  // A leftover proposal: what the model sent before the server verified it.
  const PROPOSAL = {
    topic: "Revisions",
    contract_says: "One round.",
    project_says: "Two rounds.",
    contract_evidence: { quote: "one round", segment: "full" },
    project_evidence: { quote: "two rounds", document: "project-context-1" },
  };

  function renderCard(
    extra: Record<string, unknown>,
    { disclosure = false, latest = false, change = null }: {
      disclosure?: boolean;
      latest?: boolean;
      change?: { added: number; removed: { id: string; title: string }[] } | null;
    } = {},
  ) {
    const result = { source: SOURCE, ...extra } as Partial<AnalysisResult>;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const sections = (
      <ContractDecisionSections
        contractId={CONTRACT_ID}
        analysisId={ANALYSIS_ID}
        result={result}
        extractionWarning={null}
        riskBadge="MEDIUM"
        analyzedOn="Jan 2, 10:00"
        model={null}
        stale={false}
        partyCard={<h2>Which party are you?</h2>}
        jurisdictionCard={<h2>Jurisdiction</h2>}
        latest={latest}
        projectContextChange={change}
      />
    );
    return render(
      <QueryClientProvider client={queryClient}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
          {disclosure ? (
            <ContractSectionDisclosureProvider>{sections}</ContractSectionDisclosureProvider>
          ) : (
            sections
          )}
        </ContractSourceProvider>
      </QueryClientProvider>,
    );
  }

  const items = () =>
    within(screen.getByRole("list", { name: "Differences from your project" })).getAllByRole(
      "listitem",
    );

  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("shows each difference's topic, both sentences and both quotations, the project's labelled with its document", () => {
    renderCard({ project_differences: [FEE, DELIVERY], project_differences_unverified: 0 });

    const card = screen.getByRole("region", { name: TITLE });
    expect(card).toHaveAttribute("id", "project-differences");
    expect(within(card).getByText(NOTE)).toBeInTheDocument();
    const [fee, delivery] = items();
    const first = within(fee!);
    expect(first.getByRole("heading", { level: 3, name: "Monthly fee" })).toBeInTheDocument();
    expect(first.getByRole("heading", { level: 4, name: "The contract says" })).toBeInTheDocument();
    expect(first.getByText(FEE.contract_says)).toBeInTheDocument();
    expect(first.getByText(`“${FEE_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(first.getByRole("heading", { level: 4, name: "Your project says" })).toBeInTheDocument();
    expect(first.getByText(FEE.project_says)).toBeInTheDocument();
    const projectQuote = first.getByText(`“${BRIEF_QUOTE}”`);
    expect(projectQuote.tagName).toBe("BLOCKQUOTE");
    // The project quotation is labelled with its document, inside its own figure.
    expect(first.getByRole("figure", { name: "From your project: Client brief" })).toContainElement(
      projectQuote,
    );
    expect(within(delivery!).getByRole("figure", { name: "From your project: Proposal" })).toBeInTheDocument();
    // One "View in contract" per difference, and nothing opens the project quotation.
    expect(first.getAllByRole("button")).toHaveLength(1);
    expect(first.getByRole("button", { name: /^View in contract/ })).toBeInTheDocument();
    expect(within(projectQuote.closest("figure")!).queryByRole("button")).toBeNull();
    expect(screen.queryByText(/more possible difference/)).toBeNull();
    expect(screen.queryByText(/found no differences/)).toBeNull();
  });

  it("opens the contract's quotation in the source viewer from View in contract", async () => {
    mocks.get.mockResolvedValue({
      data: {
        contractId: CONTRACT_ID,
        revision: REVISION,
        text: TEXT,
        offset: 0,
        totalCharacters: TEXT.length,
        nextOffset: null,
        previousOffset: null,
        extractionWarning: null,
        highlight: citation("Delivery is due on 1 June."),
      },
    });
    renderCard({ project_differences: [PROPOSAL, FEE, DELIVERY] });

    await userEvent.setup({ delay: null }).click(
      within(items()[1]!).getByRole("button", { name: /^View in contract/ }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent("Delivery is due on 1 June.");
    // Named by its index in the stored list, past the skipped proposal.
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: { offset: 0, revision: REVISION, analysisId: ANALYSIS_ID, flag: "project-difference-2" },
      }),
    );
  });

  it("skips malformed entries without breaking the page, and leaves them out of the count", () => {
    renderCard(
      {
        project_differences: [
          PROPOSAL,
          { ...FEE, contract_citation: null },
          { ...FEE, project_citation: null },
          "Monthly fee",
          null,
          DELIVERY,
        ],
      },
      { disclosure: true },
    );
    expect(screen.getByRole("button", { name: `${TITLE}: 1 difference` })).toBeInTheDocument();
  });

  it("loads collapsed behind its count, and opens from its toggle", async () => {
    const user = userEvent.setup({ delay: null });
    renderCard({ project_differences: [FEE, DELIVERY] }, { disclosure: true });

    const toggle = screen.getByRole("button", { name: `${TITLE}: 2 differences` });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list", { name: "Differences from your project" })).toBeNull();
    expect(screen.getByText(NOTE)).not.toBeVisible();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("list", { name: "Differences from your project" })).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
  });

  it("counts the unverified differences in the singular and plural", () => {
    const { unmount } = renderCard({ project_differences: [FEE], project_differences_unverified: 1 });
    expect(
      screen.getByText(
        "1 more possible difference wasn't shown because its quotations couldn't be verified.",
      ),
    ).toBeInTheDocument();
    unmount();
    renderCard({ project_differences: [FEE], project_differences_unverified: 3 });
    expect(
      screen.getByText(
        "3 more possible differences weren't shown because their quotations couldn't be verified.",
      ),
    ).toBeInTheDocument();
  });

  it("says it found none, never that the contract matches the project", () => {
    renderCard({ project_differences: [], project_differences_unverified: 2 }, { disclosure: true });

    expect(screen.getByRole("button", { name: `${TITLE}: No differences found` })).toBeInTheDocument();
    const card = within(screen.getByRole("region", { name: TITLE }));
    expect(card.getByText("SignLoop found no differences it could quote on both sides.")).toBeInTheDocument();
    expect(card.getByText(NOTE)).toBeInTheDocument();
    expect(
      card.getByText(
        "2 more possible differences weren't shown because their quotations couldn't be verified.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: TITLE }).textContent).not.toMatch(/\bmatch/i);
  });

  it("marks a quotation from a document deleted from the project since, for the latest analysis only", () => {
    const change = { added: 0, removed: [{ id: "BRIEF-ID", title: "Client brief" }] };
    const { unmount } = renderCard({ project_differences: [FEE, DELIVERY] }, { latest: true, change });
    const [fee, delivery] = items();
    expect(
      within(fee!).getByRole("figure", {
        name: "From your project: Client brief (deleted from the project since)",
      }),
    ).toBeInTheDocument();
    expect(within(delivery!).queryByText(/deleted from the project since/)).toBeNull();
    unmount();

    renderCard({ project_differences: [FEE] }, { latest: false, change });
    expect(screen.queryByText(/deleted from the project since/)).toBeNull();
  });

  it("sits after Regional comparisons and before Project context used", () => {
    renderCard({
      comparisons_withheld: false,
      normal_in_region: [noticeComparison],
      project_differences: [FEE],
      project_context: {
        documents: [
          {
            id: "brief-id",
            title: "Client brief",
            documentType: "brief",
            charactersRead: 120,
            charactersTotal: 120,
            truncated: false,
          },
        ],
        notRead: 0,
      },
    });
    const regions = screen
      .getAllByRole("region")
      .map((region) => region.getAttribute("id"))
      .filter(Boolean);
    expect(regions.slice(-3)).toEqual([
      "regional-comparisons",
      "project-differences",
      "project-context",
    ]);
  });

  it("shows no card for a contract in no project or an analysis stored before the list", () => {
    for (const extra of [{}, { project_differences: null }, { project_differences_unverified: 2 }]) {
      const { unmount } = renderCard(extra);
      expect(screen.queryByRole("region", { name: TITLE })).toBeNull();
      expect(screen.queryByText(NOTE)).toBeNull();
      unmount();
    }
  });
});

describe("ContractDecisionSections fees", () => {
  const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
  const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
  const REVISION = `sha256:${"a".repeat(64)}`;
  const SOURCE = {
    contract_id: CONTRACT_ID,
    revision: REVISION,
    index_unit: "unicode-code-points" as const,
  };
  const TEXT =
    "2. Fees. The Client pays 1,200 GBP monthly. A late payment fee of 50 GBP applies to invoices paid late. Set-up costs 300 GBP.";
  const LATE = "Late payment fee of 50 GBP";
  const LATE_QUOTE = "A late payment fee of 50 GBP applies to invoices paid late.";
  const SETUP = "Set-up fee of 300 GBP";
  const SETUP_QUOTE = "Set-up costs 300 GBP.";

  function citation(quote: string) {
    const start = TEXT.indexOf(quote);
    return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
  }

  function renderFees(payments: Record<string, unknown>) {
    const result = { source: SOURCE, summary: { payments } };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
          <Sections result={result} />
        </ContractSourceProvider>
      </QueryClientProvider>,
    );
  }

  const view = (index: number) => ({ name: `View matched quotation of fee ${index + 1}` });

  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("shows each fee with its own verified quotation, and opens it in the source", async () => {
    mocks.get.mockResolvedValue({
      data: {
        contractId: CONTRACT_ID,
        revision: REVISION,
        text: TEXT,
        offset: 0,
        totalCharacters: TEXT.length,
        nextOffset: null,
        previousOffset: null,
        extractionWarning: null,
        highlight: citation(SETUP_QUOTE),
      },
    });
    renderFees({
      fees: [LATE, SETUP],
      // Listed in the other order, so nothing depends on position.
      fee_citations: [
        { fee: SETUP, citation: citation(SETUP_QUOTE) },
        { fee: LATE, citation: citation(LATE_QUOTE) },
      ],
      payment_citation: citation("The Client pays 1,200 GBP monthly."),
    });

    const [first, second] = section("Fees").getAllByRole("listitem");
    expect(within(first!).getByText(LATE)).toBeInTheDocument();
    expect(within(first!).getByText(`“${LATE_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(within(first!).getByRole("button", view(0))).toBeInTheDocument();
    expect(within(second!).getByText(SETUP)).toBeInTheDocument();
    expect(within(second!).getByText(`“${SETUP_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(screen.queryByText("No verified quotation")).not.toBeInTheDocument();
    // The payment amount's quotation is shown with the payment, never among the fees.
    expect(section("Fees").queryByText(/1,200 GBP/)).toBeNull();

    await userEvent.setup({ delay: null }).click(within(second!).getByRole("button", view(1)));
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      await within(dialog).findByText("Quotation matched in the analyzed text. Highlighted below."),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent(SETUP_QUOTE);
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: { offset: 0, revision: REVISION, analysisId: ANALYSIS_ID, flag: "fee-1" },
      }),
    );
  });

  it("marks a fee without a verified quotation, never showing another fee's", () => {
    renderFees({
      fees: [LATE, SETUP],
      fee_citations: [{ fee: SETUP, citation: citation(SETUP_QUOTE) }],
    });
    const [first, second] = section("Fees").getAllByRole("listitem");
    expect(within(first!).getByText("No verified quotation")).toBeInTheDocument();
    expect(within(first!).queryByRole("button")).not.toBeInTheDocument();
    expect(within(first!).queryByText(/300 GBP\.”/)).toBeNull();
    expect(within(second!).getByRole("button", view(1))).toBeInTheDocument();
    expect(document.querySelectorAll("blockquote")).toHaveLength(1);
  });

  it.each([
    ["a report stored before fee quotations", undefined],
    ["no verified entries", []],
    ["a citation keyed by different text", [{ fee: LATE.toLowerCase(), citation: citation(LATE_QUOTE) }]],
    ["a citation stored as a penalty's", [{ penalty: LATE, citation: citation(LATE_QUOTE) }]],
    [
      "a citation for another revision",
      [{ fee: LATE, citation: { ...citation(LATE_QUOTE), revision: `sha256:${"b".repeat(64)}` } }],
    ],
  ])("marks a listed fee without a verified quotation: %s", (_label, citations) => {
    renderFees({ fees: [LATE], fee_citations: citations });
    expect(section("Fees").getByText(LATE)).toBeInTheDocument();
    expect(section("Fees").getByText("No verified quotation")).toBeInTheDocument();
    expect(screen.queryByRole("button", view(0))).not.toBeInTheDocument();
    expect(document.querySelector("blockquote")).toBeNull();
  });

  it.each([[[]], [undefined], [["  "]], ["not a list"]])(
    "keeps None identified with no fees: %j",
    (fees) => {
      renderFees({ fees, fee_citations: [{ fee: LATE, citation: citation(LATE_QUOTE) }] });
      expect(section("Fees").getByText(EMPTY_LIST)).toBeInTheDocument();
      expect(section("Fees").queryByRole("list")).not.toBeInTheDocument();
      expect(screen.queryByText("No verified quotation")).not.toBeInTheDocument();
      expect(document.querySelector("blockquote")).toBeNull();
    },
  );
});

describe("ContractDecisionSections obligations", () => {
  const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
  const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
  const REVISION = `sha256:${"a".repeat(64)}`;
  const SOURCE = {
    contract_id: CONTRACT_ID,
    revision: REVISION,
    index_unit: "unicode-code-points" as const,
  };
  const TEXT =
    "1. Services. The Provider will design and host the Client's website. 2. Access. The Client gives the Provider access to its hosting account. 3. Fees. A late fee of 50 GBP applies.";
  const BUILD = "Design and host the Client's website";
  const BUILD_QUOTE = "The Provider will design and host the Client's website.";
  const ACCESS = "Give the Provider access to the hosting account";
  const ACCESS_QUOTE = "The Client gives the Provider access to its hosting account.";
  const LATE = "Late fee of 50 GBP";

  function citation(quote: string) {
    const start = TEXT.indexOf(quote);
    return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
  }

  function renderObligations(fields: Record<string, unknown>, party?: string | null) {
    const result = { source: SOURCE, ...fields };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ui = (who?: string | null) => (
      <QueryClientProvider client={queryClient}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
          <Sections result={result} party={who} />
        </ContractSourceProvider>
      </QueryClientProvider>
    );
    const rendered = render(ui(party));
    return { ...rendered, setParty: (who: string | null) => rendered.rerender(ui(who)) };
  }

  const view = (index: number) => ({ name: `View matched quotation of obligation ${index + 1}` });

  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("shows each obligation with its own verified quotation, and opens it in the source", async () => {
    mocks.get.mockResolvedValue({
      data: {
        contractId: CONTRACT_ID,
        revision: REVISION,
        text: TEXT,
        offset: 0,
        totalCharacters: TEXT.length,
        nextOffset: null,
        previousOffset: null,
        extractionWarning: null,
        highlight: citation(ACCESS_QUOTE),
      },
    });
    renderObligations({
      parties: ["Provider", "Client"],
      obligations: [BUILD, ACCESS],
      // Listed in the other order, so nothing depends on position.
      obligation_citations: [
        { obligation: ACCESS, citation: citation(ACCESS_QUOTE) },
        { obligation: BUILD, citation: citation(BUILD_QUOTE) },
      ],
      summary: { payments: { fees: [LATE] } },
    });

    const [first, second] = card(OBLIGATIONS).getAllByRole("listitem");
    expect(within(first!).getByText(BUILD)).toBeInTheDocument();
    expect(within(first!).getByText(`“${BUILD_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(within(first!).getByRole("button", view(0))).toBeInTheDocument();
    expect(within(second!).getByText(ACCESS)).toBeInTheDocument();
    expect(within(second!).getByText(`“${ACCESS_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    // Parties stay a plain list, and the uncited fee keeps its own marker.
    expect(section("Parties").getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Provider",
      "Client",
    ]);
    expect(section("Parties").queryByRole("button")).toBeNull();
    expect(card(OBLIGATIONS).queryByText("No verified quotation")).toBeNull();
    expect(section("Fees").getByText("No verified quotation")).toBeInTheDocument();

    await userEvent.setup({ delay: null }).click(within(second!).getByRole("button", view(1)));
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      await within(dialog).findByText("Quotation matched in the analyzed text. Highlighted below."),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent(ACCESS_QUOTE);
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: { offset: 0, revision: REVISION, analysisId: ANALYSIS_ID, flag: "obligation-1" },
      }),
    );
  });

  it("marks an obligation without a verified quotation, never showing another obligation's", () => {
    renderObligations({
      obligations: [BUILD, ACCESS],
      obligation_citations: [{ obligation: ACCESS, citation: citation(ACCESS_QUOTE) }],
    });
    const [first, second] = card(OBLIGATIONS).getAllByRole("listitem");
    expect(within(first!).getByText("No verified quotation")).toBeInTheDocument();
    expect(within(first!).queryByRole("button")).not.toBeInTheDocument();
    expect(within(first!).queryByText(/website\.”/)).toBeNull();
    expect(within(second!).getByRole("button", view(1))).toBeInTheDocument();
    expect(document.querySelectorAll("blockquote")).toHaveLength(1);
  });

  it.each([
    ["a report stored before obligation quotations", undefined],
    ["no verified entries", []],
    [
      "a citation keyed by different text",
      [{ obligation: BUILD.toLowerCase(), citation: citation(BUILD_QUOTE) }],
    ],
    ["a citation stored as a fee's", [{ fee: BUILD, citation: citation(BUILD_QUOTE) }]],
    [
      "a citation for another revision",
      [
        {
          obligation: BUILD,
          citation: { ...citation(BUILD_QUOTE), revision: `sha256:${"b".repeat(64)}` },
        },
      ],
    ],
  ])("marks a listed obligation without a verified quotation: %s", (_label, citations) => {
    renderObligations({ obligations: [BUILD], obligation_citations: citations });
    expect(card(OBLIGATIONS).getByText(BUILD)).toBeInTheDocument();
    expect(card(OBLIGATIONS).getByText("No verified quotation")).toBeInTheDocument();
    expect(screen.queryByRole("button", view(0))).not.toBeInTheDocument();
    expect(document.querySelector("blockquote")).toBeNull();
  });

  it("labels who owes each obligation beside its quotation, with Unclear for the rest", () => {
    renderObligations({
      parties: ["Provider", "Client"],
      obligations: [BUILD, ACCESS],
      obligation_citations: [{ obligation: BUILD, citation: citation(BUILD_QUOTE) }],
      obligation_attributions: [
        { obligation: BUILD, owed_by: "Provider" },
        { obligation: ACCESS, owed_by: null },
      ],
    });
    const obligations = card(OBLIGATIONS);
    expect(
      obligations.getByText(
        "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
      ),
    ).toBeInTheDocument();
    expect(
      obligations.queryByText("This analysis does not record which party owes each obligation."),
    ).toBeNull();
    const [first, second] = obligations.getAllByRole("listitem");
    expect(within(first!).getByText("Owed by Provider")).toBeInTheDocument();
    expect(within(first!).getByText(`“${BUILD_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(within(second!).getByText("Unclear who owes this")).toBeInTheDocument();
    expect(within(second!).getByText("No verified quotation")).toBeInTheDocument();
    expect(within(second!).queryByText(/Owed by/)).toBeNull();
    // Never "you", and the attribution is never called verified.
    const text = screen.getByRole("region", { name: OBLIGATIONS }).textContent;
    expect(text).not.toMatch(/\byou(r)?\b/i);
    expect(text).not.toMatch(/verified (party|attribution|owner)/i);
  });

  describe("grouped by the confirmed party", () => {
    const HOST = "Host the website";
    const ATTRIBUTED = {
      parties: ["Provider", "Client"],
      obligations: [ACCESS, BUILD],
      obligation_citations: [
        { obligation: BUILD, citation: citation(BUILD_QUOTE) },
        { obligation: ACCESS, citation: citation(ACCESS_QUOTE) },
      ],
      obligation_attributions: [
        { obligation: ACCESS, owed_by: "Client" },
        { obligation: BUILD, owed_by: "Provider" },
      ],
    };

    /** A group or sub-group: the section under the heading with exactly this name. */
    const group = (heading: string) => section(heading, screen.getByRole("region", { name: OBLIGATIONS }));
    const headings = () =>
      within(screen.getByRole("region", { name: OBLIGATIONS }))
        .queryAllByRole("heading")
        .map((heading) => `${heading.tagName}:${heading.textContent}`);

    it("shows what you deliver and what you receive, each obligation once with its quotation", () => {
      renderObligations(ATTRIBUTED, "Provider");
      const obligations = card(OBLIGATIONS);
      expect(
        obligations.getByText(
          "Who owes each obligation is this analysis's reading of the quoted clause; check it against the quotation.",
        ),
      ).toBeInTheDocument();
      expect(obligations.getByText("Grouped by the party you confirmed: Provider.")).toBeInTheDocument();
      expect(headings()).toEqual([
        `H2:${OBLIGATIONS}`,
        "H3:What you deliver",
        "H3:What you receive",
      ]);

      const deliver = group("What you deliver");
      const [build] = deliver.getAllByRole("listitem");
      expect(deliver.getAllByRole("listitem")).toHaveLength(1);
      expect(within(build!).getByText(BUILD)).toBeInTheDocument();
      expect(within(build!).getByText(`“${BUILD_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
      // The quotation keeps its position in the stored list, so it opens the same clause.
      expect(within(build!).getByRole("button", view(1))).toBeInTheDocument();

      const receive = group("What you receive");
      expect(receive.getByText("Owed by Client")).toBeInTheDocument();
      const [access] = receive.getAllByRole("listitem");
      expect(receive.getAllByRole("listitem")).toHaveLength(1);
      expect(within(access!).getByText(ACCESS)).toBeInTheDocument();
      expect(within(access!).getByText(`“${ACCESS_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
      expect(within(access!).getByRole("button", view(0))).toBeInTheDocument();

      expect(obligations.getAllByRole("listitem")).toHaveLength(2);
      expect(obligations.queryByText("Unclear who owes this")).toBeNull();
    });

    it("lists the other parties' duties per party, and unclear ones last with their marker", () => {
      renderObligations(
        {
          parties: ["Provider", "Client", "Agency"],
          obligations: [HOST, BUILD, ACCESS, LATE],
          obligation_citations: [{ obligation: BUILD, citation: citation(BUILD_QUOTE) }],
          obligation_attributions: [
            { obligation: HOST, owed_by: "Agency" },
            { obligation: BUILD, owed_by: "Provider" },
            { obligation: ACCESS, owed_by: "Client" },
            { obligation: LATE, owed_by: null },
          ],
        },
        "Provider",
      );
      expect(headings()).toEqual([
        `H2:${OBLIGATIONS}`,
        "H3:What you deliver",
        "H3:What the other parties owe",
        "H4:Owed by Client",
        "H4:Owed by Agency",
        "H3:Unclear who owes this",
      ]);
      expect(group("Owed by Client").getByText(ACCESS)).toBeInTheDocument();
      expect(group("Owed by Agency").getByText(HOST)).toBeInTheDocument();
      expect(group("What the other parties owe").getAllByRole("listitem")).toHaveLength(2);
      expect(card(OBLIGATIONS).queryByText("What you receive")).toBeNull();
      const unclear = group("Unclear who owes this");
      expect(unclear.getByText(LATE)).toBeInTheDocument();
      expect(unclear.getByText("No verified quotation")).toBeInTheDocument();
      expect(card(OBLIGATIONS).getAllByRole("listitem")).toHaveLength(4);
    });

    it("says what the other parties owe, never what you receive, when three parties are listed", () => {
      renderObligations(
        {
          ...ATTRIBUTED,
          parties: ["Provider", "Client", "Agency"],
          obligation_attributions: [
            { obligation: ACCESS, owed_by: "Client" },
            { obligation: BUILD, owed_by: "Client" },
          ],
        },
        "Provider",
      );
      expect(headings()).toEqual([
        `H2:${OBLIGATIONS}`,
        "H3:What the other parties owe",
        "H4:Owed by Client",
      ]);
      expect(group("Owed by Client").getAllByRole("listitem")).toHaveLength(2);
      expect(card(OBLIGATIONS).queryByText(/What you (deliver|receive)/)).toBeNull();
    });

    it("keeps the flat list for an analysis whose parties do not list the confirmed party", () => {
      // An earlier analysis that named the confirmed party "Provider" as "Provider Ltd".
      renderObligations(
        {
          ...ATTRIBUTED,
          parties: ["Provider Ltd", "Client"],
          obligation_attributions: [
            { obligation: ACCESS, owed_by: "Client" },
            { obligation: BUILD, owed_by: "Provider Ltd" },
          ],
        },
        "Provider",
      );
      expect(headings()).toEqual([`H2:${OBLIGATIONS}`]);
      expect(card(OBLIGATIONS).queryByText(/Grouped by|What you (deliver|receive)|What the other/)).toBeNull();
      const [first, second] = card(OBLIGATIONS).getAllByRole("listitem");
      expect(within(first!).getByText("Owed by Client")).toBeInTheDocument();
      expect(within(second!).getByText("Owed by Provider Ltd")).toBeInTheDocument();
    });

    it("regroups when the party changes, and keeps the flat list when it is cleared", () => {
      const { setParty } = renderObligations(ATTRIBUTED, "Provider");
      expect(group("What you deliver").getByText(BUILD)).toBeInTheDocument();
      setParty("Client");
      expect(card(OBLIGATIONS).getByText("Grouped by the party you confirmed: Client.")).toBeInTheDocument();
      expect(group("What you deliver").getByText(ACCESS)).toBeInTheDocument();
      expect(group("What you receive").getByText("Owed by Provider")).toBeInTheDocument();
      setParty(null);
      expect(headings()).toEqual([`H2:${OBLIGATIONS}`]);
      expect(card(OBLIGATIONS).queryByText(/Grouped by/)).toBeNull();
      const [first, second] = card(OBLIGATIONS).getAllByRole("listitem");
      expect(within(first!).getByText("Owed by Client")).toBeInTheDocument();
      expect(within(second!).getByText("Owed by Provider")).toBeInTheDocument();
    });

    it("keeps the flat list for an analysis stored before attributions", () => {
      renderObligations(
        { parties: ["Provider", "Client"], obligations: [BUILD] },
        "Provider",
      );
      expect(headings()).toEqual([`H2:${OBLIGATIONS}`]);
      expect(
        card(OBLIGATIONS).getByText("This analysis does not record which party owes each obligation."),
      ).toBeInTheDocument();
      expect(card(OBLIGATIONS).queryByText(/Grouped by|Owed by|Unclear who owes/)).toBeNull();
    });
  });

  it("shows Unclear for a party the report does not list or an obligation it does not attribute", () => {
    renderObligations({
      parties: ["Provider", "Client"],
      obligations: [BUILD, ACCESS],
      obligation_attributions: [{ obligation: BUILD, owed_by: "Someone else" }],
    });
    expect(card(OBLIGATIONS).getAllByText("Unclear who owes this")).toHaveLength(2);
    expect(card(OBLIGATIONS).queryByText(/Owed by/)).toBeNull();
  });

  it("keeps the earlier line and no labels for an analysis stored before attributions", () => {
    renderObligations({
      parties: ["Provider", "Client"],
      obligations: [BUILD],
      obligation_citations: [{ obligation: BUILD, citation: citation(BUILD_QUOTE) }],
    });
    expect(
      card(OBLIGATIONS).getByText("This analysis does not record which party owes each obligation."),
    ).toBeInTheDocument();
    expect(card(OBLIGATIONS).queryByText(/Owed by|Unclear who owes/)).toBeNull();
  });

  it.each([[[]], [undefined], [["  "]], ["not a list"]])(
    "keeps None identified with no obligations: %j",
    (obligations) => {
      renderObligations({
        obligations,
        obligation_citations: [{ obligation: BUILD, citation: citation(BUILD_QUOTE) }],
      });
      expect(card(OBLIGATIONS).getByText(EMPTY_LIST)).toBeInTheDocument();
      expect(card(OBLIGATIONS).queryByRole("list")).not.toBeInTheDocument();
      expect(screen.queryByText("No verified quotation")).not.toBeInTheDocument();
      expect(document.querySelector("blockquote")).toBeNull();
    },
  );
});

describe("ContractDecisionSections who pays whom", () => {
  const PAYMENTS = "Payments and fees";
  const PROVIDER = "Example Studio Ltd";
  const CLIENT = "The Client";
  const NOTE =
    "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
  const paying = (fields: Record<string, unknown> = {}) => ({
    parties: [PROVIDER, CLIENT],
    summary: { payments: { amount: "1,200 GBP", frequency: "Monthly", fees: [] } },
    payment_parties: { paid_by: CLIENT, paid_to: PROVIDER },
    ...fields,
  });
  const paymentBox = () => section("Payment", screen.getByRole("region", { name: PAYMENTS }));

  it("shows who pays whom under the amount and frequency, with the reading note once", () => {
    render(<Sections result={paying()} />);
    expect(paymentBox().getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
    expect(card(PAYMENTS).getAllByText(NOTE)).toHaveLength(1);
    expect(card(PAYMENTS).queryByText(/\byou\b/i)).not.toBeInTheDocument();
  });

  it("says You for the confirmed party, and changes with it", () => {
    const { rerender } = render(<Sections result={paying()} party={CLIENT} />);
    expect(paymentBox().getByText(`You pay ${PROVIDER}`)).toBeInTheDocument();
    rerender(<Sections result={paying()} party={PROVIDER} />);
    expect(paymentBox().getByText(`${CLIENT} pays you`)).toBeInTheDocument();
    rerender(<Sections result={paying()} party={null} />);
    expect(paymentBox().getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
  });

  it("names only the payer when no payee is recorded, and says Unclear without a payer", () => {
    const payerOnly = paying({ payment_parties: { paid_by: CLIENT, paid_to: null } });
    const { rerender } = render(<Sections result={payerOnly} />);
    expect(paymentBox().getByText(`Paid by ${CLIENT}`)).toBeInTheDocument();
    rerender(<Sections result={payerOnly} party={CLIENT} />);
    expect(paymentBox().getByText("You pay this")).toBeInTheDocument();
    // Someone else pays and no payee is named: the confirmed party is never inferred as the payee.
    rerender(<Sections result={payerOnly} party={PROVIDER} />);
    expect(paymentBox().getByText(`Paid by ${CLIENT}`)).toBeInTheDocument();
    rerender(
      <Sections result={paying({ payment_parties: { paid_by: null, paid_to: null } })} party={CLIENT} />,
    );
    expect(paymentBox().getByText("Unclear who pays this")).toBeInTheDocument();
    expect(card(PAYMENTS).getAllByText(NOTE)).toHaveLength(1);
  });

  it("renders a report stored before payment_parties, and an unstated payment, exactly as before", () => {
    // The Payments card's markup, without React's generated ids.
    const paymentsHtml = (result: unknown, party: string | null) => {
      const view = render(<Sections result={result} party={party} />);
      const html = screen
        .getByRole("region", { name: PAYMENTS })
        .innerHTML.replace(/_r_[0-9a-z]+_/g, "id");
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/Paid by|pays you|You pay|Unclear who pays/),
      ).not.toBeInTheDocument();
      view.unmount();
      return html;
    };
    const { payment_parties: _unused, ...legacy } = paying();
    expect(paymentsHtml(legacy, CLIENT)).toBe(paymentsHtml(legacy, null));

    const unstatedPayments = { amount: "Not specified", frequency: null, fees: [] };
    const unstated = { ...legacy, summary: { payments: unstatedPayments } };
    expect(
      paymentsHtml({ ...unstated, payment_parties: { paid_by: CLIENT, paid_to: PROVIDER } }, CLIENT),
    ).toBe(paymentsHtml(unstated, null));
  });
});

describe("ContractDecisionSections who pays each extra fee", () => {
  const PAYMENTS = "Payments and fees";
  const PROVIDER = "Example Studio Ltd";
  const CLIENT = "The Client";
  const LATE = "Late payment fee of 50 GBP";
  const SETUP = "Setup fee of 300 GBP";
  const OVERAGE = "Overage charge of 2 GBP per GB";
  const NOTE =
    "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
  const charging = (payments: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({
    parties: [PROVIDER, CLIENT],
    summary: {
      payments: {
        amount: "Not specified",
        frequency: null,
        fees: [LATE, SETUP, OVERAGE],
        fee_parties: [
          { fee: LATE, paid_by: CLIENT, paid_to: PROVIDER },
          { fee: SETUP, paid_by: null, paid_to: null },
        ],
        ...payments,
      },
    },
    ...fields,
  });
  const feesBox = () => section("Fees", screen.getByRole("region", { name: PAYMENTS }));
  const feeItem = (fee: string) =>
    within(feesBox().getByText(fee, { exact: true }).closest("li")!);

  it("shows who pays under each fee with an entry, before its quotation, with the note once", () => {
    render(<Sections result={charging()} />);
    const late = feeItem(LATE);
    expect(late.getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
    expect(feeItem(SETUP).getByText("Unclear who pays this")).toBeInTheDocument();
    // A fee without a verified quotation has no entry, so no line: never "Unclear".
    expect(feeItem(OVERAGE).queryByText(/Paid by|Unclear who pays|You pay|pays you/)).toBeNull();
    // The line sits right under the fee's text, before its quotation or marker.
    const line = late.getByText(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(line.previousElementSibling?.textContent).toBe(LATE);
    expect(card(PAYMENTS).getAllByText(NOTE)).toHaveLength(1);
    expect(feesBox().getByText(NOTE)).toBeInTheDocument();
    expect(card(PAYMENTS).queryByText(/\byou\b/i)).not.toBeInTheDocument();
  });

  it("says You for the confirmed party, and changes with it", () => {
    const { rerender } = render(<Sections result={charging()} party={CLIENT} />);
    expect(feeItem(LATE).getByText(`You pay ${PROVIDER}`)).toBeInTheDocument();
    rerender(<Sections result={charging()} party={PROVIDER} />);
    expect(feeItem(LATE).getByText(`${CLIENT} pays you`)).toBeInTheDocument();
    rerender(<Sections result={charging()} party={null} />);
    expect(feeItem(LATE).getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
  });

  it("keeps the note with the payment's line when both show, never twice", () => {
    render(
      <Sections
        result={charging(
          { amount: "1,200 GBP", frequency: "Monthly" },
          { payment_parties: { paid_by: CLIENT, paid_to: PROVIDER } },
        )}
      />,
    );
    expect(card(PAYMENTS).getAllByText(NOTE)).toHaveLength(1);
    expect(section("Payment", screen.getByRole("region", { name: PAYMENTS })).getByText(NOTE))
      .toBeInTheDocument();
    expect(feesBox().queryByText(NOTE)).not.toBeInTheDocument();
    expect(feeItem(LATE).getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
  });

  it("renders a report stored before fee_parties exactly as before", () => {
    // The Payments card's markup, without React's generated ids.
    const paymentsHtml = (result: unknown, party: string | null) => {
      const view = render(<Sections result={result} party={party} />);
      const html = screen
        .getByRole("region", { name: PAYMENTS })
        .innerHTML.replace(/_r_[0-9a-z]+_/g, "id");
      expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/Paid by|pays you|You pay|Unclear who pays/),
      ).not.toBeInTheDocument();
      view.unmount();
      return html;
    };
    const legacy = charging({ fee_parties: undefined });
    const before = paymentsHtml(legacy, null);
    expect(paymentsHtml(legacy, CLIENT)).toBe(before);
    // The same markup as a report whose fees have no who-pays entries: nothing is added.
    expect(paymentsHtml(charging({ fee_parties: [] }), CLIENT)).toBe(before);
    expect(
      paymentsHtml(
        charging({ fee_parties: [{ fee: "Another fee", paid_by: CLIENT, paid_to: PROVIDER }] }),
        CLIENT,
      ),
    ).toBe(before);
  });
});

describe("ContractDecisionSections who pays each cancellation penalty", () => {
  const TERM_CARD = "Term, renewal and how it ends";
  const PAYMENTS = "Payments and fees";
  const PROVIDER = "Example Studio Ltd";
  const CLIENT = "The Client";
  const EARLY = "Early termination fee of 500 GBP";
  const CHARGE = "Cancellation charge of 100 GBP";
  const BREAK = "Break fee of 2,000 GBP";
  const LATE = "Late payment fee of 50 GBP";
  const NOTE =
    "Who pays is this analysis's reading of the quoted clause; check it against the quotation.";
  const ending = (cancellation: Record<string, unknown> = {}, payments: Record<string, unknown> = {}) => ({
    parties: [PROVIDER, CLIENT],
    summary: {
      payments: {
        amount: "Not specified",
        frequency: null,
        fees: [LATE],
        fee_parties: [{ fee: LATE, paid_by: CLIENT, paid_to: PROVIDER }],
        ...payments,
      },
      cancellation: {
        how: "In writing",
        notice_period_days: null,
        penalties: [EARLY, CHARGE, BREAK],
        penalty_parties: [
          { penalty: EARLY, paid_by: CLIENT, paid_to: PROVIDER },
          { penalty: CHARGE, paid_by: null, paid_to: null },
        ],
        ...cancellation,
      },
    },
  });
  const penaltiesBox = () => section("Penalties", screen.getByRole("region", { name: TERM_CARD }));
  const penaltyItem = (penalty: string) =>
    within(penaltiesBox().getByText(penalty, { exact: true }).closest("li")!);

  it("shows who pays under each penalty with an entry, before its quotation, with the note once", () => {
    render(<Sections result={ending()} />);
    const early = penaltyItem(EARLY);
    const line = early.getByText(`Paid by ${CLIENT} to ${PROVIDER}`);
    expect(line.previousElementSibling?.textContent).toBe(EARLY);
    expect(penaltyItem(CHARGE).getByText("Unclear who pays this")).toBeInTheDocument();
    // A penalty without a verified quotation has no entry, so no line: never "Unclear".
    expect(penaltyItem(BREAK).queryByText(/Paid by|Unclear who pays|You pay|pays you/)).toBeNull();
    expect(card(TERM_CARD).getAllByText(NOTE)).toHaveLength(1);
    expect(penaltiesBox().getByText(NOTE)).toBeInTheDocument();
    expect(card(TERM_CARD).queryByText(/\byou\b/i)).not.toBeInTheDocument();
    // Payments and fees keeps its own note, once, with the fees.
    expect(card(PAYMENTS).getAllByText(NOTE)).toHaveLength(1);
  });

  it("says You for the confirmed party, and changes with it", () => {
    const { rerender } = render(<Sections result={ending()} party={CLIENT} />);
    expect(penaltyItem(EARLY).getByText(`You pay ${PROVIDER}`)).toBeInTheDocument();
    rerender(<Sections result={ending()} party={PROVIDER} />);
    expect(penaltyItem(EARLY).getByText(`${CLIENT} pays you`)).toBeInTheDocument();
    rerender(
      <Sections
        result={ending({ penalty_parties: [{ penalty: EARLY, paid_by: CLIENT, paid_to: null }] })}
        party={CLIENT}
      />,
    );
    expect(penaltyItem(EARLY).getByText("You pay this")).toBeInTheDocument();
    // A party the analysis does not list is never "you": the page passes only a listed one, and
    // the label names the parties.
    rerender(<Sections result={ending()} party={null} />);
    expect(penaltyItem(EARLY).getByText(`Paid by ${CLIENT} to ${PROVIDER}`)).toBeInTheDocument();
  });

  it("shows no note when no listed penalty has a line, and leaves the fees' note alone", () => {
    render(<Sections result={ending({ penalty_parties: [] }, { fee_parties: undefined })} />);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it("renders a report stored before penalty_parties exactly as before", () => {
    // The Term card's markup, without React's generated ids.
    const termHtml = (result: unknown, party: string | null) => {
      const view = render(<Sections result={result} party={party} />);
      const html = screen
        .getByRole("region", { name: TERM_CARD })
        .innerHTML.replace(/_r_[0-9a-z]+_/g, "id");
      expect(card(TERM_CARD).queryByText(NOTE)).not.toBeInTheDocument();
      expect(
        card(TERM_CARD).queryByText(/Paid by|pays you|You pay|Unclear who pays/),
      ).not.toBeInTheDocument();
      view.unmount();
      return html;
    };
    const legacy = ending({ penalty_parties: undefined });
    const before = termHtml(legacy, null);
    expect(termHtml(legacy, CLIENT)).toBe(before);
    expect(termHtml(ending({ penalty_parties: [] }), CLIENT)).toBe(before);
    expect(
      termHtml(
        ending({ penalty_parties: [{ penalty: "Another penalty", paid_by: CLIENT, paid_to: PROVIDER }] }),
        CLIENT,
      ),
    ).toBe(before);
  });
});

describe("ContractDecisionSections ways to end it", () => {
  const TERM_CARD = "Term, renewal and how it ends";
  const PROVIDER = "Example Studio Ltd";
  const CLIENT = "The Client";
  const EARLY = "The Client may end the agreement early";
  const RENEWAL = "Either party may stop the renewal";
  const BREACH = "The Provider may end the agreement for unpaid invoices";
  const UNQUOTED = "The Client may end the agreement if the Provider is sold";
  const NOTE =
    "Who holds each right is this analysis's reading of the quoted clause, not legal advice; check it against the quotation.";
  const ending = (cancellation: Record<string, unknown> = {}) => ({
    parties: [PROVIDER, CLIENT],
    summary: {
      cancellation: {
        how: "In writing",
        notice_period_days: null,
        penalties: [],
        exit_rights: [EARLY, RENEWAL, BREACH, UNQUOTED],
        exit_right_holders: [
          { exit_right: EARLY, held_by: CLIENT },
          { exit_right: RENEWAL, held_by: "either" },
          { exit_right: BREACH, held_by: null },
        ],
        ...cancellation,
      },
    },
  });
  const waysBox = () => section("Ways to end it", screen.getByRole("region", { name: TERM_CARD }));
  const rightItem = (right: string) =>
    within(waysBox().getByText(right, { exact: true }).closest("li")!);
  const cancellationHeadings = () =>
    within(screen.getByRole("heading", { name: "Cancellation" }).parentElement!.parentElement!)
      .getAllByRole("heading", { level: 4 })
      .map((heading) => heading.textContent);

  it("lists each right under How to cancel, with its holder line before its quotation and the note once", () => {
    render(<Sections result={ending()} />);
    expect(cancellationHeadings()).toEqual([
      "How to cancel",
      "Ways to end it",
      "Notice period",
      "Penalties",
    ]);
    const line = rightItem(EARLY).getByText(`Held by ${CLIENT}`);
    expect(line.previousElementSibling?.textContent).toBe(EARLY);
    expect(rightItem(RENEWAL).getByText("Either party")).toBeInTheDocument();
    expect(rightItem(BREACH).getByText("Unclear who holds this right")).toBeInTheDocument();
    // A right without a verified quotation has no holder entry, so no line: never "Unclear".
    expect(rightItem(UNQUOTED).queryByText(/Held by|Either party|Unclear who holds|hold/)).toBeNull();
    expect(rightItem(UNQUOTED).getByText("No verified quotation")).toBeInTheDocument();
    expect(card(TERM_CARD).getAllByText(NOTE)).toHaveLength(1);
    expect(waysBox().getByText(NOTE)).toBeInTheDocument();
    expect(card(TERM_CARD).queryByText(/\byou\b/i)).not.toBeInTheDocument();
  });

  it("says You for the confirmed party, and changes with it", () => {
    const { rerender } = render(<Sections result={ending()} party={CLIENT} />);
    expect(rightItem(EARLY).getByText("You hold this right")).toBeInTheDocument();
    expect(rightItem(RENEWAL).getByText("Either party, including you")).toBeInTheDocument();
    expect(rightItem(BREACH).getByText("Unclear who holds this right")).toBeInTheDocument();
    rerender(<Sections result={ending()} party={PROVIDER} />);
    expect(rightItem(EARLY).getByText(`${CLIENT} holds this right`)).toBeInTheDocument();
    expect(rightItem(RENEWAL).getByText("Either party, including you")).toBeInTheDocument();
    // Without a confirmed party (the page passes only one the analysis lists), names are shown.
    rerender(<Sections result={ending()} party={null} />);
    expect(rightItem(EARLY).getByText(`Held by ${CLIENT}`)).toBeInTheDocument();
    expect(rightItem(RENEWAL).getByText("Either party")).toBeInTheDocument();
  });

  it("renders a report stored before exit rights exactly as before", () => {
    // The Term card's markup, without React's generated ids.
    const termHtml = (result: unknown, party: string | null) => {
      const view = render(<Sections result={result} party={party} />);
      const html = screen
        .getByRole("region", { name: TERM_CARD })
        .innerHTML.replace(/_r_[0-9a-z]+_/g, "id");
      expect(cancellationHeadings()).toEqual(["How to cancel", "Notice period", "Penalties"]);
      expect(card(TERM_CARD).queryByText(NOTE)).not.toBeInTheDocument();
      expect(
        card(TERM_CARD).queryByText(/Ways to end it|Held by|Either party|holds? this right/),
      ).not.toBeInTheDocument();
      view.unmount();
      return html;
    };
    const legacy = {
      parties: [PROVIDER, CLIENT],
      summary: { cancellation: { how: "In writing", notice_period_days: null, penalties: [] } },
    };
    const before = termHtml(legacy, null);
    expect(termHtml(legacy, CLIENT)).toBe(before);
    // An empty or blank list adds nothing either.
    expect(termHtml(ending({ exit_rights: [], exit_right_holders: [] }), CLIENT)).toBe(before);
    expect(termHtml(ending({ exit_rights: ["  "] }), CLIENT)).toBe(before);
  });
});

describe("ContractDecisionSections layout", () => {
  const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
  const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
  const REVISION = `sha256:${"a".repeat(64)}`;
  const SOURCE = {
    contract_id: CONTRACT_ID,
    revision: REVISION,
    index_unit: "unicode-code-points" as const,
  };
  const ORDER = [
    "Overview",
    "Which party are you?",
    "Jurisdiction",
    "Before you sign: what to clarify",
    "Payments and fees",
    TERM,
    OBLIGATIONS,
    "Key dates",
    "Findings and draft emails",
  ];
  const QUOTES = {
    payment: "The Client pays 1,200 GBP each month.",
    fee: "A late payment fee of 50 GBP applies.",
    term: "The agreement lasts at least 12 months.",
    renewal: "It renews automatically for further 12-month terms.",
    notice: "Either party may end it with 60 days' written notice.",
    penalty: "Ending early costs two months' fees.",
    obligation: "The Provider will host the Client's website.",
    keyDate: "The fee is reviewed on 1 April each year.",
    finding: "Interest of 8% accrues on late invoices.",
  };
  const KEY_POINT = "The agreement renews automatically.";
  const COVERAGE = "Only part of this contract was analysed.";
  const QUESTION = "Can the late-payment interest be reduced?";
  const EMAIL_SUBJECT = "Question about renewal";

  function citation(quote: string) {
    return { ...SOURCE, status: "verified" as const, quote, start: 0, end: quote.length };
  }

  // Every fact with a value, quoted or not.
  function report(cited: boolean) {
    const cite = (quote: string) => (cited ? citation(quote) : undefined);
    return {
      source: SOURCE,
      risk_badge: "MEDIUM",
      key_points: [KEY_POINT, COVERAGE],
      coverage_notices: [COVERAGE],
      parties: ["Example Studio Ltd", "The Client"],
      summary: {
        what_it_is: "A website services agreement.",
        payments: {
          amount: "1,200 GBP",
          frequency: "Monthly",
          payment_citation: cite(QUOTES.payment),
          fees: ["Late payment fee of 50 GBP"],
          fee_citations: cited
            ? [{ fee: "Late payment fee of 50 GBP", citation: citation(QUOTES.fee) }]
            : [],
        },
        term: {
          start: "The date of the order form",
          end: null,
          minimum_term: "12 months",
          term_citation: cite(QUOTES.term),
        },
        renewal: { auto_renew: true, renewal_period: "Yearly", renewal_citation: cite(QUOTES.renewal) },
        cancellation: {
          how: "Written notice before the end of the term.",
          notice_period_days: 60,
          notice_period_text: "60 days",
          notice_citation: cite(QUOTES.notice),
          penalties: ["Two months' fees"],
          penalty_citations: cited
            ? [{ penalty: "Two months' fees", citation: citation(QUOTES.penalty) }]
            : [],
        },
      },
      obligations: ["Host the Client's website"],
      obligation_citations: cited
        ? [{ obligation: "Host the Client's website", citation: citation(QUOTES.obligation) }]
        : [],
      key_dates: [{ type: "PRICE_REVIEW", date: "1 April each year", derived_from: "The Fees clause" }],
      key_date_citations: cited
        ? [{ type: "PRICE_REVIEW", date: "1 April each year", citation: citation(QUOTES.keyDate) }]
        : [],
      red_flags: [
        {
          type: "Late interest",
          severity: 6,
          explanation: "Late invoices accrue interest.",
          where: "Fees",
          confidence: 80,
          citation: cite(QUOTES.finding),
        },
        { type: "Auto-renewal", severity: 8, explanation: "It renews by default.", where: null, confidence: 90 },
      ],
      next_actions: {
        questions_to_ask: [QUESTION],
        email_templates: [{ subject: EMAIL_SUBJECT, body: "Hello, could we discuss the renewal?" }],
      },
      normal_in_region: [],
      disclaimer: "This is an AI analysis, not legal advice.",
    };
  }

  function renderPage(
    result: unknown,
    props: Partial<Parameters<typeof ContractDecisionSections>[0]> = {},
  ) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
          <ContractDecisionSections
            contractId={CONTRACT_ID}
            result={result as Partial<AnalysisResult>}
            extractionWarning={null}
            riskBadge="MEDIUM"
            analyzedOn="Jan 2, 10:00"
            model="Primary provider • e2e-stub"
            stale={false}
            partyCard={<h2>Which party are you?</h2>}
            jurisdictionCard={<h2>Jurisdiction</h2>}
            {...props}
          />
        </ContractSourceProvider>
      </QueryClientProvider>,
    );
  }

  const cardTitles = () =>
    screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);

  const quoteIn = (scope: ReturnType<typeof within>, quote: string) =>
    scope.getByText(`“${quote}”`, { exact: true });

  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("orders the cards like the brief's sections, without the old card names", () => {
    renderPage(report(true));
    expect(cardTitles()).toEqual(ORDER);
    for (const old of [
      "Contract Summary",
      "Cancellation Terms",
      "Parties and obligations",
      "Recommended Actions",
      "Risk Assessment",
      "Key Findings",
    ]) {
      expect(screen.queryByRole("heading", { name: old })).toBeNull();
    }
    expect(screen.queryByRole("heading", { name: /^Red Flags/ })).toBeNull();
  });

  it("offers Ask on the checklist's items, naming the analysis shown, only when a chat can read the contract", () => {
    const askLinks = () =>
      within(screen.getByRole("region", { name: "Before you sign: what to clarify" }))
        .queryAllByRole("link")
        .filter((link) => link.textContent === "Ask");

    const view = renderPage(report(true), { analysisId: ANALYSIS_ID, chatAvailable: true });
    const links = askLinks();
    expect(links.length).toBeGreaterThan(0);
    for (const link of links)
      expect(
        new URL(link.getAttribute("href")!, "https://app.test").searchParams.get("analysis"),
      ).toBe(ANALYSIS_ID);
    view.unmount();

    renderPage(report(true), { analysisId: ANALYSIS_ID, chatAvailable: false });
    expect(askLinks()).toHaveLength(0);
  });

  it("shows regional comparisons after Findings and draft emails, as the last detail group", () => {
    renderPage({
      ...report(true),
      comparisons_withheld: false,
      normal_in_region: [
        { topic: "Notice period", jurisdiction: "England and Wales", typical_range: "30–90 days", yours: "60 days", label: "typical" },
      ],
    });
    expect(cardTitles()).toEqual([...ORDER, "Regional comparisons"]);
  });

  it("puts the withheld-comparisons note in the same place, after Findings and draft emails", () => {
    renderPage({ ...report(true), comparisons_withheld: true });
    const note = screen.getByText(WITHHELD_TITLE).closest('[role="note"]')!;
    const findings = screen.getByRole("region", { name: "Findings and draft emails" });
    expect(
      findings.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(cardTitles()).toEqual(ORDER);
  });

  it("lays out the party card, then the Jurisdiction card, in one shared row", () => {
    renderPage(report(true), {
      partyCard: <section data-testid="party" />,
      jurisdictionCard: <section data-testid="jurisdiction" />,
    });
    const party = screen.getByTestId("party");
    const jurisdiction = screen.getByTestId("jurisdiction");
    expect(party.parentElement).toBe(jurisdiction.parentElement);
    expect(party.nextElementSibling).toBe(jurisdiction);
    // Two columns only while every card in the row is compact (`data-compact`).
    expect(party.parentElement).toHaveClass("md:grid-cols-2", "md:has-[>:not([data-compact])]:grid-cols-1");
    expect(
      screen.getByRole("region", { name: "Overview" }).compareDocumentPosition(party) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows every cited fact once, in its group, with its own quotation", () => {
    renderPage(report(true));
    const payments = card("Payments and fees");
    const term = card(TERM);

    expect(section("Payment").getByText("1,200 GBP")).toBeInTheDocument();
    expect(payments.getByText("Monthly")).toBeInTheDocument();
    quoteIn(section("Payment"), QUOTES.payment);
    quoteIn(section("Fees"), QUOTES.fee);
    expect(section("Term").getByText("12 months")).toBeInTheDocument();
    expect(section("Term").getByText("Starts: The date of the order form")).toBeInTheDocument();
    quoteIn(section("Term"), QUOTES.term);
    expect(section("Renewal").getByText("Auto-renews")).toBeInTheDocument();
    quoteIn(section("Renewal"), QUOTES.renewal);
    const cancellation = section("Cancellation");
    expect(cancellation.getByText("Written notice before the end of the term.")).toBeInTheDocument();
    expect(cancellation.getByText("60 days")).toBeInTheDocument();
    quoteIn(cancellation, QUOTES.notice);
    quoteIn(cancellation, QUOTES.penalty);
    expect(term.getByRole("button", { name: "View matched quotation of penalty 1" })).toBeInTheDocument();
    quoteIn(card(OBLIGATIONS), QUOTES.obligation);
    expect(card(OBLIGATIONS).getByText("This analysis does not record which party owes each obligation.")).toBeInTheDocument();
    const keyDates = within(card("Key dates").getByRole("list", { name: "Key dates" }));
    expect(keyDates.getByText("PRICE REVIEW")).toBeInTheDocument();
    expect(keyDates.getByText("Analysis’s explanation: The Fees clause")).toBeInTheDocument();
    quoteIn(keyDates, QUOTES.keyDate);
    quoteIn(within(document.getElementById("finding-1")!), QUOTES.finding);

    // Each quotation once on the page, and no fact is marked as unquoted.
    for (const quote of Object.values(QUOTES)) {
      expect(screen.getAllByText(`“${quote}”`, { exact: true })).toHaveLength(1);
    }
    expect(document.querySelectorAll("blockquote")).toHaveLength(Object.keys(QUOTES).length);
    expect(screen.queryByText("No verified quotation", { exact: true })).toBeNull();
  });

  it("marks every stated fact without a quotation in its group, never in the Overview", () => {
    renderPage(report(false));
    const marker = "No verified quotation";
    for (const group of [
      section("Payment"),
      section("Fees"),
      section("Term"),
      section("Renewal"),
      card(OBLIGATIONS),
      card("Key dates"),
    ]) {
      expect(group.getAllByText(marker, { exact: true })).toHaveLength(1);
    }
    // The notice period and the penalty.
    expect(section("Cancellation").getAllByText(marker, { exact: true })).toHaveLength(2);
    expect(card("Overview").queryByText(marker)).toBeNull();
    expect(within(document.getElementById("finding-1")!).getByText("Verified source quotation unavailable.")).toBeInTheDocument();
    expect(document.querySelector("blockquote")).toBeNull();
    // Each value is shown once in its group; Before you sign lists the same facts to clarify.
    expect(card("Payments and fees").getAllByText("1,200 GBP")).toHaveLength(1);
    expect(card(TERM).getAllByText("12 months")).toHaveLength(1);
    expect(card(OBLIGATIONS).getAllByText("Host the Client's website")).toHaveLength(1);
  });

  it("keeps every group visible with an honest empty state", () => {
    renderPage({ source: SOURCE });
    expect(cardTitles()).toEqual(ORDER);
    expect(section("What it is").getByText("Not specified")).toBeInTheDocument();
    expect(section("Parties").getByText(EMPTY_LIST)).toBeInTheDocument();
    expect(section("Key points").getByText(EMPTY_LIST)).toBeInTheDocument();
    expect(section("Payment").getByText("Not specified")).toBeInTheDocument();
    expect(section("Fees").getByText(EMPTY_LIST)).toBeInTheDocument();
    expect(section("Term").getByText("Not specified")).toBeInTheDocument();
    expect(section("Renewal").getByText("Not specified")).toBeInTheDocument();
    expect(section("How to cancel").getByText("Not specified")).toBeInTheDocument();
    expect(section("Notice period").getByText("Not specified")).toBeInTheDocument();
    expect(section("Penalties").getByText("None listed")).toBeInTheDocument();
    expect(card(OBLIGATIONS).getByText(EMPTY_LIST)).toBeInTheDocument();
    expect(card("Key dates").getByText(EMPTY_LIST)).toBeInTheDocument();
    expect(card("Key dates").queryByRole("list")).toBeNull();
    const findings = card("Findings and draft emails");
    expect(findings.getByText("No red flags were identified in this analysis.")).toBeInTheDocument();
    expect(findings.getByText("No draft emails were suggested in this analysis.")).toBeInTheDocument();
  });

  it("puts questions only in Before you sign and draft emails only under Findings and draft emails", () => {
    renderPage(report(true));
    expect(screen.getAllByText(QUESTION, { exact: true })).toHaveLength(1);
    expect(card("Before you sign: what to clarify").getByText(QUESTION, { exact: true })).toBeInTheDocument();
    expect(screen.getAllByText(`Subject: ${EMAIL_SUBJECT}`)).toHaveLength(1);
    expect(section("Draft emails").getByText(`Subject: ${EMAIL_SUBJECT}`)).toBeInTheDocument();
  });

  it("keeps #red-flags and each finding's anchor, which Before you sign links to", () => {
    renderPage(report(true));
    const findings = document.getElementById("red-flags");
    expect(findings).toBe(screen.getByRole("region", { name: "Findings and draft emails" }));
    const links = within(screen.getByRole("region", { name: "Before you sign: what to clarify" })).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["#finding-2", "#finding-1"]);
    for (const link of links) {
      const target = findings!.querySelector(link.getAttribute("href")!);
      expect(target).not.toBeNull();
    }
    expect(within(findings!.querySelector<HTMLElement>("#finding-2")!).getByText("It renews by default.")).toBeInTheDocument();
  });

  it("shows the risk, analysis date, model, notices and key points in the Overview", () => {
    renderPage(report(true), { extractionWarning: "Scanned pages were read with OCR.", stale: true });
    const overview = card("Overview");
    expect(overview.getByText("MEDIUM")).toBeInTheDocument();
    expect(overview.getByText("Analyzed on Jan 2, 10:00")).toBeInTheDocument();
    expect(overview.getByText("LLM: Primary provider • e2e-stub")).toBeInTheDocument();
    expect(overview.getByText("A website services agreement.")).toBeInTheDocument();
    // The coverage notice is shown as a notice, not repeated as a key point.
    expect(within(section("Key points").getAllByRole("list")[1]!).getAllByRole("listitem").map((item) => item.textContent)).toEqual([KEY_POINT]);
    expect(overview.getByText(COVERAGE)).toBeInTheDocument();
    expect(overview.getByText(/This analysis uses older evidence/)).toBeInTheDocument();
    expect(overview.queryByText("Scanned pages were read with OCR.")).toBeNull();
  });
});

describe("ContractDecisionSections Your side", () => {
  const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
  const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
  const REVISION = `sha256:${"a".repeat(64)}`;
  const SOURCE = {
    contract_id: CONTRACT_ID,
    revision: REVISION,
    index_unit: "unicode-code-points" as const,
  };
  const PROVIDER = "Example Studio Ltd";
  const CLIENT = "The Client";
  const TEXT =
    "1. Services. The Provider will build the website. 2. Fees. The Client pays the Provider 1,200 GBP monthly. 3. Exit. Either party may end this agreement on 30 days' notice.";
  const BUILD = "Build the website";
  const BUILD_QUOTE = "The Provider will build the website.";
  const PAYMENT_QUOTE = "The Client pays the Provider 1,200 GBP monthly.";
  const EXIT = "End on 30 days' notice";
  const EXIT_QUOTE = "Either party may end this agreement on 30 days' notice.";
  const KEEP = "Keep records";
  const YOUR_SIDE = "Your side";

  function citation(quote: string) {
    const start = TEXT.indexOf(quote);
    return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
  }

  const attributed = (fields: Record<string, unknown> = {}) => ({
    source: SOURCE,
    parties: [PROVIDER, CLIENT],
    obligations: [BUILD, KEEP],
    obligation_citations: [{ obligation: BUILD, citation: citation(BUILD_QUOTE) }],
    obligation_attributions: [
      { obligation: BUILD, owed_by: PROVIDER },
      { obligation: KEEP, owed_by: null },
    ],
    payment_parties: { paid_by: CLIENT, paid_to: PROVIDER },
    summary: {
      payments: {
        amount: "1,200 GBP",
        frequency: "monthly",
        payment_citation: citation(PAYMENT_QUOTE),
      },
      cancellation: {
        exit_rights: [EXIT],
        exit_right_citations: [{ exit_right: EXIT, citation: citation(EXIT_QUOTE) }],
        exit_right_holders: [{ exit_right: EXIT, held_by: "either" }],
      },
    },
    ...fields,
  });

  function renderSide(
    result: unknown,
    props: Partial<Parameters<typeof ContractDecisionSections>[0]> = {},
  ) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
          <ContractDecisionSections
            contractId={CONTRACT_ID}
            result={result as Partial<AnalysisResult>}
            extractionWarning={null}
            riskBadge="MEDIUM"
            analyzedOn="Jan 2, 10:00"
            model={null}
            stale={false}
            partyCard={<h2>Which party are you?</h2>}
            jurisdictionCard={<h2>Jurisdiction</h2>}
            party={CLIENT}
            latest
            {...props}
          />
        </ContractSourceProvider>
      </QueryClientProvider>,
    );
  }

  const titles = () =>
    screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);

  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("sits after Jurisdiction and before Before you sign, with each group and the Unclear count", () => {
    renderSide(attributed());
    const order = titles();
    expect(order.indexOf(YOUR_SIDE)).toBe(order.indexOf("Jurisdiction") + 1);
    expect(order.indexOf("Before you sign: what to clarify")).toBe(order.indexOf(YOUR_SIDE) + 1);

    const side = card(YOUR_SIDE);
    expect(side.getByText(`As ${CLIENT}, the party you confirmed.`)).toBeInTheDocument();
    expect(
      side.getByText(
        "Who owes, pays or holds each item is this analysis's reading of the quoted clause; check it against the quotation.",
      ),
    ).toBeInTheDocument();
    expect(side.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "What you receive",
      "What you pay",
      "How you can exit",
    ]);
    // An empty group is left out, never "you have no obligations".
    expect(side.queryByText("What you deliver")).toBeNull();
    expect(side.queryByText(/no obligations/i)).toBeNull();
    expect(side.getByText(`Owed by ${PROVIDER}`)).toBeInTheDocument();
    expect(side.getByText("Payment: 1,200 GBP, monthly")).toBeInTheDocument();
    expect(side.getByText(`You pay ${PROVIDER}`)).toBeInTheDocument();
    expect(side.getByText("Either party, including you")).toBeInTheDocument();
    // The Unclear obligation has no verified quotation, so it is counted as unchecked, not Unclear,
    // as "Before you sign" lists it.
    expect(
      side.getByText(
        "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
      ),
    ).toBeInTheDocument();
    expect(side.queryByText(/say clearly who owes/)).toBeNull();
    // It links to the quotations the sections below show, without repeating them.
    expect(side.queryByText(`“${BUILD_QUOTE}”`)).toBeNull();
    expect(screen.getAllByText(`“${BUILD_QUOTE}”`)).toHaveLength(1);
    expect(side.queryByRole("status")).toBeNull();
  });

  it("counts as Unclear exactly the items Before you sign lists as Unclear", () => {
    // A quoted exit right with no holder is Unclear; the unquoted obligation (KEEP) is not.
    renderSide(
      attributed({
        summary: {
          ...attributed().summary,
          cancellation: {
            exit_rights: [EXIT],
            exit_right_citations: [{ exit_right: EXIT, citation: citation(EXIT_QUOTE) }],
            exit_right_holders: [{ exit_right: EXIT, held_by: null }],
          },
        },
      }),
    );
    const side = card(YOUR_SIDE);
    expect(
      side.getByText("1 item doesn't say clearly who owes, pays or holds it; see the sections below."),
    ).toBeInTheDocument();
    expect(
      side.getByText(
        "1 item has no verified quotation, so who owes, pays or holds it wasn't checked; see Before you sign.",
      ),
    ).toBeInTheDocument();
    const unclearGroup = card("Before you sign: what to clarify")
      .getByRole("heading", { level: 3, name: "Unclear who owes, pays or holds this" })
      .closest("section") as HTMLElement;
    const listed = within(unclearGroup).getAllByRole("listitem");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toHaveTextContent(`Exit right: ${EXIT}`);
  });

  it("opens each item's quotation in the source text", async () => {
    mocks.get.mockResolvedValue({
      data: {
        contractId: CONTRACT_ID,
        revision: REVISION,
        text: TEXT,
        offset: 0,
        totalCharacters: TEXT.length,
        nextOffset: null,
        previousOffset: null,
        extractionWarning: null,
        highlight: citation(PAYMENT_QUOTE),
      },
    });
    renderSide(attributed());
    const side = card(YOUR_SIDE);
    for (const name of [
      "View quotation of obligation 1 (Your side)",
      "View quotation of the payment (Your side)",
      "View quotation of exit right 1 (Your side)",
    ]) {
      expect(side.getByRole("button", { name })).toBeInTheDocument();
    }
    await userEvent.setup({ delay: null }).click(side.getByRole("button", { name: "View quotation of the payment (Your side)" }));
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent(PAYMENT_QUOTE);
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: expect.objectContaining({ analysisId: ANALYSIS_ID, flag: "payment" }),
      }),
    );
  });

  it("marks an item without a verified quotation", () => {
    renderSide(attributed({ obligation_citations: [] }));
    const receive = section("What you receive", screen.getByRole("region", { name: YOUR_SIDE }));
    expect(receive.getByText("No verified quotation")).toBeInTheDocument();
    expect(receive.queryByRole("button")).toBeNull();
  });

  it("opens with caution lines for a stale analysis and one with coverage or extraction warnings", () => {
    renderSide(attributed(), { stale: true, extractionWarning: "Page 3 could not be read." });
    expect(card(YOUR_SIDE).getAllByRole("status").map((line) => line.textContent)).toEqual([
      "The contract or its context changed after this analysis.",
      "This analysis has coverage or extraction warnings for the contract or its context; your side may include more.",
    ]);
  });

  it("renders nothing for an earlier analysis, without a confirmed party, or for a legacy report", () => {
    const legacy = {
      source: SOURCE,
      parties: [PROVIDER, CLIENT],
      obligations: [BUILD],
      summary: { payments: { amount: "1,200 GBP" } },
    };
    for (const [result, props] of [
      [attributed(), { latest: false }],
      [attributed(), { party: null }],
      [attributed(), { party: "Northwind Hosting Ltd" }],
      [legacy, {}],
    ] as const) {
      const view = renderSide(result, props);
      expect(screen.queryByRole("region", { name: YOUR_SIDE })).toBeNull();
      view.unmount();
    }
    // Left out, `latest` is false: the card never shows unless the page says this is the latest.
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={attributed()}>
          <Sections result={attributed()} party={CLIENT} />
        </ContractSourceProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("region", { name: YOUR_SIDE })).toBeNull();
    view.unmount();
  });
});
