"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, CornerDownRight, GitCompareArrows, Loader2, X } from "lucide-react";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { apiClient, type ApiError } from "@/lib/api-client";
import {
  CLARIFY_DECISION_STATE_LABELS,
  type ClarifyDecisionState,
} from "@/lib/clarify-decisions";
import type {
  ChecklistItemRef,
  ComparedDecision,
  DraftComparison,
  DraftComparisonSideSummary,
  FactChange,
  FactSide,
  FindingSide,
} from "@/lib/draft-comparison";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { decisionItemLabel, decisionsKey } from "@/components/clarify-decisions";
import { useWorkspaceList } from "@/lib/use-workspace-list";
import {
  contractDetailOptions,
  type ContractRevisionLink,
} from "@/lib/workspace-query-options";
import { cn, formatDate, getRiskColor } from "@/lib/utils";
import { useWorkspaceSearch, WorkspaceSearchField } from "@/components/contract-search";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";

/** What the section always says about itself, so nobody reads it as a redline. */
export const NOT_A_REDLINE =
  "Comparison of the two stored analyses, not a line-by-line redline of the text.";

/** Shown when a chosen earlier draft answers 404: deleted, or no longer analysed. */
export const EARLIER_DRAFT_UNAVAILABLE =
  "That earlier draft can no longer be compared: it was deleted, or it no longer has an analysis. Choose another draft.";

/** The picker's page size: a few recent drafts, with "Load more" for the rest. */
export const DRAFT_PICKER_PAGE_SIZE = 20;

const UNTITLED = "Untitled contract";

function titleOf(title: string | null | undefined): string {
  return typeof title === "string" && title.trim() ? title.trim() : UNTITLED;
}

/**
 * The comparison of `earlierId`'s latest analysis with `contractId`'s. Keyed under the contract's
 * own key, so re-running or deleting this contract's analysis refreshes it too. It also depends on
 * the earlier contract, which can be re-analysed or deleted from any page, so it is always stale:
 * each time the section mounts it asks again, keeping the comparison on screen meanwhile.
 */
export function draftComparisonOptions(contractId: string, earlierId: string) {
  return queryOptions({
    queryKey: ["contract", contractId, "compare", earlierId],
    staleTime: 0,
    queryFn: async ({ signal }) =>
      (
        await apiClient.get<DraftComparison>(
          `/contracts/${contractId}/compare?earlier=${encodeURIComponent(earlierId)}`,
          { signal },
        )
      ).data,
  });
}

type PickerContract = {
  id: string;
  title: string;
  projectTitle?: string | null;
  createdAt?: string | null;
};

const PICKER_ITEM_CLASS =
  "flex w-full flex-col gap-1 rounded-lg border border-border bg-card px-4 py-3 text-left transition-colors hover:border-input hover:bg-foreground/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:border-border disabled:hover:bg-card";

/** The picker's label for the draft this contract was uploaded as a revision of. */
export const LINKED_DRAFT_LABEL = "Earlier draft (linked)";

/**
 * Chooses the earlier draft to compare this contract with: the owner's other analysed contracts,
 * newest first (`GET /api/contracts?status=analyzed`), with the dashboard's search. The current
 * contract is never offered. When this contract revises `linked`, that draft comes first, marked
 * as linked, and disabled until it has an analysis; nothing is picked until the person picks.
 */
export function DraftComparePicker({
  contractId,
  linked,
  open,
  onOpenChange,
  onPick,
}: {
  contractId: string;
  linked?: ContractRevisionLink | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (earlierId: string) => void;
}) {
  const { input, setInput, search, clear } = useWorkspaceSearch();
  const list = useWorkspaceList<PickerContract>(
    "contracts",
    "/contracts",
    open,
    search,
    { status: "analyzed" },
    DRAFT_PICKER_PAGE_SIZE,
  );
  const linkedDraft =
    linked && linked.id.toLowerCase() !== contractId.toLowerCase() ? linked : null;
  // The linked draft's own detail says whether it has an analysis to compare with (a stale one
  // still compares, as in the list's own rule for this contract); a deleted one is left out.
  const linkedDetail = useQuery({
    ...contractDetailOptions(linkedDraft?.id ?? ""),
    enabled: open && !!linkedDraft,
  });
  const linkedTitle = titleOf(linkedDetail.data?.title ?? linkedDraft?.title);
  // A search narrows the list; the linked draft stays only while its title matches.
  const linkedMatches = !search || linkedTitle.toLowerCase().includes(search.trim().toLowerCase());
  const linkedState: "checking" | "analyzed" | "not-analyzed" | null = !linkedDraft || !linkedMatches
    ? null
    : linkedDetail.data
      ? (linkedDetail.data.analyses?.length ?? 0) > 0
        ? "analyzed"
        : "not-analyzed"
      : linkedDetail.isError
        ? null
        : "checking";
  const linkedId = linkedState ? linkedDraft?.id.toLowerCase() : undefined;
  const contracts = list.data?.filter(
    (contract) =>
      contract.id.toLowerCase() !== contractId.toLowerCase() &&
      contract.id.toLowerCase() !== linkedId,
  );
  const linkedItem =
    linkedDraft && linkedState ? (
      <li key={`linked:${linkedDraft.id}`}>
        <button
          type="button"
          disabled={linkedState !== "analyzed"}
          onClick={() => {
            clear();
            onPick(linkedDraft.id);
          }}
          className={cn(PICKER_ITEM_CLASS, "border-primary/50")}
        >
          <span className="text-caption font-semibold text-primary">{LINKED_DRAFT_LABEL}</span>
          <span className="break-words text-sm text-foreground">
            {linkedTitle}
          </span>
          <span className="text-caption text-muted-foreground">
            {linkedState === "checking"
              ? "Checking its analysis…"
              : linkedState === "not-analyzed"
                ? "Not analysed yet"
                : linkedDetail.data?.createdAt
                  ? `Added ${formatDate(linkedDetail.data.createdAt, "MMM d, yyyy")}`
                  : null}
          </span>
        </button>
      </li>
    ) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) clear();
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Compare with an earlier draft</DialogTitle>
          <DialogDescription>
            Pick the earlier draft of this contract. SignLoop compares the two drafts&apos; latest
            stored analyses; it does not redline the text.
          </DialogDescription>
        </DialogHeader>
        <WorkspaceSearchField
          label="Search analysed contracts"
          placeholder="Search by title"
          value={input}
          onChange={setInput}
          onClear={clear}
          className="mb-0 max-w-none"
        />
        {list.isLoadingError ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted-foreground">
              Your analysed contracts could not be loaded.
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>
              Try again
            </Button>
          </div>
        ) : !contracts ? (
          <div className="space-y-2" aria-hidden="true">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        ) : contracts.length === 0 && !list.hasNextPage && !linkedItem ? (
          <p className="text-sm text-muted-foreground" role="status">
            {search
              ? `No other analysed contracts match "${search}".`
              : "You have no other analysed contracts yet. Upload and analyse the earlier draft first."}
          </p>
        ) : (
          <div className="space-y-3">
            <ul className="max-h-[50vh] space-y-2 overflow-y-auto" aria-label="Analysed contracts">
              {linkedItem}
              {contracts.map((contract) => (
                <li key={contract.id}>
                  <button
                    type="button"
                    onClick={() => {
                      clear();
                      onPick(contract.id);
                    }}
                    className={PICKER_ITEM_CLASS}
                  >
                    <span className="text-sm text-foreground">{titleOf(contract.title)}</span>
                    <span className="text-caption text-muted-foreground">
                      {contract.createdAt
                        ? `Added ${formatDate(contract.createdAt, "MMM d, yyyy")}`
                        : null}
                      {contract.projectTitle ? ` · ${contract.projectTitle}` : null}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {list.hasNextPage ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {list.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function severityBadge(severity: number | null) {
  if (severity === null) {
    return <Badge variant="outline">Severity not given</Badge>;
  }
  const level = severity >= 7 ? "high" : severity >= 4 ? "medium" : "low";
  return <Badge className={getRiskColor(level)}>Severity {severity}/10</Badge>;
}

function Quotation({ text }: { text: string | null }) {
  return text ? (
    <blockquote className="mt-2 border-l-2 border-border pl-3 text-sm text-muted-foreground">
      “{text}”
    </blockquote>
  ) : null;
}

function FindingBody({ finding, label }: { finding: FindingSide; label?: string }) {
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {label ? <span className="text-caption text-muted-foreground">{label}</span> : null}
        <span className="text-sm font-medium text-foreground">
          {finding.type ?? "Finding"}
        </span>
        {severityBadge(finding.severity)}
      </div>
      {finding.explanation ? (
        <p className="text-sm text-foreground/90">{finding.explanation}</p>
      ) : null}
      <Quotation text={finding.quotation} />
    </div>
  );
}

/** One labelled group of changes, as a region a screen reader can jump to. */
function Group({
  title,
  description,
  count,
  children,
}: {
  title: string;
  description?: string;
  count: number;
  children: ReactNode;
}) {
  const headingId = useId();
  if (count === 0) return null;
  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <div>
        <h5 id={headingId} className="text-sm font-semibold text-foreground">
          {title} <span className="font-normal text-muted-foreground">({count})</span>
        </h5>
        {description ? (
          <p className="mt-1 text-caption text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <ul className="space-y-3">{children}</ul>
    </section>
  );
}

function Item({ children }: { children: ReactNode }) {
  return <li className="rounded-lg bg-muted/40 p-4">{children}</li>;
}

/** Unchanged items: a count, with the items themselves behind a toggle. */
function UnchangedCount({
  count,
  noun,
  defaultOpen = false,
  children,
}: {
  count: number;
  noun: [string, string];
  /** Open at first, as when an item holds a decision to carry. */
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="px-0">
          <ChevronDown
            className={cn("mr-1 h-4 w-4 transition-transform", open && "rotate-180")}
            aria-hidden="true"
          />
          {count} unchanged {count === 1 ? noun[0] : noun[1]}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-2 space-y-2">{children}</ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Why a decision can't be carried while this draft's analysis is stale or has no source. */
export const CARRY_NEEDS_ANALYSIS = "Re-analyse this draft to carry decisions.";
/** Why a decision can't be carried onto an item this draft's analysis lists more than once. */
export const CARRY_AMBIGUOUS =
  "This item appears more than once in this draft's analysis, so the decision can't be carried.";
export const CARRY_CONFLICT =
  "This item was already decided on this draft, perhaps in another tab, so nothing was carried. The saved decision is shown.";
const CARRY_STALE =
  "This item is no longer on this draft's analysis, so nothing was carried. The comparison has been refreshed.";
const CARRY_ERROR = "The decision could not be carried. Try again.";
const CARRY_SESSION_ENDED = "Your session has ended. Sign in again to carry decisions.";

/** The later draft, and what a carry needs to know about it. */
type CarryTarget = {
  contractId: string;
  earlierId: string;
  analysisId: string;
  canCarry: boolean;
};

function StateLabel({ state }: { state: ClarifyDecisionState }) {
  return (
    <span className="rounded-tag border border-input px-2 py-0.5 text-xs text-foreground">
      {CLARIFY_DECISION_STATE_LABELS[state]}
    </span>
  );
}

/** A decision's state and reason, marked as the person's own words, as the checklist shows them. */
function DecisionNote({ heading, decision }: { heading: string; decision: ComparedDecision }) {
  return (
    <div className="space-y-1 rounded-card bg-secondary/40 px-3 py-2 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">{heading}</span>
        <StateLabel state={decision.state} />
      </p>
      {decision.reason ? (
        <p className="whitespace-pre-wrap break-words text-foreground">{decision.reason}</p>
      ) : null}
    </div>
  );
}

const EARLIER_DECISION = "Your decision on the earlier draft:";
const LATER_DECISION = "Decided on this draft:";

/** An earlier item's decision, read-only: nothing on this draft to carry it to. */
function EarlierDecisionNote({ item }: { item: ChecklistItemRef }) {
  return item.decision ? (
    <div className="mt-2">
      <DecisionNote heading={EARLIER_DECISION} decision={item.decision} />
    </div>
  ) : null;
}

type CarryResult = "saved" | "conflict" | "stale";

class CarryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CarryError";
  }
}

/**
 * Saves the earlier decision's state and reason as a new decision on the later item, through the
 * checklist's own `PUT /api/contracts/:id/decisions`. It never overwrites: `expectedUpdatedAt` is
 * null, so an item already decided on this draft answers 409 and nothing is written.
 */
async function carryDecision(
  target: CarryTarget,
  body: { itemKey: string; state: ClarifyDecisionState; reason: string; itemLabel: string },
): Promise<CarryResult> {
  const response = await fetch(`/api/contracts/${target.contractId}/decisions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ analysisId: target.analysisId, ...body, expectedUpdatedAt: null }),
  });
  if (response.status === 409) return "conflict";
  if (response.status === 422) return "stale";
  if (!response.ok) {
    throw new CarryError(response.status === 401 ? CARRY_SESSION_ENDED : CARRY_ERROR);
  }
  return "saved";
}

/**
 * A paired item's decisions: the one recorded on the earlier draft and, on this draft, either the
 * decision already recorded or **Carry to this draft**, one deliberate click per item. Nothing when
 * neither side has a decision.
 */
function CarryDecision({
  target,
  earlier,
  later,
  label,
  name,
}: {
  target: CarryTarget;
  earlier: ChecklistItemRef;
  later: ChecklistItemRef;
  /** The later item's wording, as the checklist saves it with a decision. */
  label: string;
  /** A short name for the button's accessible label. */
  name: string;
}) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);
  const refresh = () =>
    invalidateAfterWrite(
      queryClient,
      decisionsKey(target.contractId),
      ["contract", target.contractId, "compare", target.earlierId],
    );
  const carry = useMutation({
    mutationFn: (body: Parameters<typeof carryDecision>[1]) => carryDecision(target, body),
    onSuccess: async (result) => {
      setMessage(result === "conflict" ? CARRY_CONFLICT : result === "stale" ? CARRY_STALE : null);
      // Contract searches and the decisions filter match decisions, so they may be outdated too.
      if (result === "saved") void invalidateAfterWrite(queryClient, ["contracts"]);
      await refresh();
    },
    onError: (error) => setMessage(error instanceof CarryError ? error.message : CARRY_ERROR),
  });

  const decision = earlier.decision;
  if (!decision && !later.decision) return null;

  let action: ReactNode = null;
  if (later.decision) {
    action = <DecisionNote heading={LATER_DECISION} decision={later.decision} />;
  } else if (!decision) {
    action = null;
  } else if (!target.canCarry) {
    action = <p className="text-caption text-muted-foreground">{CARRY_NEEDS_ANALYSIS}</p>;
  } else if (!later.itemKey) {
    action = <p className="text-caption text-muted-foreground">{CARRY_AMBIGUOUS}</p>;
  } else {
    const itemKey = later.itemKey;
    action = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={carry.isPending}
        onClick={() => {
          setMessage(null);
          carry.mutate({
            itemKey,
            state: decision.state,
            reason: decision.reason,
            itemLabel: decisionItemLabel(label, name),
          });
        }}
      >
        {carry.isPending ? (
          <Loader2 className="animate-spin" aria-hidden="true" />
        ) : (
          <CornerDownRight aria-hidden="true" />
        )}
        Carry to this draft<span className="sr-only"> for {name}</span>
      </Button>
    );
  }

  return (
    <div className="mt-3 space-y-2">
      {decision ? <DecisionNote heading={EARLIER_DECISION} decision={decision} /> : null}
      {action}
      {message ? (
        <p role="alert" className="text-caption text-destructive">
          {message}
        </p>
      ) : null}
    </div>
  );
}

/** Whether either side of a pair holds a decision, so its unchanged list opens by itself. */
function hasDecision(pair: { earlier: ChecklistItemRef; later: ChecklistItemRef }): boolean {
  return Boolean(pair.earlier.decision || pair.later.decision);
}

/** A finding's checklist label and accessible name, as "Before you sign" words them. */
function findingCarryProps(finding: FindingSide) {
  const type = finding.type ?? "Risk";
  return { label: `Finding: ${type}`, name: `finding: ${type}` };
}

const FACT_LABELS: Record<FactChange["kind"], string> = {
  notice: "Notice period",
  renewal: "Renewal",
  payment: "Payment",
  term: "Term",
  fee: "Fee",
  penalty: "Cancellation penalty",
  obligation: "Obligation",
  "key-date": "Key date",
};

function factValue(change: FactChange, side: "before" | "after"): string | null {
  const value = (change[side] as FactSide<unknown> | null)?.value;
  if (!value) return null;
  switch (change.kind) {
    case "notice": {
      const notice = change[side]!.value;
      return notice.text ?? (notice.days !== null ? `${notice.days} days` : null);
    }
    case "renewal": {
      const renewal = change[side]!.value;
      return (
        [
          renewal.autoRenew === true
            ? "Renews automatically"
            : renewal.autoRenew === false
              ? "Does not renew automatically"
              : null,
          renewal.period,
        ]
          .filter(Boolean)
          .join(" · ") || null
      );
    }
    case "payment": {
      const payment = change[side]!.value;
      return [payment.amount, payment.frequency].filter(Boolean).join(" · ") || null;
    }
    case "term": {
      const term = change[side]!.value;
      return (
        [
          term.start ? `Starts ${term.start}` : null,
          term.end ? `Ends ${term.end}` : null,
          term.minimumTerm ? `Minimum term ${term.minimumTerm}` : null,
        ]
          .filter(Boolean)
          .join(" · ") || null
      );
    }
    case "key-date": {
      const keyDate = change[side]!.value;
      return keyDate.type ? `${keyDate.type}: ${keyDate.date}` : keyDate.date;
    }
    default:
      return change[side]!.value.text;
  }
}

function FactRow({ change }: { change: FactChange }) {
  const before = factValue(change, "before");
  const after = factValue(change, "after");
  return (
    <Item>
      <p className="text-sm font-medium text-foreground">{FACT_LABELS[change.kind]}</p>
      <dl className="mt-2 grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-caption text-muted-foreground">Earlier draft</dt>
          <dd className="text-sm text-foreground">
            {before ?? "Not stated"}
            {change.before ? <Quotation text={change.before.quotation} /> : null}
          </dd>
        </div>
        <div>
          <dt className="text-caption text-muted-foreground">This draft</dt>
          <dd className="text-sm text-foreground">
            {after ?? "Not stated"}
            {change.after ? <Quotation text={change.after.quotation} /> : null}
          </dd>
        </div>
      </dl>
    </Item>
  );
}

function hasDifferences(comparison: DraftComparison): boolean {
  const { findings, questions, facts } = comparison;
  return (
    findings.textRemoved.length > 0 ||
    findings.notReflagged.length > 0 ||
    findings.new.length > 0 ||
    findings.ambiguous.length > 0 ||
    findings.paired.some((pair) => pair.status === "changed") ||
    facts.some((fact) => fact.status !== "unchanged") ||
    questions.new.length > 0 ||
    questions.noLongerAsked.length > 0
  );
}

/** Coverage first: what each side's analysis couldn't see, and whether either is out of date. */
function CoverageNotes({
  comparison,
  titles,
}: {
  comparison: DraftComparison;
  titles: { earlier: string; later: string };
}) {
  const sides: { key: "earlier" | "later"; side: DraftComparisonSideSummary; title: string }[] = [
    { key: "earlier", side: comparison.earlier, title: titles.earlier },
    { key: "later", side: comparison.later, title: titles.later },
  ];
  const unsourced = sides.filter(({ side }) => side.sourceRevision === null);
  return (
    <div className="space-y-3">
      {comparison.partial ? (
        <div
          role="status"
          className="rounded-lg border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
        >
          <p className="font-medium text-highlight">Partial comparison</p>
          <p className="mt-1">
            This comparison may miss changes. Check the notes below before relying on it.
          </p>
        </div>
      ) : null}
      {sides.map(({ key, side, title }) =>
        side.stale ? (
          <div
            key={`stale-${key}`}
            className="rounded-lg border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
          >
            <p>
              {title}&apos;s analysis is out of date. Re-run its analysis before relying on this
              comparison.
            </p>
            <Link
              href={`/contracts/${encodeURIComponent(side.contractId)}`}
              className="mt-1 inline-block rounded text-sm text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Open {title}
            </Link>
          </div>
        ) : null,
      )}
      {sides.flatMap(({ key, side, title }) =>
        side.coverageGaps.map((gap, index) => (
          <div
            key={`gap-${key}-${index}`}
            className="rounded-lg bg-muted/40 px-4 py-3 text-sm text-foreground"
          >
            <p className="text-caption text-muted-foreground">
              {title} · {gap.label}
            </p>
            <p className="mt-1">{gap.text}</p>
          </div>
        )),
      )}
      {unsourced.map(({ key, title }) => (
        <p key={`unsourced-${key}`} className="text-sm text-muted-foreground">
          {title}&apos;s analysis has no verified source, so its quotations could not be checked.
        </p>
      ))}
      {comparison.revisionsDiffer === false ? (
        <p className="text-sm text-muted-foreground">Both analyses read the same text.</p>
      ) : null}
    </div>
  );
}

function ComparisonBody({
  comparison,
  titles,
  contractId,
  earlierId,
}: {
  comparison: DraftComparison;
  titles: { earlier: string; later: string };
  contractId: string;
  earlierId: string;
}) {
  const { findings, facts, questions } = comparison;
  const questionItems = comparison.questionItems;
  const target: CarryTarget = {
    contractId,
    earlierId,
    analysisId: comparison.later.analysisId,
    canCarry: comparison.later.canCarryDecisions === true,
  };
  const changedFindings = findings.paired.filter((pair) => pair.status === "changed");
  const unchangedFindings = findings.paired.filter((pair) => pair.status === "unchanged");
  const factsBy = (status: FactChange["status"]) => facts.filter((fact) => fact.status === status);
  const unchangedFacts = factsBy("unchanged");

  const unchangedFindingsToggle = (
    <UnchangedCount
      count={unchangedFindings.length}
      noun={["finding", "findings"]}
      defaultOpen={unchangedFindings.some(hasDecision)}
    >
      {unchangedFindings.map((pair) => (
        <li
          key={`${pair.earlier.number}-${pair.later.number}`}
          className="text-sm text-muted-foreground"
        >
          {pair.later.type ?? "Finding"}
          <CarryDecision
            target={target}
            earlier={pair.earlier}
            later={pair.later}
            {...findingCarryProps(pair.later)}
          />
        </li>
      ))}
    </UnchangedCount>
  );
  const unchangedFactsToggle = (
    <UnchangedCount count={unchangedFacts.length} noun={["fact", "facts"]}>
      {unchangedFacts.map((change, index) => (
        <li key={index} className="text-sm text-muted-foreground">
          {FACT_LABELS[change.kind]}: {factValue(change, "after")}
        </li>
      ))}
    </UnchangedCount>
  );
  const unchangedQuestionsToggle = (
    <UnchangedCount
      count={questions.unchanged.length}
      noun={["question", "questions"]}
      defaultOpen={questionItems?.unchanged.some(hasDecision) ?? false}
    >
      {questions.unchanged.map((question, index) => {
        const pair = questionItems?.unchanged[index];
        return (
          <li key={index} className="text-sm text-muted-foreground">
            {question}
            {pair ? (
              <CarryDecision
                target={target}
                earlier={pair.earlier}
                later={pair.later}
                label={pair.later.text}
                name={`question: ${pair.later.text}`}
              />
            ) : null}
          </li>
        );
      })}
    </UnchangedCount>
  );

  if (!hasDifferences(comparison)) {
    const hasUnchanged =
      unchangedFindings.length > 0 ||
      unchangedFacts.length > 0 ||
      questions.unchanged.length > 0;
    return (
      <div className="space-y-4">
        <CoverageNotes comparison={comparison} titles={titles} />
        <p className="text-sm text-foreground">No differences between the two analyses.</p>
        {hasUnchanged ? (
          <div className="space-y-2">
            {unchangedFindingsToggle}
            {unchangedFactsToggle}
            {unchangedQuestionsToggle}
          </div>
        ) : null}
        <p className="text-caption text-muted-foreground">{NOT_A_REDLINE}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <CoverageNotes comparison={comparison} titles={titles} />

      <div className="space-y-5">
        <h4 className="text-base font-semibold text-foreground">Findings</h4>
        <Group
          title="Quotation removed from the text"
          description="The earlier draft's quoted wording for these findings is no longer in this draft's text."
          count={findings.textRemoved.length}
        >
          {findings.textRemoved.map((finding) => (
            <Item key={finding.number}>
              <FindingBody finding={finding} />
              <EarlierDecisionNote item={finding} />
            </Item>
          ))}
        </Group>
        <Group
          title="Not flagged this time"
          description="This draft's analysis didn't flag these again. That isn't evidence of a fix: the quoted wording is still in the text, or the finding had no verified quotation."
          count={findings.notReflagged.length}
        >
          {findings.notReflagged.map((finding) => (
            <Item key={finding.number}>
              <FindingBody finding={finding} />
              <EarlierDecisionNote item={finding} />
            </Item>
          ))}
        </Group>
        <Group title="New in this draft" count={findings.new.length}>
          {findings.new.map((finding) => (
            <Item key={finding.number}>
              <FindingBody finding={finding} />
            </Item>
          ))}
        </Group>
        <Group
          title="Changed"
          description="The same kind of finding on both drafts, with a different quotation, severity or explanation."
          count={changedFindings.length}
        >
          {changedFindings.map((pair) => (
            <Item key={`${pair.earlier.number}-${pair.later.number}`}>
              <div className="grid gap-4 sm:grid-cols-2">
                <FindingBody finding={pair.earlier} label="Earlier draft" />
                <FindingBody finding={pair.later} label="This draft" />
              </div>
              <CarryDecision
                target={target}
                earlier={pair.earlier}
                later={pair.later}
                {...findingCarryProps(pair.later)}
              />
            </Item>
          ))}
        </Group>
        <Group
          title="Couldn't be matched"
          description="Both drafts have several findings of this kind, so none of them could be paired without guessing."
          count={findings.ambiguous.length}
        >
          {findings.ambiguous.map((group, index) => (
            <Item key={index}>
              <p className="text-sm font-medium text-foreground">{group.type ?? "Finding"}</p>
              <div className="mt-2 grid gap-4 sm:grid-cols-2">
                <div className="space-y-3">
                  {group.earlier.map((finding) => (
                    <div key={finding.number}>
                      <FindingBody finding={finding} label="Earlier draft" />
                      <EarlierDecisionNote item={finding} />
                    </div>
                  ))}
                </div>
                <div className="space-y-3">
                  {group.later.map((finding) => (
                    <FindingBody key={finding.number} finding={finding} label="This draft" />
                  ))}
                </div>
              </div>
            </Item>
          ))}
        </Group>
        {unchangedFindingsToggle}
      </div>

      <div className="space-y-5">
        <h4 className="text-base font-semibold text-foreground">Cited facts</h4>
        <Group title="Changed value" count={factsBy("changed").length}>
          {factsBy("changed").map((change, index) => (
            <FactRow key={`changed-${index}`} change={change} />
          ))}
        </Group>
        <Group
          title="Only in this draft's analysis"
          count={factsBy("added").length}
        >
          {factsBy("added").map((change, index) => (
            <FactRow key={`added-${index}`} change={change} />
          ))}
        </Group>
        <Group
          title="Only in the earlier draft's analysis"
          count={factsBy("removed").length}
        >
          {factsBy("removed").map((change, index) => (
            <FactRow key={`removed-${index}`} change={change} />
          ))}
        </Group>
        <Group
          title="Same value, reworded clause"
          description="The value is the same, but the earlier draft's quoted wording is no longer in this draft's text."
          count={factsBy("wordingChanged").length}
        >
          {factsBy("wordingChanged").map((change, index) => (
            <FactRow key={`reworded-${index}`} change={change} />
          ))}
        </Group>
        {unchangedFactsToggle}
      </div>

      <div className="space-y-5">
        <h4 className="text-base font-semibold text-foreground">Questions to ask</h4>
        <Group title="New questions" count={questions.new.length}>
          {questions.new.map((question, index) => (
            <Item key={index}>
              <p className="text-sm text-foreground">{question}</p>
            </Item>
          ))}
        </Group>
        <Group title="No longer asked" count={questions.noLongerAsked.length}>
          {questions.noLongerAsked.map((question, index) => {
            const item = questionItems?.noLongerAsked[index];
            return (
              <Item key={index}>
                <p className="text-sm text-foreground">{question}</p>
                {item ? <EarlierDecisionNote item={item} /> : null}
              </Item>
            );
          })}
        </Group>
        {unchangedQuestionsToggle}
      </div>
    </div>
  );
}

/**
 * "Changes since ‹earlier title›": the comparison of an earlier draft's latest analysis with this
 * contract's (`GET /api/contracts/:id/compare`). Coverage, partial and stale notices come before
 * any change list, and the section always says it compares stored analyses, not text. When the
 * earlier draft answers 404 (deleted, or no longer analysed), `onUnavailable` runs once.
 */
export function DraftComparisonSection({
  contractId,
  contractTitle,
  earlierId,
  onStop,
  onUnavailable,
}: {
  contractId: string;
  contractTitle: string;
  earlierId: string;
  onStop: () => void;
  onUnavailable: () => void;
}) {
  const headingId = useId();
  const comparison = useQuery(draftComparisonOptions(contractId, earlierId));
  // The compare answer carries ids only; the earlier title is the owner's own contract's.
  const earlier = useQuery(contractDetailOptions(earlierId));
  const status = (comparison.error as ApiError | null)?.response?.status;
  const unavailable = status === 404;

  useEffect(() => {
    if (unavailable) onUnavailable();
  }, [unavailable, onUnavailable]);

  const earlierTitle = earlier.data ? titleOf(earlier.data.title) : "the earlier draft";
  const titles = { earlier: earlier.data ? earlierTitle : "The earlier draft", later: contractTitle };

  return (
    <Card role="region" aria-labelledby={headingId}>
      <CardHeader className="flex flex-col gap-3 space-y-0 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle id={headingId} className="flex items-center gap-2">
            <GitCompareArrows className="h-5 w-5 shrink-0" aria-hidden="true" />
            Changes since {earlierTitle}
          </CardTitle>
          <CardDescription>{NOT_A_REDLINE}</CardDescription>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onStop} className="shrink-0">
          <X className="mr-2 h-4 w-4" aria-hidden="true" />
          Stop comparing
        </Button>
      </CardHeader>
      <CardContent>
        {unavailable ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {EARLIER_DRAFT_UNAVAILABLE}
          </p>
        ) : comparison.data ? (
          // A failed background refetch keeps the comparison already on screen, marked outdated
          // with a retry so a refresh failure after re-analysis never looks current.
          <div className="space-y-4">
            {comparison.isError ? (
              <div
                role="alert"
                className="flex flex-col items-start gap-3 rounded-lg border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground sm:flex-row sm:items-center sm:justify-between"
              >
                <p>
                  The comparison could not be refreshed, so the results below may be out of date.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={comparison.isFetching}
                  onClick={() => void comparison.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : null}
            <ComparisonBody
              comparison={comparison.data}
              titles={titles}
              contractId={contractId}
              earlierId={earlierId}
            />
          </div>
        ) : comparison.isError ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="text-sm text-muted-foreground">
              The comparison could not be loaded.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void comparison.refetch()}
            >
              Try again
            </Button>
          </div>
        ) : (
          <div className="space-y-3" aria-hidden="true">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
