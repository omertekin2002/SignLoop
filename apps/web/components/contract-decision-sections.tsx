import { memo, useEffect, useId, useMemo, type ReactNode } from "react";
import {
  Calendar,
  ChevronDown,
  ClipboardList,
  Clock,
  DollarSign,
  FileText,
  FolderOpen,
  GitCompare,
  Mail,
  RefreshCw,
  Shield,
  UserRound,
  XCircle,
} from "lucide-react";
import type { AnalysisResult } from "@/lib/schemas";
import { regionalComparisonsView } from "@/lib/regional-comparisons";
import { paymentPartiesNotePlacement } from "@/lib/payment-parties";
import { EXIT_RIGHTS_HEADING, listedExitRights } from "@/lib/exit-rights";
import {
  OBLIGATION_OWNER_LEGACY_NOTE,
  OBLIGATION_OWNER_NOTE,
  obligationGroupsNote,
  recordsObligationOwners,
} from "@/lib/obligation-attribution";
import { YOUR_SIDE_HEADING, YOUR_SIDE_NOTE, buildYourSide } from "@/lib/your-side";
import {
  PROJECT_CONTEXT_DELETED_MARKER,
  PROJECT_CONTEXT_HEADING,
  PROJECT_CONTEXT_NOTE,
  projectContextNotReadLine,
  projectContextReadLabel,
  projectContextTypeLabel,
  projectContextUsed,
  projectDocumentRemoved,
  removedProjectDocumentIds,
  type ProjectContextChange,
} from "@/lib/project-context-used";
import {
  PROJECT_DIFFERENCES_EMPTY,
  PROJECT_DIFFERENCES_HEADING,
  PROJECT_DIFFERENCES_NOTE,
  PROJECT_QUOTATION_LABEL,
  projectDifferencesUnverifiedLine,
  projectDifferencesView,
} from "@/lib/project-differences-view";
import {
  CONTRACT_SECTION_TARGET,
  contractSectionTarget,
  isCollapsibleSection,
  type ContractSectionKey,
} from "@/lib/contract-sections";
import {
  contractSectionCounts,
  findingsCountLabel,
  keyDatesCountLabel,
  obligationsCountLabel,
  projectContextCountLabel,
  projectDifferencesCountLabel,
  regionalComparisonsCountLabel,
} from "@/lib/contract-section-counts";
import {
  COLLAPSIBLE_SECTION_ATTRIBUTE,
  useContractSectionDisclosure,
} from "@/components/contract-section-disclosure";
import { cn, getRiskColor } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { BeforeYouSign, findingAnchor } from "@/components/before-you-sign";
import {
  DIFFERENCE_QUOTATION,
  ExitRightsSource,
  FeesSource,
  FindingSource,
  KeyDateSource,
  NoticePeriodSource,
  ObligationsSource,
  PaymentSource,
  PenaltiesSource,
  ProjectDifferenceContractSource,
  RenewalSource,
  SourceQuotationLink,
  TermSource,
  obligationGroupsFor,
} from "@/components/contract-source";

const NONE_IDENTIFIED = "None identified in this analysis.";
const NOT_SPECIFIED = "Not specified";
const BOX = "rounded-lg bg-muted/60 p-4";
const LABEL = "mb-2 flex items-center gap-2 text-[13px] font-medium text-muted-foreground";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function texts(values: unknown): string[] {
  return Array.isArray(values)
    ? values.filter(
        (value): value is string =>
          typeof value === "string" && Boolean(value.trim()),
      )
    : [];
}

function TextList({ values }: { values: unknown }) {
  const items = texts(values);
  return items.length ? (
    <ul className="list-disc space-y-2 pl-5">
      {items.map((value, index) => (
        <li key={index}>{value}</li>
      ))}
    </ul>
  ) : (
    <p className="text-muted-foreground">{NONE_IDENTIFIED}</p>
  );
}

/**
 * One of the brief's level-2 sections, as a region named by its card title, the section's `<h2>`,
 * and the target of the "Contract sections" nav's link to `section`.
 *
 * With `toggle` set and a `ContractSectionDisclosureProvider` above it, a collapsible section
 * (`COLLAPSIBLE_SECTION_DEFAULTS`) gets a button beside its heading that opens and closes its
 * content. The button shows `toggle` (a count, such as "7 obligations") or, when `toggle` is null,
 * Show or Hide. Closed content stays in the page, `hidden`, so its ids and anchors still resolve;
 * the heading, region name and description always show. Without a provider the card renders open,
 * with no button.
 */
function DecisionCard({
  section,
  title,
  icon,
  description,
  descriptionClassName,
  metadata,
  toggle,
  children,
}: {
  section: ContractSectionKey;
  title: string;
  icon?: ReactNode;
  description?: string;
  descriptionClassName?: string;
  metadata?: ReactNode;
  toggle?: string | null;
  children: ReactNode;
}) {
  const titleId = useId();
  const contentId = useId();
  const disclosure = useContractSectionDisclosure();
  const collapsible =
    toggle !== undefined && disclosure !== null && isCollapsibleSection(section);
  const open = collapsible ? disclosure.isOpen(section) : true;
  const openFromHash = collapsible ? disclosure.openFromHash : null;
  // The contract page renders its cards once data arrives: a fragment naming something inside this
  // card opens it then.
  useEffect(() => {
    openFromHash?.();
  }, [openFromHash]);

  const heading = (
    <CardTitle as="h2" id={titleId} className="flex items-center gap-2.5 [&>svg]:shrink-0 [&>svg]:text-subtle-foreground">
      {icon}
      {title}
    </CardTitle>
  );
  return (
    <Card
      {...contractSectionTarget(section)}
      {...(collapsible
        ? { [COLLAPSIBLE_SECTION_ATTRIBUTE]: section, "data-state": open ? "open" : "closed" }
        : {})}
      role="region"
      aria-labelledby={titleId}
      className={CONTRACT_SECTION_TARGET}
    >
      <CardHeader className={cn(!open && "py-4 sm:py-4")}>
        {metadata ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            {heading}
            {metadata}
          </div>
        ) : collapsible ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            {heading}
            <button
              type="button"
              aria-expanded={open}
              aria-controls={contentId}
              // The visible label, with the card it belongs to: "Obligations in the contract: 7
              // obligations", or "Hide Payments and fees".
              aria-label={toggle === null ? `${open ? "Hide" : "Show"} ${title}` : `${title}: ${toggle}`}
              onClick={() => disclosure.setOpen(section, !open)}
              className="inline-flex min-h-8 items-center gap-2 rounded-md border px-2.5 text-xs font-medium text-subtle-foreground transition-colors hover:border-input hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {toggle === null ? (open ? "Hide" : "Show") : toggle}
              <ChevronDown
                className={cn("h-4 w-4 transition-transform", open && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          </div>
        ) : (
          heading
        )}
        {description && (
          <CardDescription className={descriptionClassName}>{description}</CardDescription>
        )}
      </CardHeader>
      <CardContent
        id={collapsible ? contentId : undefined}
        hidden={!open}
        className="text-sm"
      >
        {children}
      </CardContent>
    </Card>
  );
}

/** A labelled group inside a section card, under its `<h2>`. */
function Group({
  title,
  icon,
  className,
  children,
}: {
  title: string;
  icon?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={className}>
      <h3 className={LABEL}>
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}

const ICON = "size-[18px]";
const SMALL_ICON = "h-4 w-4";

function Overview({
  result,
  riskBadge,
  analyzedOn,
  model,
  extractionWarning,
  stale,
}: {
  result: Partial<AnalysisResult>;
  riskBadge: string;
  analyzedOn: string;
  model: string | null;
  extractionWarning: string | null;
  stale: boolean;
}) {
  const summary = record(result.summary);
  const whatItIs =
    typeof summary.what_it_is === "string" && summary.what_it_is
      ? summary.what_it_is
      : NOT_SPECIFIED;
  const coverageNotices = texts(result.coverage_notices);
  const keyPoints = texts(result.key_points).filter(
    (point) => !coverageNotices.includes(point),
  );
  // A report carries the extraction warning from its own run; the page-level notice already
  // shows the current one, so the same sentence is not repeated under Analysis coverage.
  const reportCoverageNotices = coverageNotices.filter(
    (notice) => notice !== extractionWarning,
  );

  return (
    <DecisionCard
      section="overview"
      title="Overview"
      icon={<FileText className={ICON} aria-hidden />}
      metadata={
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Badge className={cn("order-last", getRiskColor(riskBadge))}>
            <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
            <span>{riskBadge || "UNKNOWN"}</span> risk
          </Badge>
          <p className="text-xs text-muted-foreground">Analyzed on {analyzedOn}</p>
          {model && (
            <p className="text-xs text-muted-foreground">LLM: {model}</p>
          )}
        </div>
      }
    >
      <div className="space-y-5">
        <div className="grid gap-4 border-y py-5 leading-relaxed md:grid-cols-[1.45fr_1fr] md:gap-6">
          <Group title="What it is">
            <p>{whatItIs}</p>
          </Group>
          <Group title="Parties" className="md:border-l md:pl-6">
            <TextList values={result.parties} />
          </Group>
        </div>

        <Group title="Key points">
          {reportCoverageNotices.length > 0 && (
            <div
              role="status"
              className="mb-4 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-foreground"
            >
              <p className="text-highlight">Analysis coverage</p>
              <ul className="mt-2 list-disc pl-5">
                {reportCoverageNotices.map((notice) => (
                  <li key={notice}>{notice}</li>
                ))}
              </ul>
            </div>
          )}
          {stale && (
            <p
              role="status"
              className="mb-4 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-foreground"
            >
              This analysis uses older evidence. The contract or project
              context has changed; analyze again for a current result.
            </p>
          )}
          {keyPoints.length > 0 ? (
            <ul className="space-y-2">
              {keyPoints.map((point, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-3"
                >
                  <span className="mt-[0.625rem] h-px w-3 shrink-0 bg-primary-text" aria-hidden />
                  <span className="leading-relaxed text-foreground/90">
                    {point}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">{NONE_IDENTIFIED}</p>
          )}
        </Group>
      </div>
    </DecisionCard>
  );
}

/**
 * The regional comparisons the analysis made against the confirmed jurisdiction, or why they are not
 * shown: regional context, so the last detail group, after Findings and draft emails.
 */
function RegionalComparisons({ result }: { result: Partial<AnalysisResult> }) {
  const comparisons = regionalComparisonsView(result);
  if (!comparisons) return null;
  if (comparisons.status === "withheld") {
    return (
      <div role="note" className="rounded-card border px-4 py-3 text-sm">
        <p className="text-foreground">Regional comparisons not shown</p>
        <p className="mt-1 text-muted-foreground">
          No jurisdiction was confirmed when this analysis ran, and what is
          typical or allowed depends on where the contract applies. This
          analysis describes risks from the contract text alone. Confirm a
          jurisdiction and re-run the analysis to add comparisons.
        </p>
      </div>
    );
  }
  return (
    <DecisionCard
      section="regionalComparisons"
      title="Regional comparisons"
      // Reports saved before withholding carry no flag; their comparisons were generated against
      // "Region: Unknown". The description stays on screen while the card is closed.
      description={
        comparisons.status === "confirmed"
          ? "Compared with typical practice in the jurisdiction you confirmed. General information, not legal advice."
          : "Generated without a confirmed jurisdiction — treat as general information, not local law."
      }
      descriptionClassName={cn(comparisons.status === "unconfirmed" && "text-highlight")}
      toggle={regionalComparisonsCountLabel(comparisons.items.length)}
    >
      <div className="space-y-4">
        {comparisons.items.map((item, index) => (
          <section
            key={index}
            className="border-b border-border pb-4 last:border-0 last:pb-0"
          >
            <h3 className="font-medium">
              {item.topic}{" "}
              <span className="text-muted-foreground">({item.label})</span>
            </h3>
            {item.jurisdiction && (
              <p className="mt-1 text-muted-foreground">
                Jurisdiction: {item.jurisdiction}
              </p>
            )}
            <p className="mt-2">Typical: {item.typical_range}</p>
            <p>Your contract: {item.yours || NOT_SPECIFIED}</p>
          </section>
        ))}
      </div>
    </DecisionCard>
  );
}

/**
 * "Against your project": the differences the analysis found between the contract and the project
 * documents it read, each with the contract's quotation (which opens the source text) and the
 * project document's, labelled with its title so it is never taken for contract text. Renders
 * nothing unless the analysis stored a `project_differences` list. Display only: nothing here
 * counts towards Before you sign, Your side or the risk score. `change` (the latest analysis only)
 * marks quotations from documents deleted from the project since.
 */
function ProjectDifferences({
  result,
  change,
}: {
  result: Partial<AnalysisResult>;
  change: ProjectContextChange | null;
}) {
  const labelPrefix = useId();
  const view = projectDifferencesView(result);
  if (!view) return null;
  const removed = removedProjectDocumentIds(change);
  return (
    <DecisionCard
      section="projectDifferences"
      title={PROJECT_DIFFERENCES_HEADING}
      icon={<GitCompare className={ICON} aria-hidden="true" />}
      toggle={projectDifferencesCountLabel(view.items.length)}
    >
      <p className="mb-4 text-muted-foreground">{PROJECT_DIFFERENCES_NOTE}</p>
      {view.items.length > 0 ? (
        <ul aria-label="Differences from your project" className="space-y-4">
          {view.items.map(({ index, difference }) => {
            const project = difference.project_citation;
            const captionId = `${labelPrefix}-project-quote-${index}`;
            return (
              <li
                key={index}
                className="border-b border-border pb-4 last:border-0 last:pb-0"
              >
                <h3 className="font-medium">{difference.topic}</h3>
                <div className="mt-2 grid gap-4 md:grid-cols-2">
                  <section className={BOX}>
                    <h4 className={LABEL}>The contract says</h4>
                    <p>{difference.contract_says}</p>
                    <ProjectDifferenceContractSource index={index} topic={difference.topic} />
                  </section>
                  <section className={BOX}>
                    <h4 className={LABEL}>Your project says</h4>
                    <p>{difference.project_says}</p>
                    <figure aria-labelledby={captionId} className="mt-3 space-y-1">
                      <figcaption id={captionId} className="text-xs text-muted-foreground">
                        {PROJECT_QUOTATION_LABEL} {project.title}
                        {projectDocumentRemoved(removed, { id: project.document_id }) ? (
                          <>
                            {" "}
                            <span className="text-highlight">{PROJECT_CONTEXT_DELETED_MARKER}</span>
                          </>
                        ) : null}
                      </figcaption>
                      <blockquote className={DIFFERENCE_QUOTATION}>“{project.quote}”</blockquote>
                    </figure>
                  </section>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>{PROJECT_DIFFERENCES_EMPTY}</p>
      )}
      {view.unverified > 0 && (
        <p className="mt-4 text-muted-foreground">
          {projectDifferencesUnverifiedLine(view.unverified)}
        </p>
      )}
    </DecisionCard>
  );
}

/**
 * "Project context used": the project documents the analysis read as background and how much of
 * each, from the record the analyze route stored with it. Renders nothing for a contract in no
 * project or an analysis stored before the record. `change` (the latest analysis only) marks the
 * documents deleted from the project since; the page's caution about it sits outside this card.
 */
function ProjectContextUsed({
  result,
  change,
}: {
  result: Partial<AnalysisResult>;
  change: ProjectContextChange | null;
}) {
  const record = projectContextUsed(result);
  if (!record) return null;
  const removed = removedProjectDocumentIds(change);
  return (
    <DecisionCard
      section="projectContext"
      title={PROJECT_CONTEXT_HEADING}
      icon={<FolderOpen className={ICON} aria-hidden="true" />}
      description={PROJECT_CONTEXT_NOTE}
      toggle={projectContextCountLabel(record.documents.length)}
    >
      {record.documents.length > 0 && (
        <ul aria-label="Project documents read" className="list-disc space-y-2 pl-5">
          {record.documents.map((document, index) => (
            <li key={document.id ?? index}>
              <span className="font-medium">{document.title}</span>{" "}
              <span className="text-muted-foreground">
                ({projectContextTypeLabel(document.documentType)}) ·{" "}
                {projectContextReadLabel(document)}
              </span>
              {projectDocumentRemoved(removed, document) ? (
                <>
                  {" "}
                  <span className="text-highlight">{PROJECT_CONTEXT_DELETED_MARKER}</span>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {record.notRead > 0 && (
        <p className="mt-3 text-muted-foreground">
          {projectContextNotReadLine(record.notRead)}
        </p>
      )}
    </DecisionCard>
  );
}

const YOUR_SIDE_LIST = "list-disc space-y-3 pl-5";

/**
 * "Your side": the confirmed party's side of the report in one place (`buildYourSide`, worked out
 * once by `ContractDecisionSections`), each item with a link to the quotation its own section shows.
 * Renders nothing without a summary: no listed confirmed party, a report stored before attributions,
 * or nothing to say.
 */
function YourSide({ side }: { side: ReturnType<typeof buildYourSide> }) {
  if (!side) return null;
  return (
    <DecisionCard
      section="yourSide"
      title={YOUR_SIDE_HEADING}
      icon={<UserRound className={ICON} aria-hidden="true" />}
      description={`As ${side.party}, the party you confirmed.`}
    >
      <div className="space-y-5">
        {side.cautions.map((caution) => (
          <p
            key={caution}
            role="status"
            className="rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-foreground"
          >
            {caution}
          </p>
        ))}
        <p className="text-muted-foreground">{YOUR_SIDE_NOTE}</p>
        {side.groups.map((group) => (
          <section key={group.key}>
            <h3 className="text-sm font-medium text-foreground">{group.heading}</h3>
            {group.ownerLine ? (
              <p className="mt-1 text-xs text-muted-foreground">{group.ownerLine}</p>
            ) : null}
            <div className="mt-2 space-y-4">
              {group.lists.map((list) => {
                const items = (
                  <ul className={cn(YOUR_SIDE_LIST, list.heading && "mt-2")}>
                    {list.items.map((item) => (
                      <li key={String(item.ref)}>
                        <p>{item.text}</p>
                        {item.detail ? (
                          <p className="mt-1 text-xs font-medium text-foreground">{item.detail}</p>
                        ) : null}
                        <SourceQuotationLink
                          citationRef={item.ref}
                          noun={item.noun}
                          context={YOUR_SIDE_HEADING}
                        />
                      </li>
                    ))}
                  </ul>
                );
                return list.heading ? (
                  <section key={list.heading}>
                    <h4 className="text-xs font-medium text-muted-foreground">{list.heading}</h4>
                    {items}
                  </section>
                ) : (
                  <div key="items">{items}</div>
                );
              })}
            </div>
          </section>
        ))}
        {side.unclearLine ? <p className="text-muted-foreground">{side.unclearLine}</p> : null}
        {side.unquotedLine ? <p className="text-muted-foreground">{side.unquotedLine}</p> : null}
      </div>
    </DecisionCard>
  );
}

function Findings({ result }: { result: Partial<AnalysisResult> }) {
  const redFlags = Array.isArray(result.red_flags) ? result.red_flags : [];
  if (!redFlags.length) {
    return (
      <p className="text-muted-foreground">
        No red flags were identified in this analysis.
      </p>
    );
  }
  return (
    <div className="space-y-4">
      {redFlags.map((flag, idx) => {
        const type = typeof flag?.type === "string" ? flag.type : "Risk";
        const explanation =
          typeof flag?.explanation === "string" ? flag.explanation : "";
        const confidence =
          typeof flag?.confidence === "number"
            ? `${flag.confidence}%`
            : "Not provided";
        const severity =
          typeof flag?.severity === "number" && Number.isFinite(flag.severity)
            ? Math.max(0, Math.min(10, flag.severity))
            : null;
        const where = typeof flag?.where === "string" ? flag.where : "";

        return (
          <div
            key={idx}
            id={findingAnchor(idx + 1)}
            // Before you sign's link to this finding moves focus here.
            tabIndex={-1}
            className="scroll-mt-6 rounded-lg border bg-card p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <div className="flex flex-col items-start justify-between gap-4 sm:flex-row">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="text-xs">
                    {type}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    Confidence: {confidence}
                  </span>
                </div>
                <p className="text-sm">
                  {explanation || "No explanation provided."}
                </p>
                <FindingSource index={idx} />
                {where && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Found in: {where}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2 sm:flex-col sm:items-end sm:gap-1">
                <span className="text-xs text-muted-foreground">Severity</span>
                {severity !== null ? (
                  <div className="flex items-center gap-1">
                    <div className="h-2 w-16 overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${
                          severity >= 7
                            ? "bg-destructive"
                            : severity >= 4
                              ? "bg-highlight"
                              : "bg-success"
                        }`}
                        style={{ width: `${severity * 10}%` }}
                      />
                    </div>
                    <span className="text-xs font-medium">{severity}/10</span>
                  </div>
                ) : (
                  <span className="text-xs font-medium text-muted-foreground">
                    Not provided
                  </span>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function DraftEmails({ result }: { result: Partial<AnalysisResult> }) {
  const templates = Array.isArray(result.next_actions?.email_templates)
    ? result.next_actions.email_templates
    : [];
  if (!templates.length) {
    return (
      <p className="text-muted-foreground">
        No draft emails were suggested in this analysis.
      </p>
    );
  }
  return (
    <div className="space-y-3">
      {templates.map((template, idx) => (
        <div key={idx} className="rounded-lg border bg-muted/30 p-3">
          <p className="mb-1 text-sm font-medium">
            Subject:{" "}
            {typeof template?.subject === "string"
              ? template.subject
              : "Untitled"}
          </p>
          <p className="whitespace-pre-wrap text-xs text-muted-foreground">
            {typeof template?.body === "string" ? template.body : ""}
          </p>
        </div>
      ))}
    </div>
  );
}

/**
 * The party and Jurisdiction cards, in that order. A card that is settled and carries no caution
 * renders compact and marks itself `data-compact`; when both are compact they share one row on wide
 * screens, and otherwise each takes the full width, as before.
 */
export function ContractContextCards({
  party,
  jurisdiction,
}: {
  party: ReactNode;
  jurisdiction: ReactNode;
}) {
  return (
    <div className="grid gap-6 md:grid-cols-2 md:has-[>:not([data-compact])]:grid-cols-1">
      {party}
      {jurisdiction}
    </div>
  );
}

/**
 * An analysed contract's report, in reading order: Overview; the person's own context (the page's
 * party and Jurisdiction cards, passed in, compact once settled); Your side (latest analysis with a
 * confirmed party only) and Before you sign: what to clarify, the two sections that say what the
 * person commits to and what to ask; then the detail groups: Payments and fees, Term, renewal and how
 * it ends, Obligations in the contract, Key dates, Findings and draft emails, Regional comparisons,
 * and Project context used (only when the analysis recorded project documents); then the disclaimer. The page order differs from the decision brief's, which keeps its
 * own. Every fact appears once, in its group, with the same quotation or marker as its `*Source`
 * component gives it, and every group shows an empty state instead of disappearing. It needs a
 * `ContractSourceProvider` above it.
 */
export const ContractDecisionSections = memo(function ContractDecisionSections({
  contractId,
  analysisId,
  chatAvailable = false,
  result,
  extractionWarning,
  riskBadge,
  analyzedOn,
  model,
  stale,
  partyCard,
  jurisdictionCard,
  party = null,
  latest = false,
  projectContextChange = null,
}: {
  contractId: string;
  /** The analysis shown, which the checklist's Ask links and the owner's decisions name. */
  analysisId?: string | null;
  /** The contract has extracted text, so a chat can read it and its Ask links are offered. */
  chatAvailable?: boolean;
  result: Partial<AnalysisResult>;
  extractionWarning: string | null;
  riskBadge: string;
  analyzedOn: string;
  /** The provider and model line, or null when the analysis does not record its model. */
  model: string | null;
  /** The contract or its context changed after this analysis ran. */
  stale: boolean;
  /** The page's "Which party are you?" card. */
  partyCard: ReactNode;
  /** The page's Jurisdiction card. */
  jurisdictionCard: ReactNode;
  /**
   * The party the person confirmed, when the latest analysis still lists it (`listedConfirmedParty`):
   * the obligations are grouped by what it delivers and receives, the payment, each fee and each
   * penalty say "You pay" or "pays you", and each exit right says whether you hold it. Null keeps the
   * flat list and party names.
   */
  party?: string | null;
  /**
   * The analysis shown is the contract's latest. Only then does "Your side" sum up `party`'s side of
   * it; an earlier analysis shows no such card.
   */
  latest?: boolean;
  /**
   * How the project's documents changed since the latest analysis read them. Used only with
   * `latest`, to mark deleted documents in "Project context used" and the project quotations from
   * them in "Against your project".
   */
  projectContextChange?: ProjectContextChange | null;
}) {
  const summary = record(result.summary);
  const payments = record(summary.payments);
  const cancellation = record(summary.cancellation);
  const keyDates = Array.isArray(result.key_dates) ? result.key_dates : [];
  const counts = contractSectionCounts(result);
  const disclaimer =
    typeof result.disclaimer === "string" && result.disclaimer.trim()
      ? result.disclaimer
      : null;
  // Built once per report and party, not again for each section that reads them.
  const yourSide = useMemo(
    () =>
      latest
        ? buildYourSide({ report: result, contractId, party, stale, extractionWarning })
        : null,
    [latest, result, contractId, party, stale, extractionWarning],
  );
  const obligationsGrouped = Boolean(party && obligationGroupsFor(result, party));

  return (
    <>
      <Overview
        result={result}
        riskBadge={riskBadge}
        analyzedOn={analyzedOn}
        model={model}
        extractionWarning={extractionWarning}
        stale={stale}
      />

      <ContractContextCards party={partyCard} jurisdiction={jurisdictionCard} />

      <YourSide side={yourSide} />

      {/* What to clarify before signing, from the same checklist as the brief. */}
      <BeforeYouSign
        contractId={contractId}
        extractionWarning={extractionWarning}
        result={result}
        askAnalysisId={chatAvailable ? analysisId : null}
        analysisId={analysisId}
      />

      <DecisionCard
        section="payments"
        title="Payments and fees"
        icon={<DollarSign className={ICON} aria-hidden="true" />}
        toggle={null}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Group title="Payment" className={BOX}>
            <PaymentSource payments={payments} report={result} party={party} />
          </Group>
          <Group title="Fees" className={BOX}>
            <FeesSource
              fees={payments.fees}
              report={result}
              party={party}
              note={paymentPartiesNotePlacement(result) === "fees"}
            />
          </Group>
        </div>
      </DecisionCard>

      <DecisionCard
        section="term"
        title="Term, renewal and how it ends"
        icon={<Clock className={ICON} aria-hidden="true" />}
        toggle={null}
      >
        <div className="grid gap-4 md:grid-cols-3">
          <Group
            title="Term"
            icon={<Clock className={SMALL_ICON} aria-hidden="true" />}
            className={BOX}
          >
            <TermSource term={record(summary.term)} />
          </Group>
          <Group
            title="Renewal"
            icon={<RefreshCw className={SMALL_ICON} aria-hidden="true" />}
            className={BOX}
          >
            <RenewalSource renewal={record(summary.renewal)} />
          </Group>
          <Group
            title="Cancellation"
            icon={<XCircle className={SMALL_ICON} aria-hidden="true" />}
            className={cn(BOX, "space-y-3")}
          >
            <section>
              <h4 className="text-xs font-medium text-muted-foreground">
                How to cancel
              </h4>
              <p>
                {typeof cancellation.how === "string" && cancellation.how
                  ? cancellation.how
                  : NOT_SPECIFIED}
              </p>
            </section>
            {listedExitRights(result).length > 0 && (
              <section>
                <h4 className="text-xs font-medium text-muted-foreground">
                  {EXIT_RIGHTS_HEADING}
                </h4>
                <ExitRightsSource report={result} party={party} />
              </section>
            )}
            <section>
              <h4 className="text-xs font-medium text-muted-foreground">
                Notice period
              </h4>
              <NoticePeriodSource cancellation={cancellation} />
            </section>
            <section>
              <h4 className="text-xs font-medium text-muted-foreground">
                Penalties
              </h4>
              <PenaltiesSource
                penalties={cancellation.penalties}
                report={result}
                party={party}
              />
            </section>
          </Group>
        </div>
      </DecisionCard>

      <DecisionCard
        section="obligations"
        title="Obligations in the contract"
        icon={<ClipboardList className={ICON} aria-hidden="true" />}
        toggle={obligationsCountLabel(counts.obligations)}
      >
        <p className="mb-3 text-muted-foreground">
          {recordsObligationOwners(result)
            ? OBLIGATION_OWNER_NOTE
            : OBLIGATION_OWNER_LEGACY_NOTE}
        </p>
        {party && obligationsGrouped ? (
          <p className="mb-4 text-muted-foreground">{obligationGroupsNote(party)}</p>
        ) : null}
        <ObligationsSource report={result} party={party} />
      </DecisionCard>

      <DecisionCard
        section="keyDates"
        title="Key dates"
        icon={<Calendar className={ICON} aria-hidden="true" />}
        toggle={keyDatesCountLabel(counts.keyDates)}
      >
        {keyDates.length > 0 ? (
          <ul
            aria-label="Key dates"
            className="grid gap-3 md:grid-cols-2 lg:grid-cols-3"
          >
            {keyDates.map((date, idx) => (
              <li
                key={idx}
                className="flex items-start gap-3 rounded-lg border bg-card p-3"
              >
                <div className="rounded-md bg-muted p-2">
                  <Calendar className="h-4 w-4 text-primary" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {typeof date?.type === "string"
                      ? date.type.replace(/_/g, " ")
                      : "DATE"}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {typeof date?.date === "string" ? date.date : "Unknown"}
                  </p>
                  {typeof date?.derived_from === "string" &&
                    date.derived_from && (
                      <p className="text-xs italic text-muted-foreground">
                        Analysis’s explanation: {date.derived_from}
                      </p>
                    )}
                  <KeyDateSource index={idx} />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground">{NONE_IDENTIFIED}</p>
        )}
      </DecisionCard>

      {/* Before you sign links each finding here by its anchor. Questions are only there. */}
      <DecisionCard
        section="findings"
        title="Findings and draft emails"
        icon={<Shield className={ICON} aria-hidden="true" />}
        toggle={findingsCountLabel(counts.findings, counts.draftEmails)}
      >
        <div className="space-y-6">
          <Group
            title="Findings"
            icon={<Shield className={cn(SMALL_ICON, "text-destructive")} aria-hidden="true" />}
          >
            <Findings result={result} />
          </Group>
          <Group
            title="Draft emails"
            icon={<Mail className={cn(SMALL_ICON, "text-primary")} aria-hidden="true" />}
          >
            <DraftEmails result={result} />
          </Group>
        </div>
      </DecisionCard>

      <RegionalComparisons result={result} />

      <ProjectDifferences result={result} change={latest ? projectContextChange : null} />

      <ProjectContextUsed result={result} change={latest ? projectContextChange : null} />

      {disclaimer && (
        <p className="text-sm text-muted-foreground">{disclaimer}</p>
      )}
    </>
  );
});
