import { beforeEach, describe, expect, it, vi } from "vitest";
const { auth, getAnalysisForUser, getContractSourceForUser } = vi.hoisted(
  () => ({
    auth: vi.fn(),
    getAnalysisForUser: vi.fn(),
    getContractSourceForUser: vi.fn(),
  }),
);
vi.mock("@/lib/auth", () => ({ auth }));
// The reads are mocked; the quotation check the route runs on a page it already read is the real
// one, so these tests exercise the same rule the source query applies.
vi.mock("@/lib/server-db", async (importOriginal) => ({
  citationMatchesSourcePage: (await importOriginal<typeof import("@/lib/server-db")>())
    .citationMatchesSourcePage,
  getAnalysisForUser,
  getContractSourceForUser,
}));
import { GET } from "@/app/api/contracts/[id]/source/route";
import {
  attachAnalysisSources,
  contractSourceRevision,
} from "./analysis-sources";
const id = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const analysisId = "22e3e947-f71f-4ecd-a901-adbf24edbb8a";
const revision = contractSourceRevision("A fee applies.");
const params = { params: Promise.resolve({ id }) };
const get = (query = "") =>
  GET(
    new Request(`http://localhost/api/contracts/${id}/source${query}`),
    params,
  );
const finding = `?revision=${revision}&analysisId=${analysisId}&flag=0`;
beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue({ userId: "owner" });
  getContractSourceForUser.mockResolvedValue({
    revision,
    text: "A fee applies.",
    totalCharacters: 14,
    extractionWarning: null,
    highlightMatches: true,
  });
  getAnalysisForUser.mockResolvedValue({
    resultJson: attachAnalysisSources(
      { red_flags: [{ evidence: { quote: "fee", segment: "full" } }] },
      id,
      "A fee applies.",
    ),
  });
});
describe("owner-scoped bounded source endpoint", () => {
  it("requires auth before IDs and queries; never accepts client owner IDs", async () => {
    auth.mockResolvedValue({ userId: null });
    expect((await get("?userId=owner")).status).toBe(401);
    expect(getContractSourceForUser).not.toHaveBeenCalled();
    auth.mockResolvedValue({ userId: "owner" });
    expect((await get("?userId=intruder")).status).toBe(400);
  });
  it("validates contract IDs before reading source data", async () => {
    const response = await GET(
      new Request("http://localhost/api/contracts/not-a-uuid/source"),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(response.status).toBe(404);
    expect(getContractSourceForUser).not.toHaveBeenCalled();
  });
  it("serves a bounded no-store page without requiring an analysis", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      text: "A fee applies.",
      offset: 0,
      nextOffset: null,
      previousOffset: null,
      highlight: null,
    });
    expect(getAnalysisForUser).not.toHaveBeenCalled();
    expect(getContractSourceForUser).toHaveBeenCalledWith({
      userId: "owner",
      contractId: id,
      offset: 0,
      revision: null,
    });
  });
  it.each([
    "?offset=-1",
    "?offset=NaN",
    "?offset=1.2",
    "?offset=1e3",
    "?offset=2147483647",
    "?offset=0&offset=1",
    "?limit=999999",
    "?revision=bad",
    "?flag=0",
    `?analysisId=${analysisId}`,
    `?analysisId=${analysisId}&flag=-1`,
    "?analysisId=bad&flag=0",
    `?analysisId=${analysisId}&flag=Jurisdiction`,
    `?analysisId=${analysisId}&flag=jurisdiction0`,
    `?analysisId=${analysisId}&flag=Notice`,
    `?analysisId=${analysisId}&flag=notice_citation`,
    `?analysisId=${analysisId}&flag=Renewal`,
    `?analysisId=${analysisId}&flag=renewal_citation`,
    `?analysisId=${analysisId}&flag=Payment`,
    `?analysisId=${analysisId}&flag=payments`,
    `?analysisId=${analysisId}&flag=payment_citation`,
    `?analysisId=${analysisId}&flag=Term`,
    `?analysisId=${analysisId}&flag=terms`,
    `?analysisId=${analysisId}&flag=term_citation`,
    `?analysisId=${analysisId}&flag=penalty`,
    `?analysisId=${analysisId}&flag=penalty-`,
    `?analysisId=${analysisId}&flag=penalty-1000`,
    `?analysisId=${analysisId}&flag=penalty--1`,
    `?analysisId=${analysisId}&flag=penalty-0x1`,
    `?analysisId=${analysisId}&flag=Penalty-0`,
    `?analysisId=${analysisId}&flag=penalties-0`,
    `?analysisId=${analysisId}&flag=fee`,
    `?analysisId=${analysisId}&flag=fee-`,
    `?analysisId=${analysisId}&flag=fee-1000`,
    `?analysisId=${analysisId}&flag=fee--1`,
    `?analysisId=${analysisId}&flag=fee-0x1`,
    `?analysisId=${analysisId}&flag=Fee-0`,
    `?analysisId=${analysisId}&flag=fees-0`,
    `?analysisId=${analysisId}&flag=obligation`,
    `?analysisId=${analysisId}&flag=obligation-`,
    `?analysisId=${analysisId}&flag=obligation-1000`,
    `?analysisId=${analysisId}&flag=obligation--1`,
    `?analysisId=${analysisId}&flag=Obligation-0`,
    `?analysisId=${analysisId}&flag=obligations-0`,
    `?analysisId=${analysisId}&flag=key-date`,
    `?analysisId=${analysisId}&flag=key-date-`,
    `?analysisId=${analysisId}&flag=key-date-1000`,
    `?analysisId=${analysisId}&flag=key-date--1`,
    `?analysisId=${analysisId}&flag=Key-date-0`,
    `?analysisId=${analysisId}&flag=key-dates-0`,
    `?analysisId=${analysisId}&flag=keydate-0`,
    `?analysisId=${analysisId}&flag=exit-right`,
    `?analysisId=${analysisId}&flag=exit-right-`,
    `?analysisId=${analysisId}&flag=exit-right-1000`,
    `?analysisId=${analysisId}&flag=exit-right--1`,
    `?analysisId=${analysisId}&flag=Exit-right-0`,
    `?analysisId=${analysisId}&flag=exit-rights-0`,
    `?analysisId=${analysisId}&flag=project-difference`,
    `?analysisId=${analysisId}&flag=project-difference-`,
    `?analysisId=${analysisId}&flag=project-difference-1000`,
    `?analysisId=${analysisId}&flag=project-difference--1`,
    `?analysisId=${analysisId}&flag=Project-difference-0`,
    `?analysisId=${analysisId}&flag=project-differences-0`,
  ])("rejects malformed/unbounded requests: %s", async (query) => {
    expect((await get(query)).status).toBe(400);
    expect(getContractSourceForUser).not.toHaveBeenCalled();
  });
  it("highlights the governing-law quotation behind a jurisdiction proposal", async () => {
    const text = "Governed by the laws of Ontario.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    getAnalysisForUser.mockResolvedValue({
      resultJson: attachAnalysisSources(
        {
          proposed_jurisdiction: {
            jurisdiction: "Ontario",
            evidence: { quote: "laws of Ontario", segment: "full" },
          },
        },
        id,
        text,
      ),
    });
    const response = await get(
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=jurisdiction`,
    );
    expect(response.status).toBe(200);
    expect((await response.json()).highlight).toMatchObject({
      quote: "laws of Ontario",
      start: 16,
      end: 31,
    });
    // A report without a verified proposal has nothing to highlight.
    getAnalysisForUser.mockResolvedValue({
      resultJson: attachAnalysisSources(
        {
          proposed_jurisdiction: {
            jurisdiction: "Ontario",
            evidence: { quote: "laws of Quebec", segment: "full" },
          },
        },
        id,
        text,
      ),
    });
    expect(
      (
        await get(
          `?revision=${sourceRevision}&analysisId=${analysisId}&flag=jurisdiction`,
        )
      ).status,
    ).toBe(422);
  });
  it("highlights the clause stating the cancellation notice period", async () => {
    const text = "Either party may end this agreement on 10 business days' written notice.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (quote: string) =>
      attachAnalysisSources(
        {
          summary: {
            cancellation: {
              how: "Written notice",
              notice_period_days: null,
              notice_period_text: "10 business days",
              notice_evidence: { quote, segment: "full" },
            },
          },
        },
        id,
        text,
      );
    const notice = `?revision=${sourceRevision}&analysisId=${analysisId}&flag=notice`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed("on 10 business days' written notice"),
    });
    const response = await get(notice);
    expect(response.status).toBe(200);
    expect((await response.json()).highlight).toMatchObject({
      quote: "on 10 business days' written notice",
      start: 36,
      end: 71,
    });
    // A paraphrase is not verified, so there is nothing to highlight.
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed("ten business days of notice"),
    });
    expect((await get(notice)).status).toBe(422);
  });
  it("highlights the clause stating renewal", async () => {
    const text = "This agreement renews automatically for successive one-year terms.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (quote: string, autoRenew: boolean | null = true) =>
      attachAnalysisSources(
        {
          summary: {
            renewal: {
              auto_renew: autoRenew,
              renewal_period: null,
              renewal_evidence: { quote, segment: "full" },
            },
          },
        },
        id,
        text,
      );
    const renewal = `?revision=${sourceRevision}&analysisId=${analysisId}&flag=renewal`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed("renews automatically for successive one-year terms"),
    });
    const response = await get(renewal);
    expect(response.status).toBe(200);
    expect((await response.json()).highlight).toMatchObject({
      quote: "renews automatically for successive one-year terms",
      start: 15,
      end: 65,
    });
    // A paraphrase is not verified, and unknown renewal is never cited.
    for (const resultJson of [
      analysed("renews every year"),
      analysed("renews automatically for successive one-year terms", null),
    ]) {
      getAnalysisForUser.mockResolvedValue({ resultJson });
      expect((await get(renewal)).status).toBe(422);
    }
  });
  it("highlights the clause stating the payment amount and frequency", async () => {
    const text = "The Client pays a monthly fee of 1,200 GBP. Late payments accrue interest.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (quote: string, amount: string | null = "1,200 GBP") =>
      attachAnalysisSources(
        {
          summary: {
            payments: {
              amount,
              frequency: null,
              fees: [],
              payment_evidence: { quote, segment: "full" },
            },
          },
        },
        id,
        text,
      );
    const payment = `?revision=${sourceRevision}&analysisId=${analysisId}&flag=payment`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed("The Client pays a monthly fee of 1,200 GBP."),
    });
    const response = await get(payment);
    expect(response.status).toBe(200);
    expect((await response.json()).highlight).toMatchObject({
      quote: "The Client pays a monthly fee of 1,200 GBP.",
      start: 0,
      end: 43,
    });
    // A paraphrase is not verified, and unknown payment is never cited.
    for (const resultJson of [
      analysed("The Client pays 1,200 GBP monthly."),
      analysed("The Client pays a monthly fee of 1,200 GBP.", null),
    ]) {
      getAnalysisForUser.mockResolvedValue({ resultJson });
      expect((await get(payment)).status).toBe(422);
    }
  });
  it("highlights the clause stating the term", async () => {
    const text = "This agreement starts on 1 March 2027 and lasts 24 months. It then renews yearly.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (quote: string, minimumTerm: string | null = "24 months") =>
      attachAnalysisSources(
        {
          summary: {
            term: {
              start: null,
              end: null,
              minimum_term: minimumTerm,
              term_evidence: { quote, segment: "full" },
            },
          },
        },
        id,
        text,
      );
    const term = `?revision=${sourceRevision}&analysisId=${analysisId}&flag=term`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed("This agreement starts on 1 March 2027 and lasts 24 months."),
    });
    const response = await get(term);
    expect(response.status).toBe(200);
    expect((await response.json()).highlight).toMatchObject({
      quote: "This agreement starts on 1 March 2027 and lasts 24 months.",
      start: 0,
      end: 58,
    });
    // A paraphrase is not verified, and an unknown term is never cited.
    for (const resultJson of [
      analysed("The agreement lasts 24 months from 1 March 2027."),
      analysed("This agreement starts on 1 March 2027 and lasts 24 months.", null),
    ]) {
      getAnalysisForUser.mockResolvedValue({ resultJson });
      expect((await get(term)).status).toBe(422);
    }
  });
  it("highlights the clause stating a cancellation penalty, by the penalty's index", async () => {
    const text = "Leaving early costs two months' fees. Unreturned kit is charged at cost.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (penaltyEvidence: { penalty: string; quote: string }[]) =>
      attachAnalysisSources(
        {
          summary: {
            cancellation: {
              how: "In writing",
              notice_period_days: null,
              penalties: ["Two months' fees", "Kit charged at cost"],
              penalty_evidence: penaltyEvidence.map((proposal) => ({ ...proposal, segment: "full" })),
            },
          },
        },
        id,
        text,
      );
    const penalty = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=penalty-${index}`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { penalty: "Kit charged at cost", quote: "Unreturned kit is charged at cost." },
        { penalty: "Two months' fees", quote: "Leaving early costs two months' fees." },
      ]),
    });
    const first = await get(penalty(0));
    expect(first.status).toBe(200);
    expect((await first.json()).highlight).toMatchObject({
      quote: "Leaving early costs two months' fees.",
      start: 0,
      end: 37,
    });
    const second = await get(penalty(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "Unreturned kit is charged at cost.",
      start: 38,
    });
    // An index past the end has no citation.
    expect((await get(penalty(2))).status).toBe(422);
    // Nor does a penalty whose quotation is a paraphrase, or one quoted under other text.
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { penalty: "Two months' fees", quote: "Leaving early costs 2 months' fees." },
        { penalty: "Kit charged at Cost", quote: "Unreturned kit is charged at cost." },
      ]),
    });
    expect((await get(penalty(0))).status).toBe(422);
    expect((await get(penalty(1))).status).toBe(422);
  });
  it("highlights the clause stating an exit right, by the right's index", async () => {
    const text = "Either party may stop the renewal. The Client may end this agreement early.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    getAnalysisForUser.mockResolvedValue({
      resultJson: attachAnalysisSources(
        {
          summary: {
            cancellation: {
              how: "In writing",
              notice_period_days: null,
              penalties: [],
              exit_rights: ["Either party may stop the renewal", "The Client may end it early"],
              exit_right_evidence: [
                { exit_right: "The Client may end it early", quote: "The Client may end this agreement early.", segment: "full" },
                { exit_right: "Either party may stop the renewal", quote: "Either party may stop the renewal.", segment: "full" },
              ],
            },
          },
        },
        id,
        text,
      ),
    });
    const right = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=exit-right-${index}`;
    const first = await get(right(0));
    expect(first.status).toBe(200);
    expect((await first.json()).highlight).toMatchObject({
      quote: "Either party may stop the renewal.",
      start: 0,
    });
    const second = await get(right(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "The Client may end this agreement early.",
      start: 35,
    });
    expect((await get(right(2))).status).toBe(422);
  });
  it("highlights the clause stating an obligation, by the obligation's index", async () => {
    const text = "The Provider hosts the website. The Client gives the Provider access. Late invoices cost 50 GBP.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (
      obligationEvidence: { obligation: string; quote: string }[],
    ) =>
      attachAnalysisSources(
        {
          summary: {
            payments: {
              amount: null,
              frequency: null,
              fees: ["Late fee of 50 GBP"],
              fee_evidence: [{ fee: "Late fee of 50 GBP", quote: "Late invoices cost 50 GBP.", segment: "full" }],
            },
          },
          obligations: ["Host the website", "Give the Provider access"],
          obligation_evidence: obligationEvidence.map((proposal) => ({ ...proposal, segment: "full" })),
        },
        id,
        text,
      );
    const obligation = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=obligation-${index}`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { obligation: "Give the Provider access", quote: "The Client gives the Provider access." },
        { obligation: "Host the website", quote: "The Provider hosts the website." },
      ]),
    });
    const first = await get(obligation(0));
    expect(first.status).toBe(200);
    expect((await first.json()).highlight).toMatchObject({
      quote: "The Provider hosts the website.",
      start: 0,
      end: 31,
    });
    const second = await get(obligation(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "The Client gives the Provider access.",
      start: 32,
    });
    // The fee's own quotation is still served beside the obligations'.
    const fee = await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=fee-0`);
    expect(fee.status).toBe(200);
    expect((await fee.json()).highlight).toMatchObject({ quote: "Late invoices cost 50 GBP." });
    // An index past the end has no citation, nor does an obligation index used as a penalty's.
    expect((await get(obligation(2))).status).toBe(422);
    expect(
      (await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=penalty-1`)).status,
    ).toBe(422);
    // Nor does an obligation whose quotation is a paraphrase, or one quoted under other text.
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { obligation: "Host the website", quote: "The Provider runs the website." },
        { obligation: "give the Provider access", quote: "The Client gives the Provider access." },
      ]),
    });
    expect((await get(obligation(0))).status).toBe(422);
    expect((await get(obligation(1))).status).toBe(422);
  });
  it("highlights the clause stating a key date, by the date's index", async () => {
    const text = "The fees are reviewed on 1 April. The agreement renews on 1 January 2027. Members keep their kit.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (
      keyDateEvidence: { type: string; date: string; quote: string }[],
    ) =>
      attachAnalysisSources(
        {
          key_dates: [
            { type: "PRICE_REVIEW", date: "1 April", derived_from: null },
            { type: "RENEWAL", date: "2027-01-01", derived_from: null },
          ],
          key_date_evidence: keyDateEvidence.map((proposal) => ({ ...proposal, segment: "full" })),
          obligations: ["Keep the kit"],
          obligation_evidence: [{ obligation: "Keep the kit", quote: "Members keep their kit.", segment: "full" }],
        },
        id,
        text,
      );
    const keyDate = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=key-date-${index}`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { type: "RENEWAL", date: "2027-01-01", quote: "The agreement renews on 1 January 2027." },
        { type: "PRICE_REVIEW", date: "1 April", quote: "The fees are reviewed on 1 April." },
      ]),
    });
    const first = await get(keyDate(0));
    expect(first.status).toBe(200);
    expect((await first.json()).highlight).toMatchObject({
      quote: "The fees are reviewed on 1 April.",
      start: 0,
      end: 33,
    });
    const second = await get(keyDate(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "The agreement renews on 1 January 2027.",
      start: 34,
    });
    // The obligation's own quotation is still served beside the key dates'.
    const obligation = await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=obligation-0`);
    expect(obligation.status).toBe(200);
    expect((await obligation.json()).highlight).toMatchObject({ quote: "Members keep their kit." });
    // An index past the end has no citation, nor does a key-date index used as an obligation's.
    expect((await get(keyDate(2))).status).toBe(422);
    expect(
      (await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=obligation-1`)).status,
    ).toBe(422);
    // Nor does a date whose quotation is a paraphrase, or one quoted under another type or date.
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { type: "PRICE_REVIEW", date: "1 April", quote: "Fees are reviewed every April." },
        { type: "OTHER", date: "2027-01-01", quote: "The agreement renews on 1 January 2027." },
        { type: "RENEWAL", date: "1 January 2027", quote: "The agreement renews on 1 January 2027." },
      ]),
    });
    expect((await get(keyDate(0))).status).toBe(422);
    expect((await get(keyDate(1))).status).toBe(422);
  });
  it("highlights a project difference's contract quotation, by the difference's index, never its project quotation", async () => {
    const text = "The Client pays 1,200 GBP monthly. Delivery is due on 1 June.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const contractCitation = (quote: string) => {
      const start = text.indexOf(quote);
      return {
        contract_id: id,
        revision: sourceRevision,
        index_unit: "unicode-code-points",
        status: "verified",
        quote,
        start,
        end: start + Array.from(quote).length,
      };
    };
    const difference = (quote: string) => ({
      topic: "Topic",
      contract_says: "The contract says one thing.",
      project_says: "The project says another.",
      contract_citation: contractCitation(quote),
      project_citation: { document_id: "doc-1", title: "Client brief", quote: "Delivery in May." },
    });
    getAnalysisForUser.mockResolvedValue({
      resultJson: {
        ...attachAnalysisSources({}, id, text),
        project_differences: [
          // A leftover proposal: not a stored difference, so it has no quotation to open.
          {
            topic: "Topic",
            contract_says: "x",
            project_says: "y",
            contract_evidence: { quote: "The Client pays", segment: "full" },
            project_evidence: { quote: "Delivery in May.", document: "project-context-1" },
          },
          difference("Delivery is due on 1 June."),
          difference("The Client pays 1,200 GBP monthly."),
        ],
      },
    });
    const ref = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=project-difference-${index}`;
    const second = await get(ref(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "Delivery is due on 1 June.",
      start: 35,
    });
    const third = await get(ref(2));
    expect(third.status).toBe(200);
    expect((await third.json()).highlight).toMatchObject({
      quote: "The Client pays 1,200 GBP monthly.",
      start: 0,
    });
    expect((await get(ref(0))).status).toBe(422);
    expect((await get(ref(3))).status).toBe(422);
  });
  it("highlights the clause stating an extra fee, by the fee's index", async () => {
    const text = "Late invoices cost 50 GBP. Set-up costs 300 GBP. The Client pays 1,200 GBP monthly.";
    const sourceRevision = contractSourceRevision(text);
    getContractSourceForUser.mockResolvedValue({
      revision: sourceRevision,
      text,
      totalCharacters: Array.from(text).length,
      extractionWarning: null,
      highlightMatches: true,
    });
    const analysed = (feeEvidence: { fee: string; quote: string }[]) =>
      attachAnalysisSources(
        {
          summary: {
            payments: {
              amount: "1,200 GBP",
              frequency: "Monthly",
              fees: ["Late fee of 50 GBP", "Set-up fee of 300 GBP"],
              fee_evidence: feeEvidence.map((proposal) => ({ ...proposal, segment: "full" })),
              payment_evidence: { quote: "The Client pays 1,200 GBP monthly.", segment: "full" },
            },
          },
        },
        id,
        text,
      );
    const fee = (index: number) =>
      `?revision=${sourceRevision}&analysisId=${analysisId}&flag=fee-${index}`;
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { fee: "Set-up fee of 300 GBP", quote: "Set-up costs 300 GBP." },
        { fee: "Late fee of 50 GBP", quote: "Late invoices cost 50 GBP." },
      ]),
    });
    const first = await get(fee(0));
    expect(first.status).toBe(200);
    expect((await first.json()).highlight).toMatchObject({
      quote: "Late invoices cost 50 GBP.",
      start: 0,
      end: 26,
    });
    const second = await get(fee(1));
    expect(second.status).toBe(200);
    expect((await second.json()).highlight).toMatchObject({
      quote: "Set-up costs 300 GBP.",
      start: 27,
    });
    // The payment's own quotation is still served beside the fees'.
    const payment = await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=payment`);
    expect(payment.status).toBe(200);
    expect((await payment.json()).highlight).toMatchObject({
      quote: "The Client pays 1,200 GBP monthly.",
    });
    // An index past the end has no citation, nor does a fee index used as a penalty's.
    expect((await get(fee(2))).status).toBe(422);
    expect(
      (await get(`?revision=${sourceRevision}&analysisId=${analysisId}&flag=penalty-0`)).status,
    ).toBe(422);
    // Nor does a fee whose quotation is a paraphrase, or one quoted under other text.
    getAnalysisForUser.mockResolvedValue({
      resultJson: analysed([
        { fee: "Late fee of 50 GBP", quote: "Late invoices cost fifty GBP." },
        { fee: "Set-up fee of 300 gbp", quote: "Set-up costs 300 GBP." },
      ]),
    });
    expect((await get(fee(0))).status).toBe(422);
    expect((await get(fee(1))).status).toBe(422);
  });
  it("returns the same 404 for missing, deleted, or unowned contracts", async () => {
    auth.mockResolvedValue({ userId: "intruder" });
    getContractSourceForUser.mockResolvedValue(null);
    expect((await get()).status).toBe(404);
    expect(getContractSourceForUser).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "intruder" }),
    );
  });
  it("does not return replacement text on a historical revision mismatch", async () => {
    getContractSourceForUser.mockResolvedValue({
      revision: contractSourceRevision("replacement"),
      text: null,
      totalCharacters: 11,
    });
    const response = await get(finding);
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).not.toContain('"text"');
  });
  it("returns an honest empty state", async () => {
    getContractSourceForUser.mockResolvedValue({
      revision: contractSourceRevision(""),
      text: "",
      totalCharacters: 0,
      extractionWarning: null,
    });
    expect(await (await get()).json()).toMatchObject({
      text: "",
      totalCharacters: 0,
      nextOffset: null,
    });
  });
  it("paginates by Unicode code points and pins the expected revision", async () => {
    getContractSourceForUser.mockResolvedValue({
      revision,
      text: "😀".repeat(6000),
      totalCharacters: 20000,
      extractionWarning: "Scanned content missing",
    });
    const response = await get(`?offset=6000&revision=${revision}`);
    expect(await response.json()).toMatchObject({
      offset: 6000,
      nextOffset: 12000,
      previousOffset: 0,
      extractionWarning: "Scanned content missing",
    });
  });
  it("rejects past-the-end pages", async () => {
    expect((await get("?offset=14")).status).toBe(416);
  });
  it("returns only the server-verified saved finding as a highlight", async () => {
    const response = await get(finding);
    expect(await response.json()).toMatchObject({
      highlight: { quote: "fee", start: 2, end: 5, revision, contract_id: id },
    });
    expect(getAnalysisForUser).toHaveBeenCalledWith("owner", id, analysisId);
    // The report and the page are read together; a quotation inside the page is checked against
    // it, so the source is read once, pinned to the report's contract and revision.
    expect(getContractSourceForUser).toHaveBeenCalledExactlyOnceWith({
      userId: "owner",
      contractId: id,
      offset: 0,
      revision,
      analysisId,
    });
  });
  it("withholds highlights on other pages", async () => {
    getContractSourceForUser.mockResolvedValue({
      revision,
      text: "elsewhere",
      totalCharacters: 10000,
      extractionWarning: null,
      highlightMatches: true,
    });
    expect(await (await get(finding + "&offset=6000")).json()).toMatchObject({
      highlight: null,
    });
    // A quotation outside the page is checked by the source query itself.
    expect(getContractSourceForUser).toHaveBeenCalledTimes(2);
    expect(getContractSourceForUser).toHaveBeenLastCalledWith(
      expect.objectContaining({
        offset: 6000,
        revision,
        analysisId,
        citation: expect.objectContaining({ quote: "fee", start: 2, end: 5 }),
      }),
    );
  });
  it("refuses a quotation outside the page that the source query cannot verify", async () => {
    getContractSourceForUser
      .mockResolvedValueOnce({
        revision,
        text: "elsewhere",
        totalCharacters: 10000,
        extractionWarning: null,
        highlightMatches: false,
      })
      .mockResolvedValueOnce({
        revision,
        text: "elsewhere",
        totalCharacters: 10000,
        extractionWarning: null,
        highlightMatches: false,
      });
    expect((await get(finding + "&offset=6000")).status).toBe(422);
  });
  it.each([
    ["is deleted", null, 404],
    [
      "changes",
      {
        revision: contractSourceRevision("replacement"),
        text: null,
        totalCharacters: 11,
        extractionWarning: null,
        highlightMatches: false,
      },
      409,
    ],
  ])(
    "answers %s between the page and the quotation's own check with its own error",
    async (_label, checked, status) => {
      getContractSourceForUser
        .mockResolvedValueOnce({
          revision,
          text: "elsewhere",
          totalCharacters: 10000,
          extractionWarning: null,
          highlightMatches: false,
        })
        .mockResolvedValueOnce(checked);
      expect((await get(finding + "&offset=6000")).status).toBe(status);
    },
  );
  it("fails closed for legacy/forged reports without invalidating the report", async () => {
    getAnalysisForUser.mockResolvedValue({
      resultJson: {
        red_flags: [
          { where: "fee", citation: { status: "verified", quote: "fee" } },
        ],
      },
    });
    expect((await get(finding)).status).toBe(422);
    // The page read alongside the report is never checked against an unverified quotation.
    expect(getContractSourceForUser).not.toHaveBeenCalledWith(
      expect.objectContaining({ citation: expect.anything() }),
    );
  });
  it("does not navigate a deleted or unowned report", async () => {
    getAnalysisForUser.mockResolvedValue(null);
    expect((await get(finding)).status).toBe(404);
    expect(getContractSourceForUser).not.toHaveBeenCalledWith(
      expect.objectContaining({ citation: expect.anything() }),
    );
  });
  it.each([
    ["other text at its offsets", { text: "A tax applies.", totalCharacters: 14 }],
    ["offsets past the end of the text", { text: "A fee", totalCharacters: 4 }],
  ])("rechecks the quotation against the page: refuses %s", async (_label, page) => {
    getContractSourceForUser.mockResolvedValue({
      revision,
      extractionWarning: null,
      // The page's own text decides; this flag is the source query's, unused for an in-page check.
      highlightMatches: true,
      ...page,
    });
    expect((await get(finding)).status).toBe(422);
    expect(getContractSourceForUser).toHaveBeenCalledOnce();
  });
  it("handles report deletion between the two database reads", async () => {
    getContractSourceForUser.mockResolvedValue(null);
    expect((await get(finding)).status).toBe(404);
  });
});
