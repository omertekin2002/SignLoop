import {
  ProjectDifferenceProposalSchema,
  type ProjectDifference,
  type ProjectDifferenceProposal,
} from "@/lib/schemas";
import {
  createQuoteMatcher,
  normalizeQuotation,
  type SourceCitation,
} from "@/lib/source-citations";
import { isRecord } from "@/lib/utils";

/**
 * Where a contract departs from its project's documents: the model proposes differences, each with
 * a contract quotation and a project quotation (`project_differences` in buildAnalysisPrompt), and
 * the server keeps only those whose two quotations it can verify. Proposals the server cannot read
 * or verify, and repeats, are counted in `project_differences_unverified`, never stored.
 */
export const PROJECT_DIFFERENCES = "project_differences";
export const PROJECT_DIFFERENCES_UNVERIFIED = "project_differences_unverified";
/** The most differences one prompt asks for. */
export const MAX_PROMPT_PROJECT_DIFFERENCES = 8;
/** The most differences one analysis stores, after a long contract's sections are combined. */
export const MAX_PROJECT_DIFFERENCES = 12;

/** The label the prompt gives the `index`th (from 0) project context document. */
export const projectContextLabel = (index: number) =>
  `project-context-${index + 1}`;

/**
 * What the prompt held of one project context document, kept in memory only and never stored: its
 * label, id and title, and the contiguous pieces of its text the prompt held. The pieces are split
 * wherever the prompt held an omission marker for it, so a quotation found in one piece never spans
 * omitted text.
 */
export type HeldProjectDocument = {
  label: string;
  id: string | null;
  title: string;
  pieces: string[];
};

export type ProjectDifferenceProposals = {
  project_differences: ProjectDifferenceProposal[];
  project_differences_unverified: number;
};

/**
 * Reads the model's `project_differences` from its parsed answer: the well-formed proposals, with
 * only the fields a proposal has (any model-sent citation is dropped), and how many entries were
 * malformed. Null when the answer has no such key. A value other than a list holds no proposals.
 */
export function readProjectDifferenceProposals(
  value: unknown,
): ProjectDifferenceProposals | null {
  if (value === undefined) return null;
  const entries = Array.isArray(value) ? value : [];
  const proposals: ProjectDifferenceProposal[] = [];
  let malformed = 0;
  for (const entry of entries) {
    const parsed = ProjectDifferenceProposalSchema.safeParse(entry);
    if (parsed.success) proposals.push(parsed.data);
    else malformed += 1;
  }
  return {
    project_differences: proposals,
    project_differences_unverified: malformed,
  };
}

/**
 * The model's answer with its `project_differences` read (readProjectDifferenceProposals) and the
 * server-owned count set in place of whatever the model sent. An answer without proposals has
 * neither key.
 */
export function withProjectDifferenceProposals(parsed: unknown): unknown {
  if (!isRecord(parsed)) return parsed;
  const {
    [PROJECT_DIFFERENCES]: value,
    [PROJECT_DIFFERENCES_UNVERIFIED]: _untrusted,
    ...rest
  } = parsed as Record<string, unknown>;
  const read = readProjectDifferenceProposals(value);
  return read ? { ...rest, ...read } : rest;
}

const quoteKey = (quote: string) =>
  normalizeQuotation(quote).trim().toLowerCase();

/** Two proposals or stored items repeat each other when they quote the same two passages. */
function differenceKey(
  label: string,
  projectQuote: string,
  contractQuote: string,
) {
  return `${label}|${quoteKey(projectQuote)}|${quoteKey(contractQuote)}`;
}

/**
 * Carries a long contract's section proposals into the combined result, as fact quotations are:
 * the merge model never sees or writes them. Proposals are kept in document order, a repeat is
 * dropped and counted, and sections' own counts are added up. Every other proposal is carried:
 * MAX_PROJECT_DIFFERENCES applies only once both quotations are verified (verifyProjectDifferences),
 * so proposals that fail there never take the place of a later section's verifiable one. A
 * section proposes at most MAX_PROMPT_PROJECT_DIFFERENCES, so this is bounded by the section cap.
 * Empty when no section answered with the key.
 */
export function carriedProjectDifferences(
  sections: readonly {
    project_differences?: readonly unknown[] | undefined;
    project_differences_unverified?: number | undefined;
  }[],
): Partial<ProjectDifferenceProposals> {
  if (!sections.some((section) => section.project_differences !== undefined)) {
    return {};
  }
  const seen = new Set<string>();
  const kept: ProjectDifferenceProposal[] = [];
  let unverified = sections.reduce(
    (total, section) => total + (section.project_differences_unverified ?? 0),
    0,
  );
  for (const section of sections) {
    for (const entry of section.project_differences ?? []) {
      const parsed = ProjectDifferenceProposalSchema.safeParse(entry);
      if (!parsed.success) {
        unverified += 1;
        continue;
      }
      const proposal = parsed.data;
      const key = differenceKey(
        proposal.project_evidence.document,
        proposal.project_evidence.quote,
        proposal.contract_evidence.quote,
      );
      if (seen.has(key)) {
        unverified += 1;
        continue;
      }
      seen.add(key);
      kept.push(proposal);
    }
  }
  return {
    project_differences: kept,
    project_differences_unverified: unverified,
  };
}

/**
 * Verifies the proposals in a model result against the contract and what the prompt held of each
 * project document. A difference is stored only when its contract quotation verifies as a red
 * flag's does (`verifyContractQuote`) and its project quotation is found, with the same forgiving
 * of whitespace and quotation marks as `createQuoteMatcher`, inside one piece the prompt held of the
 * document its label names. An item that fails either check, names a label the prompt held no
 * document under, or repeats an earlier stored item is dropped and counted, on top of the count the
 * result already carries. At most MAX_PROJECT_DIFFERENCES are stored.
 */
export function verifyProjectDifferences(
  result: Record<string, unknown>,
  held: readonly HeldProjectDocument[],
  verifyContractQuote: (evidence: unknown) => SourceCitation | null,
): {
  project_differences: ProjectDifference[];
  project_differences_unverified: number;
} {
  const read = readProjectDifferenceProposals(result[PROJECT_DIFFERENCES]);
  const carried = result[PROJECT_DIFFERENCES_UNVERIFIED];
  let unverified =
    (typeof carried === "number" && Number.isInteger(carried) && carried > 0
      ? carried
      : 0) + (read?.project_differences_unverified ?? 0);
  const documents = new Map(
    held.map((document) => [
      document.label,
      {
        document,
        matchers: document.pieces.map((piece) => createQuoteMatcher(piece)),
      },
    ]),
  );
  const seen = new Set<string>();
  const stored: ProjectDifference[] = [];
  for (const proposal of read?.project_differences ?? []) {
    const { project_evidence: projectEvidence } = proposal;
    const target = documents.get(projectEvidence.document);
    const contractCitation = verifyContractQuote(proposal.contract_evidence);
    const projectFound =
      target?.matchers.some((matches) => matches(projectEvidence.quote)) ??
      false;
    if (!target || !contractCitation || !projectFound) {
      unverified += 1;
      continue;
    }
    const key = differenceKey(
      projectEvidence.document,
      projectEvidence.quote,
      contractCitation.quote,
    );
    if (seen.has(key)) {
      unverified += 1;
      continue;
    }
    seen.add(key);
    if (stored.length >= MAX_PROJECT_DIFFERENCES) continue;
    stored.push({
      topic: proposal.topic,
      contract_says: proposal.contract_says,
      project_says: proposal.project_says,
      contract_citation: contractCitation,
      project_citation: {
        document_id: target.document.id,
        title: target.document.title,
        quote: projectEvidence.quote,
      },
    });
  }
  return {
    project_differences: stored,
    project_differences_unverified: unverified,
  };
}
