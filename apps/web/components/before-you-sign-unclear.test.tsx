import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ get: vi.fn(), toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { get: mocks.get },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

import { BeforeYouSign } from "@/components/before-you-sign";
import type { StoredClarifyDecision } from "@/components/clarify-decisions";
import { unclearDecisionKey } from "@/lib/clarify-keys";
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

const DECISIONS_URL = `/api/contracts/${CONTRACT_ID}/decisions`;
const EXIT_KEY = unclearDecisionKey("exit-right", citation(EXIT_QUOTE));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stored(overrides: Partial<StoredClarifyDecision> = {}): StoredClarifyDecision {
  return {
    id: "aaaaaaaa-0000-4000-8000-000000000001",
    contractId: CONTRACT_ID,
    analysisId: ANALYSIS_ID,
    itemKey: EXIT_KEY,
    sourceRevision: REVISION,
    state: "resolved",
    reason: "",
    itemLabel: `Exit right: ${EXIT}`,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...overrides,
  };
}

function requests(fetchMock: ReturnType<typeof vi.fn>, method: string) {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === method)
    .map(([url, init]) => ({
      url: String(url),
      body: (init as RequestInit | undefined)?.body
        ? JSON.parse(String((init as RequestInit).body))
        : undefined,
    }));
}

const HEADING = "Unclear who owes, pays or holds this";
const group = (region: HTMLElement) => within(region).getByText(HEADING).closest("section")!;
/** The Unclear exit right's own list item, the group's third. */
const exitItem = (region: HTMLElement) =>
  group(region).querySelectorAll<HTMLElement>(":scope > ul > li")[2]!;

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
        .getAllByRole("heading", { level: 3 })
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
      `Obligation: ${OBLIGATION}Unclear who owes thisAskView quotationDraft a clarification question on Obligation: ${OBLIGATION}`,
      "Payment: £1,000, MonthlyUnclear who pays thisAskView quotationDraft a clarification question on Payment: £1,000, Monthly",
      `Exit right: ${EXIT}Unclear who holds this rightAskView quotationDraft a clarification question on Exit right: ${EXIT}`,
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

    await userEvent.setup({ delay: null }).click(buttons[2]!);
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

  it("offers a decision control on each Unclear item, named by its kind and value", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ decisions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const region = renderCard({ analysisId: ANALYSIS_ID });

    await waitFor(() =>
      expect(
        within(group(region)).getAllByRole("button", { name: /^Record decision on / }),
      ).toHaveLength(3),
    );
    expect(
      within(group(region))
        .getAllByRole("button", { name: /^Record decision on / })
        .map((button) => button.textContent),
    ).toEqual([
      `Record decision on Obligation: ${OBLIGATION}`,
      "Record decision on Payment: £1,000, Monthly",
      `Record decision on Exit right: ${EXIT}`,
    ]);
  });

  it("records, edits and removes a decision on an Unclear item by its unclear key", async () => {
    const user = userEvent.setup({ delay: null });
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ decisions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const region = renderCard({ analysisId: ANALYSIS_ID });
    const name = `Exit right: ${EXIT}`;

    await user.click(
      await within(group(region)).findByRole("button", { name: `Record decision on ${name}` }),
    );
    const form = screen.getByRole("form", { name: `Your decision on ${name}` });
    await user.click(within(form).getByRole("radio", { name: "Still open" }));
    await user.type(
      within(form).getByLabelText(`Reason for your decision on ${name}`),
      "Asked who can end it.",
    );
    const saved = stored({ state: "open", reason: "Asked who can end it." });
    fetchMock.mockResolvedValueOnce(json(saved));
    await user.click(within(form).getByRole("button", { name: `Save decision on ${name}` }));

    expect(requests(fetchMock, "PUT")).toEqual([
      {
        url: DECISIONS_URL,
        body: {
          analysisId: ANALYSIS_ID,
          itemKey: EXIT_KEY,
          state: "open",
          reason: "Asked who can end it.",
          itemLabel: name,
          expectedUpdatedAt: null,
        },
      },
    ]);
    const item = () => exitItem(region);
    expect(await within(item()).findByText("Asked who can end it.")).toBeInTheDocument();
    expect(within(item()).getByText("Still open")).toBeInTheDocument();

    await user.click(within(item()).getByRole("button", { name: `Edit decision on ${name}` }));
    const edit = screen.getByRole("form", { name: `Your decision on ${name}` });
    await user.click(within(edit).getByRole("radio", { name: "Resolved" }));
    fetchMock.mockResolvedValueOnce(
      json({ ...saved, state: "resolved", updatedAt: "2026-12-04T11:00:00.000Z" }),
    );
    await user.click(within(edit).getByRole("button", { name: `Save decision on ${name}` }));
    expect(requests(fetchMock, "PUT")[1]!.body).toMatchObject({
      itemKey: EXIT_KEY,
      state: "resolved",
      expectedUpdatedAt: saved.updatedAt,
    });
    expect(await within(item()).findByText("Resolved")).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(json({ success: true }));
    await user.click(within(item()).getByRole("button", { name: `Remove decision on ${name}` }));
    expect(requests(fetchMock, "DELETE")).toEqual([
      {
        url: `${DECISIONS_URL}/${saved.id}`,
        body: { expectedUpdatedAt: "2026-12-04T11:00:00.000Z" },
      },
    ]);
    expect(
      await within(item()).findByRole("button", { name: `Record decision on ${name}` }),
    ).toBeInTheDocument();
  });

  it("shows a saved decision on its Unclear item, not under earlier decisions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ decisions: [stored({ reason: "They hold it." })] })),
    );
    const region = renderCard({ analysisId: ANALYSIS_ID });
    const item = exitItem(region);
    expect(await within(item).findByText("They hold it.")).toBeInTheDocument();
    expect(within(region).queryByText(/Decisions from earlier analyses/)).toBeNull();
  });

  it("lists a saved decision as earlier once a re-analysis names the item's party", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ decisions: [stored({ reason: "They hold it." })] })),
    );
    const named = {
      ...RESULT,
      summary: {
        ...RESULT.summary!,
        cancellation: {
          ...RESULT.summary!.cancellation,
          exit_right_holders: [{ exit_right: EXIT, held_by: CLIENT }],
        },
      },
    } as unknown as Partial<AnalysisResult>;
    const region = renderCard({ result: named, analysisId: ANALYSIS_ID });
    expect(
      await within(region).findByText("Decisions from earlier analyses (1)"),
    ).toBeInTheDocument();
    expect(within(group(region)).queryByText("They hold it.")).toBeNull();
  });

  it("gives an ambiguous Unclear item no control and says why", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ decisions: [] })));
    const twice = {
      ...RESULT,
      obligations: [UNQUOTED, OBLIGATION, `${OBLIGATION} again`],
      obligation_citations: [
        { obligation: OBLIGATION, citation: citation(OBLIGATION_QUOTE) },
        { obligation: `${OBLIGATION} again`, citation: citation(OBLIGATION_QUOTE) },
      ],
      obligation_attributions: [
        { obligation: UNQUOTED, owed_by: null },
        { obligation: OBLIGATION, owed_by: null },
        { obligation: `${OBLIGATION} again`, owed_by: null },
      ],
    } as unknown as Partial<AnalysisResult>;
    const region = renderCard({ result: twice, analysisId: ANALYSIS_ID });
    await waitFor(() =>
      expect(
        within(group(region)).getAllByRole("button", { name: /^Record decision on / }),
      ).toHaveLength(2),
    );
    expect(
      within(group(region)).getAllByText(
        "Appears more than once in this analysis, so a decision can't be attached.",
      ),
    ).toHaveLength(2);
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
  describe("SignLoop's clarification draft", () => {
    const LABEL =
      "Drafted by SignLoop from a fixed template, not by the analysis. Check and edit it before you send it. Edits stay in this browser and aren't saved. Not legal advice.";
    const disclosure = (region: HTMLElement) =>
      within(exitItem(region)).getByRole("button", {
        name: `Draft a clarification question on Exit right: ${EXIT}`,
      });

    it("offers one closed disclosure per Unclear item, after its other controls", () => {
      const region = renderCard();
      const buttons = within(group(region)).getAllByRole("button", {
        name: /^Draft a clarification question on /,
      });
      expect(buttons).toHaveLength(3);
      for (const button of buttons) {
        expect(button).toHaveAttribute("aria-expanded", "false");
      }
      expect(within(region).queryByText(LABEL)).toBeNull();
      expect(within(region).queryByRole("textbox")).toBeNull();
      // Last in its item, after the Ask link and the quotation button.
      const item = exitItem(region);
      const controls = [...item.querySelectorAll("a, button")];
      expect(controls.at(-1)).toBe(disclosure(region));
    });

    it("opens a labelled, editable draft quoting the clause and naming the parties", async () => {
      const user = userEvent.setup({ delay: null });
      const region = renderCard();
      await user.click(disclosure(region));
      expect(disclosure(region)).toHaveAttribute("aria-expanded", "true");
      const item = exitItem(region);
      expect(within(item).getByText(LABEL)).toBeVisible();
      const subject = within(item).getByRole("textbox", {
        name: `Subject of the clarification question on Exit right: ${EXIT}`,
      });
      const body = within(item).getByRole("textbox", {
        name: `Message of the clarification question on Exit right: ${EXIT}`,
      });
      expect(subject).toHaveValue(
        "Question before signing: who holds this right to end the agreement",
      );
      expect((body as HTMLTextAreaElement).value).toContain(`"${EXIT_QUOTE}"`);
      expect((body as HTMLTextAreaElement).value).toContain(
        `Which party holds this right to end the agreement? Could you confirm whether it is ${PROVIDER}, ${CLIENT} or both, and name that party in the clause?`,
      );
      // Its own panel, not one of the analysis's draft emails, and only this item's.
      expect(within(group(region)).getAllByRole("textbox")).toHaveLength(2);

      await user.click(disclosure(region));
      expect(within(region).queryByText(LABEL)).toBeNull();
    });

    it("copies the subject and the edited body, and says so", async () => {
      const user = userEvent.setup({ delay: null });
      const region = renderCard();
      await user.click(disclosure(region));
      const item = exitItem(region);
      const body = within(item).getByRole("textbox", { name: /^Message of / });
      await user.clear(body);
      await user.type(body, "Who can end it?");
      await user.click(
        within(item).getByRole("button", {
          name: `Copy clarification question on Exit right: ${EXIT}`,
        }),
      );
      expect(await navigator.clipboard.readText()).toBe(
        "Subject: Question before signing: who holds this right to end the agreement\n\nWho can end it?",
      );
      expect(
        await within(item).findByRole("button", {
          name: `Copied clarification question on Exit right: ${EXIT}`,
        }),
      ).toBeInTheDocument();
      expect(within(item).getByRole("status")).toHaveTextContent("Copied to clipboard");
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    it("shows an error when the clipboard refuses", async () => {
      const user = userEvent.setup({ delay: null });
      vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
      mocks.toastError.mockReset();
      const region = renderCard();
      await user.click(disclosure(region));
      await user.click(within(exitItem(region)).getByRole("button", { name: /^Copy / }));
      await waitFor(() =>
        expect(mocks.toastError).toHaveBeenCalledWith("Could not copy to the clipboard."),
      );
      expect(within(exitItem(region)).queryByRole("button", { name: /^Copied / })).toBeNull();
    });

    it("is the same whatever decision is recorded on the item", async () => {
      const user = userEvent.setup({ delay: null });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(json({ decisions: [stored({ reason: "The Client holds it." })] })),
      );
      const region = renderCard({ analysisId: ANALYSIS_ID });
      expect(await within(exitItem(region)).findByText("The Client holds it.")).toBeInTheDocument();
      await user.click(disclosure(region));
      const body = within(exitItem(region)).getByRole("textbox", { name: /^Message of / });
      expect((body as HTMLTextAreaElement).value).not.toContain("holds it.");
      expect((body as HTMLTextAreaElement).value).toContain(`"${EXIT_QUOTE}"`);
    });

    it("offers no draft without a verified quotation", () => {
      const region = renderCard();
      // The unquoted Unclear obligation is listed as unverified, with no draft.
      const unverified = within(region)
        .getByText("Stated without a verified quotation")
        .closest("section")!;
      expect(
        within(unverified).queryByRole("button", { name: /^Draft a clarification question/ }),
      ).toBeNull();
    });
  });
});
