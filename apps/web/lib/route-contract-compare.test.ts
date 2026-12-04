import { afterEach, describe, expect, it, vi } from "vitest";

const {
  auth,
  getContractWithLatestAnalysisForUser,
  getAnalysisForUser,
  listClarifyDecisionsForUser,
  claimGenerationOperation,
  claimChatAdmission,
  getInferenceQuota,
  analyzeText,
} = vi.hoisted(() => ({
  auth: vi.fn(),
  getContractWithLatestAnalysisForUser: vi.fn(),
  getAnalysisForUser: vi.fn(),
  listClarifyDecisionsForUser: vi.fn(),
  claimGenerationOperation: vi.fn(),
  claimChatAdmission: vi.fn(),
  getInferenceQuota: vi.fn(),
  analyzeText: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
// Only the owner-scoped reads exist here: any other database call (a write, a quota claim) would
// fail the test, and the quota helpers are spies that must stay untouched.
vi.mock("@/lib/server-db", () => ({
  getContractWithLatestAnalysisForUser,
  getAnalysisForUser,
  listClarifyDecisionsForUser,
  claimGenerationOperation,
  claimChatAdmission,
  getInferenceQuota,
}));
vi.mock("@/lib/analysis", () => ({ analyzeText }));
vi.mock("@/lib/llm-client", () => {
  throw new Error("The compare route must not load a model client");
});

import { GET } from "@/app/api/contracts/[id]/compare/route";
import { contractSourceRevision } from "@/lib/analysis-sources";
import { questionDecisionKey } from "@/lib/clarify-keys";
import { compareDrafts } from "@/lib/draft-comparison";

const OWNER = "owner";
const LATER_ID = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const EARLIER_ID = "5b0c7f36-8d0a-4f8e-9a52-0f5d9a3c1e21";
const FOREIGN_ID = "9f1d2c3b-4a5e-4f60-8172-839405162738";
const TEXT = "Either party may terminate on 30 days' written notice.";
const LATER_TEXT = "Either party may terminate on 60 days' written notice.";

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (id: string, query: string) =>
  new Request(`http://localhost/api/contracts/${id}/compare${query}`);

type StoredContract = {
  id: string;
  text: string | null;
  extractionWarning: string | null;
  /** Defaults to ANALYZED with an analysis, DRAFT without one. */
  status?: string;
  analysis: { id: string; createdAt: string; resultJson: Record<string, unknown> } | null;
};

const stored: Record<string, StoredContract> = {
  [EARLIER_ID]: {
    id: EARLIER_ID,
    text: TEXT,
    extractionWarning: null,
    analysis: {
      id: "aaaaaaaa-0000-4000-8000-000000000001",
      createdAt: "2026-11-01T10:00:00.000Z",
      resultJson: {
        summary: { cancellation: { notice_period_days: 30 } },
        red_flags: [{ type: "Short notice", severity: 6, explanation: "Only 30 days." }],
        next_actions: { questions_to_ask: ["Can notice be longer?"] },
      },
    },
  },
  [LATER_ID]: {
    id: LATER_ID,
    text: LATER_TEXT,
    extractionWarning: "Page 2 was blank.",
    analysis: {
      id: "aaaaaaaa-0000-4000-8000-000000000002",
      createdAt: "2026-11-20T10:00:00.000Z",
      resultJson: {
        summary: { cancellation: { notice_period_days: 60 } },
        red_flags: [],
        next_actions: { questions_to_ask: [] },
      },
    },
  },
};

type StoredDecision = {
  userId: string;
  contractId: string;
  id: string;
  itemKey: string;
  sourceRevision: string;
  state: "resolved" | "accepted" | "open";
  reason: string;
  itemLabel: string;
  analysisId: string | null;
  createdAt: string;
  updatedAt: string;
};

/** The database as the owner sees it: their contracts only; anyone else sees none of them. */
function useDatabase(
  contracts: Record<string, StoredContract> = stored,
  decisions: StoredDecision[] = [],
) {
  listClarifyDecisionsForUser.mockImplementation(async (userId: string, contractId: string) => {
    if (userId !== OWNER || !contracts[contractId]) return null;
    return decisions
      .filter((row) => row.userId === userId && row.contractId === contractId)
      .map(({ userId: _owner, ...row }) => row);
  });
  getContractWithLatestAnalysisForUser.mockImplementation(
    async (userId: string, contractId: string) => {
      const contract = userId === OWNER ? contracts[contractId] : undefined;
      if (!contract) return null;
      return {
        id: contract.id,
        userId: OWNER,
        projectId: null,
        title: "Draft",
        status: contract.status ?? (contract.analysis ? "ANALYZED" : "DRAFT"),
        text: contract.text,
        extractionWarning: contract.extractionWarning,
        confirmedJurisdiction: null,
        revision: "2026-11-20T10:00:00.000000",
        createdAt: "2026-11-01T09:00:00.000Z",
        updatedAt: "2026-11-20T10:00:00.000Z",
        latestAnalysis: contract.analysis ? { id: contract.analysis.id } : null,
      };
    },
  );
  getAnalysisForUser.mockImplementation(
    async (userId: string, contractId: string, analysisId: string) => {
      const contract = userId === OWNER ? contracts[contractId] : undefined;
      if (!contract?.analysis || contract.analysis.id !== analysisId) return null;
      return {
        ...contract.analysis,
        contractId,
        riskBadge: "MEDIUM",
        llmProvider: null,
        llmModel: null,
        llmPromptTokens: null,
        llmCompletionTokens: null,
        processingTimeMs: null,
      };
    },
  );
}

function expectNoModelOrQuota() {
  expect(analyzeText).not.toHaveBeenCalled();
  expect(claimGenerationOperation).not.toHaveBeenCalled();
  expect(claimChatAdmission).not.toHaveBeenCalled();
  expect(getInferenceQuota).not.toHaveBeenCalled();
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("GET /api/contracts/[id]/compare", () => {
  it("returns 401 without touching the database when signed out", async () => {
    auth.mockResolvedValue({ userId: null });

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(401);
    expect(getContractWithLatestAnalysisForUser).not.toHaveBeenCalled();
  });

  it("compares the owner's two drafts from their latest analyses, read-only", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    useDatabase();

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    const earlier = stored[EARLIER_ID]!;
    const later = stored[LATER_ID]!;
    expect(body).toEqual(
      compareDrafts(
        {
          contractId: EARLIER_ID,
          text: earlier.text,
          extractionWarning: null,
          status: "ANALYZED",
          analysis: earlier.analysis!,
        },
        {
          contractId: LATER_ID,
          text: later.text,
          extractionWarning: later.extractionWarning,
          status: "ANALYZED",
          analysis: later.analysis!,
        },
      ),
    );
    expect(body).toMatchObject({
      earlier: { contractId: EARLIER_ID, analysisId: earlier.analysis!.id, stale: false },
      later: {
        contractId: LATER_ID,
        analysisId: later.analysis!.id,
        coverageGaps: [{ label: "Text extraction", text: "Page 2 was blank." }],
        stale: false,
      },
      partial: true,
      facts: [
        {
          kind: "notice",
          status: "changed",
          before: { value: { days: 30, text: null }, quotation: null },
          after: { value: { days: 60, text: null }, quotation: null },
        },
      ],
      findings: { notReflagged: [{ type: "Short notice" }] },
      questions: { noLongerAsked: ["Can notice be longer?"] },
    });
    expect(getContractWithLatestAnalysisForUser).toHaveBeenCalledWith(OWNER, EARLIER_ID);
    expect(getContractWithLatestAnalysisForUser).toHaveBeenCalledWith(OWNER, LATER_ID);
    expect(getAnalysisForUser).toHaveBeenCalledWith(OWNER, EARLIER_ID, earlier.analysis!.id);
    expect(getAnalysisForUser).toHaveBeenCalledWith(OWNER, LATER_ID, later.analysis!.id);
    expect(listClarifyDecisionsForUser).toHaveBeenCalledWith(OWNER, EARLIER_ID);
    expect(listClarifyDecisionsForUser).toHaveBeenCalledWith(OWNER, LATER_ID);
    expectNoModelOrQuota();
  });

  it("attaches the owner's decisions on each draft's items, and never another user's", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    const withSource = (contract: StoredContract): StoredContract => ({
      ...contract,
      analysis: {
        ...contract.analysis!,
        resultJson: {
          ...contract.analysis!.resultJson,
          source: {
            contract_id: contract.id,
            revision: contractSourceRevision(contract.text!),
            index_unit: "unicode-code-points",
          },
        },
      },
    });
    const later: StoredContract = withSource({
      ...stored[LATER_ID]!,
      extractionWarning: null,
      analysis: {
        ...stored[LATER_ID]!.analysis!,
        resultJson: {
          ...stored[LATER_ID]!.analysis!.resultJson,
          next_actions: { questions_to_ask: ["Can notice be longer?"] },
        },
      },
    });
    const earlier = withSource(stored[EARLIER_ID]!);
    const questionKey = questionDecisionKey("Can notice be longer?");
    const row = (
      userId: string,
      contractId: string,
      text: string,
      reason: string,
    ): StoredDecision => ({
      userId,
      contractId,
      id: `${reason.length}-${contractId.slice(0, 4)}`,
      itemKey: questionKey,
      sourceRevision: contractSourceRevision(text),
      state: "open",
      reason,
      itemLabel: "Can notice be longer?",
      analysisId: null,
      createdAt: "2026-11-21T10:00:00.000Z",
      updatedAt: "2026-11-21T10:00:00.000Z",
    });
    const owners = row(OWNER, EARLIER_ID, TEXT, "Ask for 60 days.");
    useDatabase({ [EARLIER_ID]: earlier, [LATER_ID]: later }, [
      owners,
      // Another user's row, even on the same contract id, is never read.
      row("intruder", LATER_ID, LATER_TEXT, "Someone else's words."),
    ]);

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.later.canCarryDecisions).toBe(true);
    expect(body.questions.unchanged).toEqual(["Can notice be longer?"]);
    expect(body.questionItems.unchanged).toEqual([
      {
        earlier: {
          text: "Can notice be longer?",
          itemKey: questionKey,
          decision: { id: owners.id, state: "open", reason: "Ask for 60 days.", updatedAt: owners.updatedAt },
        },
        later: { text: "Can notice be longer?", itemKey: questionKey, decision: null },
      },
    ]);
    // The later draft didn't flag the earlier finding again; it is keyed, with no decision.
    expect(body.findings.notReflagged).toEqual([
      expect.objectContaining({
        type: "Short notice",
        itemKey: expect.stringMatching(/^v1:finding:/),
        decision: null,
      }),
    ]);
    // Additive: neither draft lists an Unclear item, so every group is empty.
    expect(body.unclear).toEqual({ paired: [], textRemoved: [], noLongerUnclear: [], new: [] });
    expect(JSON.stringify(body)).not.toContain("Someone else's words.");
    expect(listClarifyDecisionsForUser.mock.calls).toEqual([
      [OWNER, EARLIER_ID],
      [OWNER, LATER_ID],
    ]);
    expectNoModelOrQuota();
  });

  it("returns 404 when a contract is deleted before its decisions are read", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    useDatabase();
    listClarifyDecisionsForUser.mockImplementation(async (_userId: string, contractId: string) =>
      contractId === EARLIER_ID ? null : [],
    );

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Contract not found" });
  });

  /** A contract whose latest analysis read `analysedText`, stored with `currentText`. */
  const sourced = (
    contract: StoredContract,
    analysedText: string,
    currentText: string,
  ): StoredContract => ({
    ...contract,
    text: currentText,
    extractionWarning: null,
    analysis: {
      ...contract.analysis!,
      resultJson: {
        ...contract.analysis!.resultJson,
        source: {
          contract_id: contract.id,
          revision: contractSourceRevision(analysedText),
          index_unit: "unicode-code-points",
        },
      },
    },
  });

  it.each([
    ["earlier", EARLIER_ID],
    ["later", LATER_ID],
  ] as const)(
    "marks the %s side stale, and the comparison partial, when its analysis read older text",
    async (side, staleId) => {
      auth.mockResolvedValue({ userId: OWNER });
      const fresh = (id: string) => sourced(stored[id]!, stored[id]!.text!, stored[id]!.text!);
      useDatabase({
        [EARLIER_ID]: fresh(EARLIER_ID),
        [LATER_ID]: fresh(LATER_ID),
        // Re-uploaded before text was write-once: the analysis says £10, the text now says £100.
        [staleId]: sourced(stored[staleId]!, "The fee is £10.", "The fee is £100."),
      });

      const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.partial).toBe(true);
      expect(body.earlier.stale).toBe(side === "earlier");
      expect(body.later.stale).toBe(side === "later");
      expectNoModelOrQuota();
    },
  );

  it("is not partial when both analyses read their contracts' current text", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    const fresh = (id: string) => sourced(stored[id]!, stored[id]!.text!, stored[id]!.text!);
    useDatabase({ [EARLIER_ID]: fresh(EARLIER_ID), [LATER_ID]: fresh(LATER_ID) });

    const body = await (
      await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID))
    ).json();

    expect(body.earlier.stale).toBe(false);
    expect(body.later.stale).toBe(false);
    expect(body.partial).toBe(false);
  });

  it.each([
    ["earlier", EARLIER_ID],
    ["later", LATER_ID],
  ] as const)(
    "marks the %s side stale when its contract's status is not ANALYZED",
    async (side, staleId) => {
      auth.mockResolvedValue({ userId: OWNER });
      const fresh = (id: string) => sourced(stored[id]!, stored[id]!.text!, stored[id]!.text!);
      useDatabase({
        [EARLIER_ID]: fresh(EARLIER_ID),
        [LATER_ID]: fresh(LATER_ID),
        [staleId]: { ...fresh(staleId), status: "DRAFT" },
      });

      const body = await (
        await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID))
      ).json();

      expect(body.partial).toBe(true);
      expect(body.earlier.stale).toBe(side === "earlier");
      expect(body.later.stale).toBe(side === "later");
    },
  );

  it.each([
    ["the later draft is another user's", FOREIGN_ID, EARLIER_ID],
    ["the earlier draft is another user's", LATER_ID, FOREIGN_ID],
  ])("returns the same 404 when %s", async (_label, id, earlierId) => {
    auth.mockResolvedValue({ userId: OWNER });
    // The foreign contract exists, but only for its own owner.
    useDatabase();
    getContractWithLatestAnalysisForUser.mockImplementation(
      async (userId: string, contractId: string) =>
        contractId === FOREIGN_ID || userId !== OWNER
          ? null
          : {
              id: contractId,
              text: stored[contractId]!.text,
              extractionWarning: null,
              latestAnalysis: { id: stored[contractId]!.analysis!.id },
            },
    );

    const response = await GET(request(id, `?earlier=${earlierId}`), params(id));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Contract not found" });
    expect(getContractWithLatestAnalysisForUser).toHaveBeenCalledWith(OWNER, FOREIGN_ID);
    expectNoModelOrQuota();
  });

  it("answers another user exactly as it answers an unknown id", async () => {
    useDatabase();
    auth.mockResolvedValue({ userId: "intruder" });
    const foreign = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));
    auth.mockResolvedValue({ userId: OWNER });
    const unknown = await GET(request(LATER_ID, `?earlier=${FOREIGN_ID}`), params(LATER_ID));

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.json()).toEqual(await unknown.json());
  });

  it.each([
    ["has no analysis", { analysis: null }],
    ["has no text", { text: null }],
    ["has only whitespace", { text: " \n\t " }],
  ])("returns 404 when the earlier draft %s", async (_label, change) => {
    auth.mockResolvedValue({ userId: OWNER });
    useDatabase({ ...stored, [EARLIER_ID]: { ...stored[EARLIER_ID]!, ...change } });

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Contract not found" });
    expectNoModelOrQuota();
  });

  it("returns 404 when the later draft has no analysis", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    useDatabase({ ...stored, [LATER_ID]: { ...stored[LATER_ID]!, analysis: null } });

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(404);
  });

  it("returns 404 when the latest analysis disappears between the two reads", async () => {
    auth.mockResolvedValue({ userId: OWNER });
    useDatabase();
    getAnalysisForUser.mockResolvedValue(null);

    const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(LATER_ID));

    expect(response.status).toBe(404);
  });

  it.each(["not-a-uuid", `${LATER_ID}-extra`, "../../etc/passwd"])(
    "returns 404 for the contract id %j without querying the database",
    async (id) => {
      auth.mockResolvedValue({ userId: OWNER });

      const response = await GET(request(LATER_ID, `?earlier=${EARLIER_ID}`), params(id));

      expect(response.status).toBe(404);
      expect(getContractWithLatestAnalysisForUser).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a missing earlier", ""],
    ["an empty earlier", "?earlier="],
    ["a malformed earlier", "?earlier=not-a-uuid"],
    ["two earlier values", `?earlier=${EARLIER_ID}&earlier=${EARLIER_ID}`],
    ["an unknown parameter", `?earlier=${EARLIER_ID}&analysis=latest`],
    ["the same id", `?earlier=${LATER_ID}`],
    ["the same id in other case", `?earlier=${LATER_ID.toUpperCase()}`],
  ])("returns 400 for %s without querying the database", async (_label, query) => {
    auth.mockResolvedValue({ userId: OWNER });

    const response = await GET(request(LATER_ID, query), params(LATER_ID));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.any(String) });
    expect(getContractWithLatestAnalysisForUser).not.toHaveBeenCalled();
    expect(getAnalysisForUser).not.toHaveBeenCalled();
    expect(listClarifyDecisionsForUser).not.toHaveBeenCalled();
  });
});
