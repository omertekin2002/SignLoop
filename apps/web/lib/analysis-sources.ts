import { createHash } from "node:crypto";
import {
  ProjectContextRecordSchema,
  type ProjectContextRecord,
} from "@/lib/schemas";
import {
  confirmedRegion,
  withholdUnsupportedComparisons,
} from "@/lib/regional-comparisons";
import {
  contractAnalysisSegments,
  verifyQuote,
  type SourceCitation,
} from "@/lib/source-citations";
import { isNoticePeriodStated } from "@/lib/notice-period";
import { isRenewalStated } from "@/lib/renewal";
import { isPaymentStated } from "@/lib/payment";
import { isTermStated } from "@/lib/term";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  type ListedFact,
} from "@/lib/listed-citations";
import {
  citeKeyDates,
  KEY_DATE_CITATIONS,
  KEY_DATE_EVIDENCE,
  KEY_DATES,
} from "@/lib/key-date-citations";
import {
  attributeObligations,
  obligationTermClaims,
} from "@/lib/obligation-attribution";
import {
  feeTermClaims,
  listedPartiesFrom,
  listedPartiesKey,
  PAYMENT_PARTIES,
  type PaidListedFact,
  paymentParties,
  paymentTermClaims,
  penaltyTermClaims,
} from "@/lib/payment-parties";
import {
  EXIT_RIGHT_HOLDERS,
  exitRightHoldersFrom,
  exitRightTermClaims,
} from "@/lib/exit-rights";
import {
  PROJECT_DIFFERENCES,
  PROJECT_DIFFERENCES_UNVERIFIED,
  verifyProjectDifferences,
  type HeldProjectDocument,
} from "@/lib/project-differences";
import { isRecord } from "@/lib/utils";

const OBLIGATION_ATTRIBUTIONS = "obligation_attributions";

export function contractSourceRevision(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** The report's source identity for a contract's text. */
function sourceIdentity(contractId: string, text: string) {
  return {
    contract_id: contractId.toLowerCase(),
    revision: contractSourceRevision(text),
    index_unit: "unicode-code-points" as const,
  };
}

/**
 * Turns a model's contract quotation into a server-verified citation of that contract's text, or
 * null when verifyQuote does not find it exactly once in the segment it names.
 */
function contractCitationVerifier(contractId: string, text: string) {
  const source = sourceIdentity(contractId, text);
  const segments = contractAnalysisSegments(text);
  return (evidence: unknown): SourceCitation | null => {
    const match = verifyQuote(evidence, segments);
    return match ? { ...source, ...match, status: "verified" as const } : null;
  };
}

/**
 * Always discard model-supplied receipts, even if they claim to be verified. Red flags, the
 * jurisdiction proposal, the cancellation notice period, each cancellation penalty, renewal,
 * payment, each extra fee, the term, each obligation and each key date get server-verified
 * citations instead, each obligation a server-checked party (`obligation_attributions`), the
 * stated payment a server-checked payer and payee (`payment_parties`), and each extra fee and each
 * cancellation penalty with a verified quotation a server-checked payer and payee
 * (`summary.payments.fee_parties`, `summary.cancellation.penalty_parties`). Each exit right gets a
 * server-verified citation and, with one, a server-checked holder
 * (`summary.cancellation.exit_right_holders`).
 */
export function attachAnalysisSources<T extends Record<string, unknown>>(
  result: T,
  contractId: string,
  text: string,
): Omit<T, "proposed_jurisdiction"> & {
  source: {
    contract_id: string;
    revision: string;
    index_unit: "unicode-code-points";
  };
  proposed_jurisdiction: { jurisdiction: string; citation: SourceCitation } | null;
} {
  const source = sourceIdentity(contractId, text);
  const verifiedCitation = contractCitationVerifier(contractId, text);
  const flags = Array.isArray(result.red_flags)
    ? result.red_flags.map((flag: unknown) => {
        if (!flag || typeof flag !== "object" || Array.isArray(flag))
          return flag;
        const {
          citation: _untrusted,
          evidence,
          ...rest
        } = flag as Record<string, unknown>;
        return { ...rest, citation: verifiedCitation(evidence) };
      })
    : undefined;
  // A jurisdiction proposal is kept only with a verified quotation of its governing-law clause.
  // An unverifiable or missing quotation means no proposal, never an unsupported one.
  const proposal = isRecord(result.proposed_jurisdiction)
    ? result.proposed_jurisdiction
    : null;
  const jurisdiction = confirmedRegion(
    typeof proposal?.jurisdiction === "string" ? proposal.jurisdiction : null,
  );
  const proposalCitation = jurisdiction
    ? verifiedCitation(proposal?.evidence)
    : null;
  // Summary facts keep their values either way; only a verified quotation of the clause stating one
  // becomes its citation, and only while the fact is stated. A model-sent citation is never kept.
  const summary = isRecord(result.summary) ? result.summary : null;
  const citeFact = (
    group: string,
    evidenceKey: string,
    citationKey: string,
    stated: (fact: Record<string, unknown>) => boolean,
  ): Record<string, Record<string, unknown>> => {
    const fact = isRecord(summary?.[group]) ? summary[group] : null;
    if (!fact) return {};
    const {
      [evidenceKey]: evidence,
      [citationKey]: _untrusted,
      ...rest
    } = fact;
    return {
      [group]: {
        ...rest,
        [citationKey]: stated(rest) ? verifiedCitation(evidence) : null,
      },
    };
  };
  // Each item of a cited list (penalties, exit rights, fees, obligations) gets the first proposal naming exactly
  // its text whose quotation verifies, returned with that proposal (whose claims, such as who pays a
  // fee or a penalty, are read from it alone). `container` is the object holding the list (`listedContainer`):
  // a summary group, or the report for a root list.
  const verifiedItems = (fact: ListedFact, container: Record<string, unknown>) => {
    const listed = container[fact.list];
    const items = Array.isArray(listed)
      ? listed.filter((item): item is string => typeof item === "string")
      : [];
    const proposals = container[fact.evidence];
    const offered = Array.isArray(proposals) ? proposals.filter(isRecord) : [];
    return [...new Set(items)].flatMap((item) => {
      for (const proposal of offered) {
        if (proposal[fact.item] !== item) continue;
        const citation = verifiedCitation(proposal);
        if (citation) return [{ item, proposal, citation }];
      }
      return [];
    });
  };
  // Proposals for any other text are discarded, a model-sent citation is never kept, and the items
  // themselves are always kept.
  const citeItems = (
    fact: ListedFact,
    container: Record<string, unknown>,
  ): Record<string, unknown> => {
    const {
      [fact.evidence]: _proposals,
      [fact.citations]: _untrusted,
      ...rest
    } = container;
    const citations = verifiedItems(fact, container).map(({ item, citation }) => ({
      [fact.item]: item,
      citation,
    }));
    return { ...rest, [fact.citations]: citations };
  };
  const citeListed = (
    fact: ListedFact & { group: string },
    cited: Record<string, Record<string, unknown>>,
  ) => {
    const group = cited[fact.group];
    return group ? { ...cited, [fact.group]: citeItems(fact, group) } : cited;
  };
  // Exit rights are cited only in a group that mentions them, so a result without them (as reports
  // stored before them are) gains no keys. A model-sent holder list is never kept: it is replaced
  // below, or dropped here.
  const citeExitRights = (cited: Record<string, Record<string, unknown>>) => {
    const group = cited[LISTED_EXIT_RIGHTS.group];
    if (!group) return cited;
    const { [EXIT_RIGHT_HOLDERS]: _untrusted, ...rest } = group;
    const mentioned = [
      LISTED_EXIT_RIGHTS.list,
      LISTED_EXIT_RIGHTS.evidence,
      LISTED_EXIT_RIGHTS.citations,
      EXIT_RIGHT_HOLDERS,
    ].some((key) => key in group);
    return {
      ...cited,
      [LISTED_EXIT_RIGHTS.group]: mentioned
        ? citeItems(LISTED_EXIT_RIGHTS, rest)
        : rest,
    };
  };
  const citedSummary = summary
    ? {
        ...summary,
        ...citeExitRights(
          citeListed(
            LISTED_PENALTIES,
            citeFact(
              "cancellation",
              "notice_evidence",
              "notice_citation",
              isNoticePeriodStated,
            ),
          ),
        ),
        ...citeFact(
          "renewal",
          "renewal_evidence",
          "renewal_citation",
          isRenewalStated,
        ),
        ...citeListed(
          LISTED_FEES,
          citeFact(
            "payments",
            "payment_evidence",
            "payment_citation",
            isPaymentStated,
          ),
        ),
        ...citeFact("term", "term_evidence", "term_citation", isTermStated),
      }
    : null;
  // The words the model claims for a party in who pays what (the payment, every fee and every
  // penalty) and who holds each exit right. Obligations' own claims are added where they are needed.
  const payments = isRecord(summary?.payments) ? summary.payments : null;
  const cancellation = isRecord(summary?.cancellation) ? summary.cancellation : null;
  const payingClaims = [
    ...paymentTermClaims(payments?.payment_evidence),
    ...feeTermClaims(payments?.[LISTED_FEES.evidence]),
    ...penaltyTermClaims(cancellation?.[LISTED_PENALTIES.evidence]),
    ...exitRightTermClaims(cancellation?.[LISTED_EXIT_RIGHTS.evidence]),
  ];
  // Obligations sit at the report's root, so their proposals and citations do too. A result that
  // mentions none of the three fields is left as it is, as a summary without that group is.
  const mentionsObligations = [
    LISTED_OBLIGATIONS.list,
    LISTED_OBLIGATIONS.evidence,
    LISTED_OBLIGATIONS.citations,
  ].some((key) => key in result);
  // Who owes each obligation is decided here too, from the model's claims on its proposals and the
  // verified quotations (attributeObligations); a model-sent `obligation_attributions` is never
  // kept. It can only say a party the quotation supports, or Unclear. Words a who-pays claim gives
  // another party are not trusted for an obligation either.
  const obligations = (() => {
    if (!mentionsObligations) return result;
    const { [OBLIGATION_ATTRIBUTIONS]: _untrusted, ...cited } = citeItems(
      LISTED_OBLIGATIONS,
      result,
    );
    return {
      ...cited,
      [OBLIGATION_ATTRIBUTIONS]: attributeObligations({
        obligations: result[LISTED_OBLIGATIONS.list],
        parties: result.parties,
        obligation_evidence: result[LISTED_OBLIGATIONS.evidence],
        obligation_citations: cited[LISTED_OBLIGATIONS.citations],
      }, payingClaims),
    } as unknown as T;
  })();
  // Key dates sit at the report's root too. Each listed date (by its exact type and date) gets the
  // first proposal naming exactly that date whose quotation verifies; the dates are always kept.
  const mentionsKeyDates = [KEY_DATES, KEY_DATE_EVIDENCE, KEY_DATE_CITATIONS].some(
    (key) => key in obligations,
  );
  const keyDates = (() => {
    if (!mentionsKeyDates) return obligations;
    const {
      [KEY_DATE_EVIDENCE]: proposals,
      [KEY_DATE_CITATIONS]: _untrusted,
      ...rest
    } = obligations as Record<string, unknown>;
    return {
      ...rest,
      [KEY_DATE_CITATIONS]: citeKeyDates(
        rest[KEY_DATES],
        proposals,
        verifiedCitation,
      ),
    } as unknown as T;
  })();
  // Who pays whom on the stated payment is decided here too, from the model's claim on its
  // quotation and the verified quotation (paymentParties); a model-sent `payment_parties` is never
  // kept. Only a result with a payment group gets one. Words claimed for a party by an obligation,
  // the payment, any fee or any penalty all count when deciding whether they name one party.
  const { [PAYMENT_PARTIES]: _untrustedPayer, ...withoutPayer } = keyDates as Record<
    string,
    unknown
  >;
  const citedPayments = isRecord(citedSummary?.payments) ? citedSummary.payments : null;
  const payer = payments
    ? {
        [PAYMENT_PARTIES]: paymentParties({
          payments: {
            ...citedPayments,
            payment_evidence: payments.payment_evidence,
          },
          parties: result.parties,
          obligation_evidence: result[LISTED_OBLIGATIONS.evidence],
          fee_evidence: payments[LISTED_FEES.evidence],
          penalty_evidence: cancellation?.[LISTED_PENALTIES.evidence],
          exit_right_evidence: cancellation?.[LISTED_EXIT_RIGHTS.evidence],
        }),
      }
    : {};
  // Who pays each extra fee and each cancellation penalty: one entry per item with a verified
  // quotation, from the claim on the proposal that verified it (listedPartiesFrom); a model-sent
  // `fee_parties` or `penalty_parties` is never kept: the key is always replaced here.
  const parties = Array.isArray(result.parties)
    ? result.parties.filter((party): party is string => typeof party === "string")
    : [];
  const otherClaims = [
    ...obligationTermClaims(result[LISTED_OBLIGATIONS.evidence]),
    ...payingClaims,
  ];
  const withListedParties = (
    fact: PaidListedFact,
    cited: Record<string, unknown> | null,
  ): Record<string, unknown> | null => {
    const proposed = summary?.[fact.group];
    const group = cited?.[fact.group];
    if (!cited || !isRecord(proposed) || !isRecord(group)) return cited;
    return {
      ...cited,
      [fact.group]: {
        ...group,
        [listedPartiesKey(fact)]: listedPartiesFrom({
          fact,
          items: verifiedItems(fact, proposed).map(({ item, proposal, citation }) => ({
            item,
            quote: citation.quote,
            claim: proposal,
          })),
          parties,
          otherClaims,
        }),
      },
    };
  };
  const paidSummary = withListedParties(
    LISTED_PENALTIES,
    withListedParties(LISTED_FEES, citedSummary),
  );
  // Who holds each exit right: one entry per right with a verified quotation, from the claim on the
  // proposal that verified it (exitRightHoldersFrom). Only a group that mentions exit rights (one
  // `citeExitRights` cited) gets the list.
  const heldSummary = (() => {
    const group = paidSummary?.[LISTED_EXIT_RIGHTS.group];
    if (!paidSummary || !cancellation || !isRecord(group)) return paidSummary;
    if (!(LISTED_EXIT_RIGHTS.citations in group)) return paidSummary;
    return {
      ...paidSummary,
      [LISTED_EXIT_RIGHTS.group]: {
        ...group,
        [EXIT_RIGHT_HOLDERS]: exitRightHoldersFrom({
          items: verifiedItems(LISTED_EXIT_RIGHTS, cancellation).map(
            ({ item, proposal, citation }) => ({ item, quote: citation.quote, claim: proposal }),
          ),
          parties,
          otherClaims,
        }),
      },
    };
  })();
  return {
    ...(withoutPayer as typeof keyDates),
    ...payer,
    source,
    ...(flags ? { red_flags: flags } : {}),
    ...(heldSummary ? { summary: heldSummary as T["summary"] } : {}),
    proposed_jurisdiction:
      jurisdiction && proposalCitation
        ? { jurisdiction, citation: proposalCitation }
        : null,
  };
}

/**
 * Everything the analyze route does to a model result before storing it: extraction-quality
 * warnings from the contract and its context documents lead the coverage notices, regional
 * comparisons are withheld unless a region was confirmed (which is recorded with the report), then
 * model evidence is replaced by server-verified citations and an unverified jurisdiction proposal
 * is dropped. The evaluation harness calls this too, so scored output cannot drift
 * from what users see.
 *
 * `project_context` is server-owned: whatever the model sends under that name is discarded, and
 * `contract.projectContext` (analyzeText's record of the context the prompt held) is stored in its
 * place, only for a contract in a project.
 *
 * `project_differences` keeps only the proposed differences whose contract quotation and project
 * quotation both verify (verifyProjectDifferences), checked against `contract.projectDocuments`, and
 * `project_differences_unverified` counts the rest. Both keys are stored only when the prompt held
 * at least one project document; otherwise the model's proposals are discarded and neither key is
 * stored, so a contract in no project, or in one with nothing to read, is stored as before.
 */
export function finalizeAnalysisResult<
  T extends Record<string, unknown> & { coverage_notices?: readonly string[] },
>(
  result: T,
  contract: {
    id: string;
    text: string;
    extractionWarning?: string | null;
    /** The jurisdiction the user confirmed, as given to analyzeText, or null when none is. */
    region?: string | null;
    /**
     * For a contract in a project, the record of which context documents the prompt held and how
     * much of each (analyzeText's `projectContext`). Leave it out for a contract in no project.
     */
    projectContext?: ProjectContextRecord | null;
    /**
     * What the prompt held of each project document, by label (analyzeText's `projectDocuments`),
     * to verify project quotations against. Used only here, never stored.
     */
    projectDocuments?: readonly HeldProjectDocument[] | null;
  },
  contextDocuments: readonly {
    title: string;
    extractionWarning?: string | null;
  }[] = [],
) {
  const qualityWarnings = [
    contract.extractionWarning,
    ...contextDocuments.map((document) =>
      document.extractionWarning
        ? `${document.title}: ${document.extractionWarning}`
        : null,
    ),
  ].filter((warning): warning is string => Boolean(warning));
  const modelResult: Record<string, unknown> = { ...result };
  delete modelResult.project_context;
  delete modelResult[PROJECT_DIFFERENCES];
  delete modelResult[PROJECT_DIFFERENCES_UNVERIFIED];
  const projectDifferences = contract.projectDocuments?.length
    ? verifyProjectDifferences(
        result,
        contract.projectDocuments,
        contractCitationVerifier(contract.id, contract.text),
      )
    : null;
  return attachAnalysisSources(
    {
      ...(modelResult as T),
      coverage_notices: [...qualityWarnings, ...(result.coverage_notices ?? [])],
      ...withholdUnsupportedComparisons(result.normal_in_region, contract.region),
      comparison_jurisdiction: confirmedRegion(contract.region),
      // Parsed so only the record's own fields are stored: never any context text.
      ...(contract.projectContext
        ? { project_context: ProjectContextRecordSchema.parse(contract.projectContext) }
        : {}),
      ...(projectDifferences ?? {}),
    },
    contract.id,
    contract.text,
  );
}
