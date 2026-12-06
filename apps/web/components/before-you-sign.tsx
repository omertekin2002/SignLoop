import { useId, useMemo, type ReactNode } from "react";
import Link from "next/link";
import { ClipboardCheck, MessagesSquare } from "lucide-react";
import {
  clarifyBeforeSigning,
  NO_VERIFIED_QUOTATION,
  NOT_SPECIFIED,
  quotationStatusLine,
  UNCLEAR_ATTRIBUTIONS_HEADING,
  UNCLEAR_KIND_LABELS,
  type ClarifyChecklist,
  type ClarifyUnclearAttribution,
} from "@/lib/analysis-clarify";
import {
  askAboutItemHref,
  findingItemKey,
  questionItemKey,
  unclearItemKey,
  unstatedItemKey,
  unverifiedItemKey,
  type ClarifyItemKey,
} from "@/lib/clarify-ask";
import type { AnalysisResult } from "@/lib/schemas";
import {
  CONTRACT_SECTION_TARGET,
  contractSectionTarget,
} from "@/lib/contract-sections";
import {
  ClarifyDecisions,
  type ClarifyDecisionItem,
  type ClarifyDecisionsView,
} from "@/components/clarify-decisions";
import { SourceQuotationLink } from "@/components/contract-source";
import {
  followSectionLink,
  useContractSectionDisclosure,
} from "@/components/contract-section-disclosure";
import { UnclearClarificationDraft } from "@/components/unclear-clarification-draft";
import { unclearClarificationDraft } from "@/lib/unclear-clarification";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

/** The id of a finding in the Findings and draft emails card, which the checklist links to. */
export function findingAnchor(number: number): string {
  return `finding-${number}`;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

const MARKER =
  "ml-2 inline-block rounded border border-border px-2 py-0.5 text-xs text-muted-foreground";

/**
 * How an Unclear item is named on its quotation button: its kind, numbered by its position in its
 * stored list as its own section numbers it ("obligation 2"), or "the payment".
 */
function unclearNoun(item: ClarifyUnclearAttribution): string {
  const noun = UNCLEAR_KIND_LABELS[item.kind].toLowerCase();
  const index =
    typeof item.ref === "string" ? /-(\d+)$/.exec(item.ref)?.[1] : undefined;
  return index === undefined ? `the ${noun}` : `${noun} ${Number(index) + 1}`;
}

/**
 * Opens a new saved chat about this item with an editable question drafted from it. The link holds
 * only the contract's and analysis's ids and the item's key; the label names the item.
 */
function AskLink({
  contractId,
  analysisId,
  itemKey,
  label,
}: {
  contractId: string;
  analysisId: string;
  itemKey: ClarifyItemKey;
  label: string;
}) {
  return (
    <Link
      href={askAboutItemHref(contractId, analysisId, itemKey)}
      aria-label={label}
      className="ml-2 inline-flex items-center gap-1 rounded text-xs text-highlight underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <MessagesSquare className="h-3 w-3" aria-hidden="true" />
      Ask
    </Link>
  );
}

/**
 * What to clarify before signing, from the same checklist as the brief's "Before you sign: what to
 * clarify" section (`clarifyBeforeSigning`): coverage gaps, stated facts without a verified
 * quotation, quoted items whose party is Unclear (each opening its quotation in the source text),
 * facts not stated, findings (each linking to its entry in the Findings and draft emails card) and
 * the analysis's questions. Built from the stored analysis the page already holds; it never says there is nothing to clarify.
 *
 * With `askAnalysisId` (the analysis shown, given only when the contract has text a chat can read),
 * every item except coverage gaps gets an Ask link. Coverage gaps get none: a chat reads the same
 * extracted text, so it cannot see what the analysis did not.
 *
 * Each Unclear item also offers SignLoop's own editable clarification draft
 * (`unclearClarificationDraft`), closed by default and kept apart from the analysis's draft emails.
 *
 * With `analysisId` (the analysis shown, whether or not a chat can read the contract), every keyed
 * item also takes the owner's own decision (`ClarifyDecisions`), and decisions that no longer attach
 * to an item are listed at the end. Decisions never change the items, their order, their
 * severities or their Ask links.
 */
export function BeforeYouSign({
  contractId,
  extractionWarning,
  result,
  askAnalysisId = null,
  analysisId = null,
}: {
  contractId: string;
  extractionWarning: string | null;
  result: Partial<AnalysisResult> | null;
  askAnalysisId?: string | null;
  analysisId?: string | null;
}) {
  const checklist = useMemo(
    () =>
      clarifyBeforeSigning({ contractId, extractionWarning, resultJson: result }),
    [contractId, extractionWarning, result],
  );
  const card = (decisions: ClarifyDecisionsView | null) => (
    <ChecklistCard
      contractId={contractId}
      checklist={checklist}
      result={result}
      askAnalysisId={askAnalysisId}
      decisions={decisions}
    />
  );
  return analysisId ? (
    <ClarifyDecisions
      contractId={contractId}
      analysisId={analysisId}
      result={result}
      checklist={checklist}
    >
      {card}
    </ClarifyDecisions>
  ) : (
    card(null)
  );
}

function ChecklistCard({
  contractId,
  checklist,
  result,
  askAnalysisId,
  decisions,
}: {
  contractId: string;
  checklist: ClarifyChecklist;
  result: Partial<AnalysisResult> | null;
  askAnalysisId: string | null;
  decisions: ClarifyDecisionsView | null;
}) {
  const status = quotationStatusLine(checklist);
  const titleId = useId();
  const disclosure = useContractSectionDisclosure();
  // SignLoop's template, from the stored report alone: no confirmed party, decision or note.
  const drafts = useMemo(
    () =>
      checklist.unclear.map((item) =>
        unclearClarificationDraft(item, result, contractId),
      ),
    [checklist, result, contractId],
  );
  const decide = (item: ClarifyDecisionItem) => decisions?.control(item) ?? null;
  const ask = (itemKey: ClarifyItemKey, label: string) =>
    askAnalysisId ? (
      <AskLink
        contractId={contractId}
        analysisId={askAnalysisId}
        itemKey={itemKey}
        label={label}
      />
    ) : null;

  return (
    <Card
      {...contractSectionTarget("beforeYouSign")}
      role="region"
      aria-labelledby={titleId}
      className={CONTRACT_SECTION_TARGET}
    >
      <CardHeader>
        <CardTitle as="h2" id={titleId} className="flex items-center gap-2">
          <ClipboardCheck className="h-5 w-5" aria-hidden="true" />
          Before you sign: what to clarify
        </CardTitle>
        <CardDescription>
          What to clarify, built from this analysis. The full facts and
          findings are in the cards below.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 text-sm">
        {decisions?.notice}

        {checklist.coverageGaps.length > 0 && (
          <Group title="Coverage gaps">
            <ul className="space-y-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3">
              {checklist.coverageGaps.map((gap, index) => (
                <li key={index}>
                  <span className="text-highlight">{gap.label}:</span>{" "}
                  {gap.text}
                </li>
              ))}
            </ul>
          </Group>
        )}

        {status ? (
          <p>{status}</p>
        ) : (
          checklist.unverified.length > 0 && (
            <Group title="Stated without a verified quotation">
              <ul className="list-disc space-y-2 pl-5">
                {checklist.unverified.map((fact, index) => (
                  <li key={index}>
                    <span className="font-medium">{fact.fact}:</span>{" "}
                    {fact.value}
                    <span className={MARKER}>{NO_VERIFIED_QUOTATION}</span>
                    {ask(
                      unverifiedItemKey(index),
                      `Ask about ${fact.fact}: ${fact.value}`,
                    )}
                    {decide({
                      group: "unverified",
                      index,
                      label: `${fact.fact}: ${fact.value}`,
                      name: `${fact.fact}: ${fact.value}`,
                    })}
                  </li>
                ))}
              </ul>
            </Group>
          )
        )}

        {checklist.unclear.length > 0 && (
          <Group title={UNCLEAR_ATTRIBUTIONS_HEADING}>
            <ul className="list-disc space-y-2 pl-5">
              {checklist.unclear.map((item, index) => {
                const kind = UNCLEAR_KIND_LABELS[item.kind];
                return (
                  <li key={index}>
                    <span className="font-medium">{kind}:</span> {item.value}
                    <span className={MARKER}>{item.question}</span>
                    {ask(
                      unclearItemKey(index),
                      `Ask who owes, pays or holds ${kind}: ${item.value}`,
                    )}
                    {/* Beside the Ask link, as in every other group, so no target crowds the quotation button. */}
                    {decide({
                      group: "unclear",
                      index,
                      label: `${kind}: ${item.value}`,
                      name: `${kind}: ${item.value}`,
                    })}
                    <div>
                      <SourceQuotationLink
                        citationRef={item.ref}
                        noun={unclearNoun(item)}
                        context="Before you sign"
                      />
                    </div>
                    {/* After the Ask link, the decision and the quotation, on its own row, so it never crowds them. */}
                    {drafts[index] ? (
                      <UnclearClarificationDraft
                        key={`${drafts[index].subject}\n${drafts[index].body}`}
                        draft={drafts[index]}
                        name={`${kind}: ${item.value}`}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Group>
        )}

        {checklist.unstated.length > 0 && (
          <Group title="Not stated">
            <ul className="list-disc space-y-2 pl-5">
              {checklist.unstated.map((fact, index) => (
                <li key={fact.fact}>
                  <span className="font-medium">{fact.fact}:</span>
                  <span className={MARKER}>{NOT_SPECIFIED}</span>
                  {ask(unstatedItemKey(fact.fact), `Ask about ${fact.fact}`)}
                  {decide({
                    group: "unstated",
                    index,
                    label: `${fact.fact}: ${NOT_SPECIFIED}`,
                    name: fact.fact,
                  })}
                </li>
              ))}
            </ul>
          </Group>
        )}

        {checklist.findings.length > 0 && (
          <Group title="Findings">
            <ul className="list-disc space-y-2 pl-5">
              {checklist.findings.map((finding, index) => {
                const duplicateType =
                  checklist.findings.filter(
                    (other) =>
                      other.type.trim().toLowerCase() ===
                      finding.type.trim().toLowerCase(),
                  ).length > 1;
                return (
                  <li key={finding.number}>
                    <a
                      href={`#${findingAnchor(finding.number)}`}
                      // Opens Findings and draft emails if it is collapsed, then the browser scrolls
                      // to the finding, which takes focus.
                      onClick={() => followSectionLink(disclosure, findingAnchor(finding.number))}
                      className="text-highlight underline underline-offset-4"
                    >
                      {finding.type}
                    </a>{" "}
                    <span className="text-muted-foreground">
                      {finding.severity === null
                        ? "(severity not provided)"
                        : `(severity ${finding.severity}/10)`}
                    </span>
                    {ask(
                      findingItemKey(finding.number),
                      duplicateType
                        ? `Ask about finding ${finding.number}: ${finding.type}`
                        : `Ask about finding: ${finding.type}`,
                    )}
                    {decide({
                      group: "findings",
                      index,
                      label: `Finding: ${finding.type}`,
                      name: duplicateType
                        ? `finding ${finding.number}: ${finding.type}`
                        : `finding: ${finding.type}`,
                    })}
                  </li>
                );
              })}
            </ul>
          </Group>
        )}

        {checklist.questions.length > 0 && (
          <Group title="Questions to Ask">
            <ol className="list-decimal space-y-2 pl-5">
              {checklist.questions.map((question, index) => (
                <li key={index}>
                  {/* Its own element, so the question's text stays whole beside its Ask link. */}
                  <span>{question}</span>
                  {ask(questionItemKey(index), `Ask question ${index + 1}`)}
                  {decide({
                    group: "questions",
                    index,
                    label: question,
                    name: `question ${index + 1}`,
                  })}
                </li>
              ))}
            </ol>
          </Group>
        )}

        {decisions?.earlier}
      </CardContent>
    </Card>
  );
}
