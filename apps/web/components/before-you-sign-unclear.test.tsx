import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { get: mocks.get },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

import { BeforeYouSign } from "@/components/before-you-sign";
import { ContractSourceProvider } from "@/components/contract-source";
import type { AnalysisResult } from "@/lib/schemas";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const ANALYSIS_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = { contract_id: CONTRACT_ID, revision: REVISION, index_unit: "unicode-code-points" as const };
const PROVIDER = "Example Studio Ltd";
const CLIENT = "The Client";

const OBLIGATION_QUOTE = "Deliverables are handed over at the end of each month.";
const PAYMENT_QUOTE = "A monthly fee of £1,000 is payable.";
const EXIT_QUOTE = "This agreement may be ended on 30 days' notice.";
const TEXT = `1. ${OBLIGATION_QUOTE} 2. ${PAYMENT_QUOTE} 3. ${EXIT_QUOTE}`;
const OBLIGATION = "Hand over the deliverables each month";
const UNQUOTED = "Keep the work confidential";
const EXIT = "End the agreement on 30 days' notice";

function citation(quote: string) {
  const start = TEXT.indexOf(quote);
  return { ...SOURCE, status: "verified" as const, quote, start, end: start + quote.length };
}

/**
 * A quoted obligation, the payment and an exit right whose stored attributions name no party, an
 * unquoted Unclear obligation, a finding and a question.
 */
const RESULT = {
  source: SOURCE,
  parties: [PROVIDER, CLIENT],
  summary: {
    what_it_is: "A services agreement.",
    payments: {
      amount: "£1,000",
      frequency: "Monthly",
      fees: [],
      payment_citation: citation(PAYMENT_QUOTE),
    },
    term: { start: null, end: null, minimum_term: null },
    renewal: { auto_renew: null, renewal_period: null },
    cancellation: {
      how: "",
      notice_period_days: null,
      notice_period_text: null,
      penalties: [],
      exit_rights: [EXIT],
      exit_right_citations: [{ exit_right: EXIT, citation: citation(EXIT_QUOTE) }],
      exit_right_holders: [{ exit_right: EXIT, held_by: null }],
    },
  },
  payment_parties: { paid_by: null, paid_to: null },
  obligations: [UNQUOTED, OBLIGATION],
  obligation_citations: [{ obligation: OBLIGATION, citation: citation(OBLIGATION_QUOTE) }],
  obligation_attributions: [
    { obligation: UNQUOTED, owed_by: null },
    { obligation: OBLIGATION, owed_by: null },
  ],
  red_flags: [{ type: "Liability", severity: 6, explanation: "", where: null, confidence: 70 }],
  next_actions: { questions_to_ask: ["Who owns the work?"], email_templates: [] },
} as unknown as Partial<AnalysisResult>;

function renderCard({
  result = RESULT,
  askAnalysisId = ANALYSIS_ID as string | null,
  analysisId = null as string | null,
} = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ContractSourceProvider contractId={CONTRACT_ID} analysisId={ANALYSIS_ID} result={result}>
        <BeforeYouSign
          contractId={CONTRACT_ID}
          extractionWarning={null}
          result={result}
          askAnalysisId={askAnalysisId}
          analysisId={analysisId}
        />
      </ContractSourceProvider>
    </QueryClientProvider>,
  );
  return screen.getByRole("region", { name: "Before you sign: what to clarify" });
}

const HEADING = "Unclear who owes, pays or holds this";
const group = (region: HTMLElement) => within(region).getByText(HEADING).closest("section")!;

describe("BeforeYouSign Unclear attributions", () => {
  beforeEach(() => {
    mocks.get.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists each quoted Unclear item between the unverified and unstated groups", () => {
    const region = renderCard();
    expect(
      within(region)
        .getAllByRole("heading", { level: 4 })
        .map((heading) => heading.textContent),
    ).toEqual([
      "Stated without a verified quotation",
      HEADING,
      "Not stated",
      "Findings",
      "Questions to Ask",
    ]);
    const items = within(group(region)).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      `Obligation: ${OBLIGATION}Unclear who owes thisAskView quotation`,
      "Payment: £1,000, MonthlyUnclear who pays thisAskView quotation",
      `Exit right: ${EXIT}Unclear who holds this rightAskView quotation`,
    ]);
    // The unquoted Unclear obligation is listed once, as unverified.
    expect(within(region).getAllByText(UNQUOTED, { exact: false })).toHaveLength(1);
    expect(within(group(region)).queryByText(UNQUOTED, { exact: false })).toBeNull();
  });

  it("gives each an Ask link holding only the ids and an unclear key", () => {
    const region = renderCard();
    const links = within(group(region)).getAllByRole("link");
    expect(
      links.map((link) => [link.getAttribute("aria-label"), link.getAttribute("href")]),
    ).toEqual([
      [
        `Ask who owes, pays or holds Obligation: ${OBLIGATION}`,
        `/dashboard?contract=${CONTRACT_ID}&analysis=${ANALYSIS_ID}&ask=unclear-1`,
      ],
      [
        "Ask who owes, pays or holds Payment: £1,000, Monthly",
        `/dashboard?contract=${CONTRACT_ID}&analysis=${ANALYSIS_ID}&ask=unclear-2`,
      ],
      [
        `Ask who owes, pays or holds Exit right: ${EXIT}`,
        `/dashboard?contract=${CONTRACT_ID}&analysis=${ANALYSIS_ID}&ask=unclear-3`,
      ],
    ]);

    // Without an analysis a chat can name, there are no Ask links, but the quotations still open.
    cleanup();
    const withoutAsk = renderCard({ askAnalysisId: null });
    expect(within(group(withoutAsk)).queryAllByRole("link")).toHaveLength(0);
    expect(within(group(withoutAsk)).getAllByRole("button", { name: /^View quotation of / })).toHaveLength(3);
  });

  it("opens each item's verified quotation in the source text", async () => {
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
        highlight: citation(EXIT_QUOTE),
      },
    });
    const region = renderCard();
    const buttons = within(group(region)).getAllByRole("button", { name: /^View quotation of / });
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "View quotation of obligation 2 (Before you sign)",
      "View quotation of the payment (Before you sign)",
      "View quotation of exit right 1 (Before you sign)",
    ]);

    await userEvent.click(buttons[2]!);
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(
      within(dialog).getByRole("region", { name: "Source passage" }).querySelector("mark"),
    ).toHaveTextContent(EXIT_QUOTE);
    expect(mocks.get).toHaveBeenCalledWith(
      `/contracts/${CONTRACT_ID}/source`,
      expect.objectContaining({
        params: expect.objectContaining({ analysisId: ANALYSIS_ID, flag: "exit-right-0" }),
      }),
    );
  });

  it("offers no decision control on an Unclear item", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ decisions: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const region = renderCard({ analysisId: ANALYSIS_ID });

    await waitFor(() =>
      expect(within(region).getAllByRole("button", { name: /^Record decision on / }).length).toBeGreaterThan(0),
    );
    expect(within(group(region)).queryAllByRole("button", { name: /^Record decision on / })).toHaveLength(0);
    expect(within(group(region)).queryByText(/decision/i)).toBeNull();
  });

  it("shows no group for a report whose attributions all name a party, or that records none", () => {
    const named = {
      ...RESULT,
      payment_parties: { paid_by: CLIENT, paid_to: PROVIDER },
      obligation_attributions: [
        { obligation: UNQUOTED, owed_by: null },
        { obligation: OBLIGATION, owed_by: PROVIDER },
      ],
      summary: {
        ...RESULT.summary!,
        cancellation: {
          ...RESULT.summary!.cancellation,
          exit_right_holders: [{ exit_right: EXIT, held_by: "either" }],
        },
      },
    } as unknown as Partial<AnalysisResult>;
    expect(within(renderCard({ result: named })).queryByText(HEADING)).toBeNull();
    cleanup();

    const legacy = { ...RESULT } as Record<string, unknown>;
    delete legacy.payment_parties;
    delete legacy.obligation_attributions;
    legacy.summary = {
      ...RESULT.summary!,
      cancellation: { ...RESULT.summary!.cancellation, exit_right_holders: undefined },
    };
    expect(
      within(renderCard({ result: legacy as Partial<AnalysisResult> })).queryByText(HEADING),
    ).toBeNull();
  });
});
