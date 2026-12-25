import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { get: mocks.get },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

import {
  ContractSourceProvider,
  ExitRightsSource,
} from "@/components/contract-source";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points" as const,
};
const RENEWAL_QUOTE =
  "This agreement renews unless either party gives 60 days' written notice before the end of the term.";
const EARLY_QUOTE = "If the Client ends this agreement early, the Client must pay two months' fees.";
const TEXT = `3. Term. ${RENEWAL_QUOTE} ${EARLY_QUOTE}`;
const RENEWAL = "Either party may stop the renewal with 60 days' notice";
const EARLY = "The Client may end the agreement early";
const PROVIDER = "Example Studio Ltd";
const CLIENT = "The Client";
const NOTE =
  "Who holds each right is this analysis's reading of the quoted clause, not legal advice; check it against the quotation.";

function citation(quote: string) {
  const start = TEXT.indexOf(quote);
  return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
}

function renderRights(cancellation: Record<string, unknown>, party: string | null = null) {
  const result = { source: SOURCE, parties: [PROVIDER, CLIENT], summary: { cancellation } };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
        <ExitRightsSource report={result} party={party} />
      </ContractSourceProvider>
    </QueryClientProvider>,
  );
}

const view = (index: number) => ({ name: `View matched quotation of exit right ${index + 1}` });

describe("ExitRightsSource", () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });

  it("shows each right with its holder line, then its own quotation, and opens it in the source", async () => {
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
        highlight: citation(EARLY_QUOTE),
      },
    });
    renderRights({
      exit_rights: [RENEWAL, EARLY],
      // Listed in the other order, so nothing depends on position.
      exit_right_citations: [
        { exit_right: EARLY, citation: citation(EARLY_QUOTE) },
        { exit_right: RENEWAL, citation: citation(RENEWAL_QUOTE) },
      ],
      exit_right_holders: [
        { exit_right: EARLY, held_by: CLIENT },
        { exit_right: RENEWAL, held_by: "either" },
      ],
    });

    expect(screen.getAllByText(NOTE)).toHaveLength(1);
    const [first, second] = screen.getAllByRole("listitem");
    expect(within(first!).getByText(RENEWAL)).toBeInTheDocument();
    const either = within(first!).getByText("Either party");
    expect(either.previousElementSibling?.textContent).toBe(RENEWAL);
    expect(within(first!).getByText(`“${RENEWAL_QUOTE}”`).tagName).toBe("BLOCKQUOTE");
    expect(within(second!).getByText(`Held by ${CLIENT}`)).toBeInTheDocument();
    expect(within(second!).getByText(`“${EARLY_QUOTE}”`).tagName).toBe("BLOCKQUOTE");

    await userEvent.setup({ delay: null }).click(within(second!).getByRole("button", view(1)));
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent(EARLY_QUOTE);
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: { offset: 0, revision: REVISION, analysisId: ANALYSIS_ID, flag: "exit-right-1" },
      }),
    );
  });

  it("marks a right without a verified quotation, with no holder line and never another right's quotation", () => {
    renderRights({
      exit_rights: [RENEWAL, EARLY],
      exit_right_citations: [{ exit_right: EARLY, citation: citation(EARLY_QUOTE) }],
      exit_right_holders: [{ exit_right: EARLY, held_by: CLIENT }],
    });
    const [first, second] = screen.getAllByRole("listitem");
    expect(within(first!).getByText("No verified quotation")).toBeInTheDocument();
    expect(within(first!).queryByText(/^(Held by .*|Either party|Unclear who holds this right)$/)).toBeNull();
    expect(within(first!).queryByRole("button")).not.toBeInTheDocument();
    expect(within(second!).getByRole("button", view(1))).toBeInTheDocument();
    expect(document.querySelectorAll("blockquote")).toHaveLength(1);
  });

  it("speaks to the confirmed party", () => {
    renderRights(
      {
        exit_rights: [RENEWAL, EARLY],
        exit_right_citations: [
          { exit_right: RENEWAL, citation: citation(RENEWAL_QUOTE) },
          { exit_right: EARLY, citation: citation(EARLY_QUOTE) },
        ],
        exit_right_holders: [
          { exit_right: RENEWAL, held_by: "either" },
          { exit_right: EARLY, held_by: CLIENT },
        ],
      },
      CLIENT,
    );
    expect(screen.getByText("Either party, including you")).toBeInTheDocument();
    expect(screen.getByText("You hold this right")).toBeInTheDocument();
  });

  it.each([[undefined], [[]], [["  "]], ["not a list"]])(
    "renders nothing without listed rights: %j",
    (exitRights) => {
      const { container } = renderRights({ exit_rights: exitRights, exit_right_holders: [] });
      expect(container).toBeEmptyDOMElement();
    },
  );
});
