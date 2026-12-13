"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, CornerDownRight, GitCompareArrows, Loader2, X } from "lucide-react";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { apiClient, type ApiError } from "@/lib/api-client";
import type { BriefComparison } from "@/lib/analysis-brief";
import { UNCLEAR_ATTRIBUTIONS_HEADING, UNCLEAR_KIND_LABELS } from "@/lib/analysis-clarify";
import {
  CLARIFY_DECISION_STATE_LABELS,
  isClarifyDecisionState,
  type ClarifyDecisionState,
} from "@/lib/clarify-decision-constants";
import type {
  AttributionMove,
  ChecklistItemRef,
  ComparedDecision,
  DraftComparison,
  DraftComparisonSideSummary,
  DraftComparisonUnclear,
  FactChange,
  FindingSide,
  UnclearSide,
} from "@/lib/draft-comparison";
import {
  ATTRIBUTION_MOVE_LABELS,
  ATTRIBUTION_MOVES_HEADING,
  ATTRIBUTION_MOVES_NOTE,
  attributionMoveLabel,
  COMPARISON_GROUPS,
  EARLIER_DECISION,
  FACT_LABELS,
  factValue,
  NOT_A_REDLINE,
  PARTIAL_COMPARISON,
  PARTIAL_COMPARISON_DETAIL,
  SAME_TEXT_NOTE,
  staleSideNote,
  unsourcedSideNote,
} from "@/lib/draft-comparison-labels";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import {
  decisionItemLabel,
  decisionsKey,
  type StoredClarifyDecision,
} from "@/components/clarify-decisions";
import { useWorkspaceList } from "@/lib/use-workspace-list";
import {
  contractDetailOptions,
  type ContractRevisionLink,
} from "@/lib/workspace-query-options";
import { cn, formatDate, getRiskColor } from "@/lib/utils";
import {
  CONTRACT_SECTION_TARGET,
  contractSectionTarget,
} from "@/lib/contract-sections";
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

export { NOT_A_REDLINE };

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

/**
 * The comparison the brief lists under "Changes from the earlier draft", from the section's own
 * cache entry (`draftComparisonOptions`), so a comparison already on screen costs no second request.
 * `earlierId` is the draft on screen (`?compare=`) or, when none is, the linked earlier draft.
 * Undefined, with no request made, when it is not `enabled` (no analysis, or a historical one) or
 * there is no earlier draft. The title comes from the earlier contract's cached detail when the
 * section loaded it, otherwise from `earlierTitle`; it never fetches the detail itself.
 */
export function useBriefComparison({
  contractId,
  earlierId,
  earlierTitle,
  analysisId,
  enabled,
}: {
  contractId: string;
  earlierId: string | null | undefined;
  /** The earlier draft's title when the page already knows it (the linked draft's). */
  earlierTitle?: string | null;
  /** This contract's latest analysis; a comparison of any other is not yet current. */
  analysisId: string | null | undefined;
  enabled: boolean;
}): BriefComparison | undefined {
  const active =
    enabled && !!earlierId && earlierId.toLowerCase() !== contractId.toLowerCase();
  const query = useQuery({
    ...draftComparisonOptions(contractId, earlierId ?? ""),
    enabled: active,
    // The brief only reads the comparison: coming back to the tab needn't ask the server again and
    // rebuild the printed brief. The section on screen keeps its own refresh on focus.
    refetchOnWindowFocus: false,
  });
  const detail = useQuery({ ...contractDetailOptions(earlierId ?? ""), enabled: false });
  const cachedTitle = active ? detail.data?.title : undefined;
  const { data, error, isError, isFetching } = query;
  const status = (error as ApiError | null)?.response?.status;
  // Fetching matters only while the cached comparison is of an older analysis; a refetch of a
  // current one leaves the brief's comparison, and the printed brief built from it, as they are.
  const outdated = Boolean(data && analysisId && data.later?.analysisId !== analysisId);
  const outdatedLoading = outdated && isFetching;

  return useMemo<BriefComparison | undefined>(() => {
    if (!active) return undefined;
    const title =
      (typeof cachedTitle === "string" && cachedTitle.trim() ? cachedTitle : null) ??
      earlierTitle ??
      null;
    if (status === 404) return { status: "unavailable", earlierTitle: title };
    // A failed refresh leaves an older comparison in the cache; the brief doesn't pass it on.
    if (isError) return { status: "error", earlierTitle: title };
    if (!data) return { status: "loading", earlierTitle: title };
    if (outdated) return { status: outdatedLoading ? "loading" : "error", earlierTitle: title };
    return { status: "loaded", earlierTitle: title, comparison: data };
  }, [active, cachedTitle, earlierTitle, status, isError, data, outdated, outdatedLoading]);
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
          <span className="text-caption font-semibold text-primary-text">{LINKED_DRAFT_LABEL}</span>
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
        <h4 id={headingId} className="text-sm font-semibold text-foreground">
          {title} <span className="font-normal text-muted-foreground">({count})</span>
        </h4>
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
  label,
  defaultOpen = false,
  children,
}: {
  count: number;
  noun: [string, string];
  /** The toggle's text in place of "N unchanged ‹noun›". */
  label?: string;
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
          {label ?? `${count} unchanged ${count === 1 ? noun[0] : noun[1]}`}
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
  "This draft's analysis has changed, so nothing was carried. The comparison has been refreshed.";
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

const LATER_DECISION = "Decided on this draft:";

/** An earlier item's decision, read-only: nothing on this draft to carry it to. */
function EarlierDecisionNote({ item }: { item: ChecklistItemRef }) {
  return item.decision ? (
    <div className="mt-2">
      <DecisionNote heading={EARLIER_DECISION} decision={item.decision} />
    </div>
  ) : null;
}

/**
 * What a carry did: saved, with the decision as the API stored it (null if its answer could not be
 * read as one), or nothing written because the item was already decided (409) or the draft's
 * analysis changed (422).
 */
type CarryOutcome =
  | { result: "saved"; decision: StoredClarifyDecision | null }
  | { result: "conflict" }
  | { result: "stale" };

class CarryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CarryError";
  }
}

/** The saved decision in a successful PUT's answer, for exactly the item carried to; else null. */
function savedDecision(
  value: unknown,
  target: CarryTarget,
  itemKey: string,
): StoredClarifyDecision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const decision = value as Record<string, unknown>;
  const strings = ["id", "contractId", "sourceRevision", "reason", "itemLabel", "createdAt", "updatedAt"];
  if (
    strings.some((key) => typeof decision[key] !== "string") ||
    (decision.analysisId !== null && typeof decision.analysisId !== "string") ||
    !isClarifyDecisionState(decision.state) ||
    decision.itemKey !== itemKey ||
    (decision.contractId as string).toLowerCase() !== target.contractId.toLowerCase()
  )
    return null;
  return decision as StoredClarifyDecision;
}

/**
 * Saves the earlier decision's state and reason as a new decision on the later item, through the
 * checklist's own `PUT /api/contracts/:id/decisions`. It never overwrites: `expectedUpdatedAt` is
 * null, so an item already decided on this draft answers 409 and nothing is written.
 */
async function carryDecision(
  target: CarryTarget,
  body: { itemKey: string; state: ClarifyDecisionState; reason: string; itemLabel: string },
): Promise<CarryOutcome> {
  const response = await fetch(`/api/contracts/${target.contractId}/decisions`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      analysisId: target.analysisId,
      ...body,
      expectedUpdatedAt: null,
      requireLatestAnalysis: true,
    }),
  });
  if (response.status === 409) return { result: "conflict" };
  if (response.status === 422) return { result: "stale" };
  if (!response.ok) {
    throw new CarryError(response.status === 401 ? CARRY_SESSION_ENDED : CARRY_ERROR);
  }
  const answer: unknown = await response.json().catch(() => null);
  return { result: "saved", decision: savedDecision(answer, target, body.itemKey) };
}

/**
 * Puts a carried decision in the "Before you sign" card's cached list, as the card's own saves do,
 * so its item shows the decision with no round trip. A list read already on its way started before
 * the save and would land over it, so it is cancelled and read again afterwards.
 */
async function storeCarriedDecision(
  queryClient: QueryClient,
  contractId: string,
  decision: StoredClarifyDecision,
) {
  const key = decisionsKey(contractId);
  const inFlight = queryClient.isFetching({ queryKey: key, exact: true }) > 0;
  if (inFlight) await queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<StoredClarifyDecision[]>(key, (list) => {
    if (!list) return list;
    return list.some((each) => each.id === decision.id)
      ? list.map((each) => (each.id === decision.id ? decision : each))
      : [...list, decision];
  });
  if (inFlight) void invalidateAfterWrite(queryClient, key);
}

type CarryDecisionProps = {
  target: CarryTarget;
  earlier: ChecklistItemRef;
  later: ChecklistItemRef;
  /** The later item's wording, as the checklist saves it with a decision. */
  label: string;
  /** A short name for the button's accessible label. */
  name: string;
};

/**
 * A paired item's decisions, or nothing at all on a read-only comparison (`target` null), which
 * has no later draft to record a decision on.
 */
function CarryDecision({
  target,
  ...props
}: Omit<CarryDecisionProps, "target"> & { target: CarryTarget | null }) {
  return target ? <CarryDecisionControl target={target} {...props} /> : null;
}

/**
 * A paired item's decisions: the one recorded on the earlier draft and, on this draft, either the
 * decision already recorded or **Carry to this draft**, one deliberate click per item. Nothing when
 * neither side has a decision.
 */
function CarryDecisionControl({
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
  // The decision this button just saved, shown as decided here while the comparison still holds the
  // item it was carried onto; the comparison, refreshed in the background, then shows its own.
  const [carried, setCarried] = useState<{
    decision: ComparedDecision;
    onto: ChecklistItemRef;
  } | null>(null);
  const compareKey = ["contract", target.contractId, "compare", target.earlierId];
  const refresh = () =>
    invalidateAfterWrite(queryClient, decisionsKey(target.contractId), compareKey);
  const carry = useMutation({
    mutationFn: ({ body }: { body: Parameters<typeof carryDecision>[1]; onto: ChecklistItemRef }) =>
      carryDecision(target, body),
    onSuccess: async (outcome, { onto }) => {
      if (outcome.result === "saved") {
        setMessage(null);
        // Contract searches and the decisions filter match decisions, so they may be outdated too.
        if (outcome.decision) {
          const { id, state, reason, updatedAt } = outcome.decision;
          setCarried({ decision: { id, state, reason, updatedAt }, onto });
          await storeCarriedDecision(queryClient, target.contractId, outcome.decision);
          void invalidateAfterWrite(queryClient, ["contracts"], compareKey);
          return;
        }
        void invalidateAfterWrite(queryClient, ["contracts"]);
        await refresh();
        return;
      }
      setMessage(outcome.result === "conflict" ? CARRY_CONFLICT : CARRY_STALE);
      await refresh();
    },
    onError: (error) => setMessage(error instanceof CarryError ? error.message : CARRY_ERROR),
  });

  const decision = earlier.decision;
  const decidedHere =
    later.decision ?? (carried && carried.onto === later ? carried.decision : null);
  if (!decision && !decidedHere) return null;

  let action: ReactNode = null;
  if (decidedHere) {
    action = <DecisionNote heading={LATER_DECISION} decision={decidedHere} />;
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
            body: {
              itemKey,
              state: decision.state,
              reason: decision.reason,
              itemLabel: decisionItemLabel(label, name),
            },
            onto: later,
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

/** An Unclear item's checklist label and accessible name, as "Before you sign" words them. */
function unclearCarryProps(item: UnclearSide) {
  const label = `${UNCLEAR_KIND_LABELS[item.kind] ?? "Item"}: ${item.value}`;
  return { label, name: label };
}

const NO_UNCLEAR: DraftComparisonUnclear = {
  paired: [],
  textRemoved: [],
  noLongerUnclear: [],
  new: [],
};

/** A comparison's Unclear items; a response from before they were compared has none. */
function unclearOf(comparison: DraftComparison): DraftComparisonUnclear {
  return comparison.unclear ?? NO_UNCLEAR;
}

/** An Unclear item: its kind, value and verified quotation. */
function UnclearBody({ item }: { item: UnclearSide }) {
  return (
    <div className="space-y-1">
      <p className="text-sm text-foreground">
        <span className="font-medium">{UNCLEAR_KIND_LABELS[item.kind] ?? "Item"}:</span>{" "}
        {item.value}
      </p>
      <Quotation text={item.quotation} />
    </div>
  );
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

/** A comparison's items whose party moved; a response from before they were compared has none. */
function attributionMovesOf(comparison: DraftComparison): AttributionMove[] {
  return comparison.attributionMoves ?? [];
}

/** A paired item whose party moved: each side's party label and verified quotation. */
function AttributionMoveRow({ move }: { move: AttributionMove }) {
  return (
    <Item>
      <p className="text-sm text-foreground">
        <span className="font-medium">{ATTRIBUTION_MOVE_LABELS[move.kind] ?? "Item"}:</span>{" "}
        {move.later.text || move.earlier.text}
      </p>
      <dl className="mt-2 grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-caption text-muted-foreground">Earlier draft</dt>
          <dd className="text-sm text-foreground">
            {attributionMoveLabel(move, "earlier")}
            <Quotation text={move.earlier.quotation} />
          </dd>
        </div>
        <div>
          <dt className="text-caption text-muted-foreground">This draft</dt>
          <dd className="text-sm text-foreground">
            {attributionMoveLabel(move, "later")}
            <Quotation text={move.later.quotation} />
          </dd>
        </div>
      </dl>
    </Item>
  );
}

function hasDifferences(comparison: DraftComparison): boolean {
  const { findings, questions, facts } = comparison;
  const unclear = unclearOf(comparison);
  return (
    attributionMovesOf(comparison).length > 0 ||
    unclear.textRemoved.length > 0 ||
    unclear.noLongerUnclear.length > 0 ||
    unclear.new.length > 0 ||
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
  readOnly,
}: {
  comparison: DraftComparison;
  titles: { earlier: string; later: string };
  /** No link to either draft's contract page: a read-only comparison's drafts have none. */
  readOnly: boolean;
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
          <p className="font-medium text-highlight">{PARTIAL_COMPARISON}</p>
          <p className="mt-1">{PARTIAL_COMPARISON_DETAIL}</p>
        </div>
      ) : null}
      {sides.map(({ key, side, title }) =>
        side.stale ? (
          <div
            key={`stale-${key}`}
            className="rounded-lg border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
          >
            <p>{staleSideNote(title)}</p>
            {readOnly ? null : (
              <Link
                href={`/contracts/${encodeURIComponent(side.contractId)}`}
                className="mt-1 inline-block rounded text-sm text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Open {title}
              </Link>
            )}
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
          {unsourcedSideNote(title)}
        </p>
      ))}
      {comparison.revisionsDiffer === false ? (
        <p className="text-sm text-muted-foreground">{SAME_TEXT_NOTE}</p>
      ) : null}
    </div>
  );
}

/**
 * A comparison's change lists, as "Changes since ‹earlier›" shows them, from a `DraftComparison`
 * already in hand. With `readOnly` (`/sample`'s fictional drafts) it renders no write or navigation
 * control: no **Carry to this draft** and no link to a stale side's contract page. Otherwise
 * `contractId` and `earlierId` name the two contracts a carried decision is saved and refreshed for.
 */
export function DraftComparisonView({
  comparison,
  titles,
  ...access
}: {
  comparison: DraftComparison;
  titles: { earlier: string; later: string };
} & (
  | { readOnly: true }
  | { readOnly?: false; contractId: string; earlierId: string }
)) {
  const { findings, facts, questions } = comparison;
  const questionItems = comparison.questionItems;
  const attributionMovesHeadingId = useId();
  const unclear = unclearOf(comparison);
  const attributionMoves = attributionMovesOf(comparison);
  const hasUnclear =
    unclear.paired.length > 0 ||
    unclear.textRemoved.length > 0 ||
    unclear.noLongerUnclear.length > 0 ||
    unclear.new.length > 0;
  const target: CarryTarget | null = access.readOnly
    ? null
    : {
        contractId: access.contractId,
        earlierId: access.earlierId,
        analysisId: comparison.later.analysisId,
        canCarry: comparison.later.canCarryDecisions === true,
      };
  const readOnly = target === null;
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
  const unchangedUnclearToggle = (
    <UnchangedCount
      count={unclear.paired.length}
      noun={["item", "items"]}
      label={`${unclear.paired.length} ${unclear.paired.length === 1 ? "item" : "items"} still Unclear on both drafts`}
      defaultOpen={unclear.paired.some(hasDecision)}
    >
      {unclear.paired.map((pair, index) => (
        <li key={index} className="text-sm text-muted-foreground">
          {unclearCarryProps(pair.later).label}
          <CarryDecision
            target={target}
            earlier={pair.earlier}
            later={pair.later}
            {...unclearCarryProps(pair.later)}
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
      unclear.paired.length > 0 ||
      unchangedFacts.length > 0 ||
      questions.unchanged.length > 0;
    return (
      <div className="space-y-4">
        <CoverageNotes comparison={comparison} titles={titles} readOnly={readOnly} />
        <p className="text-sm text-foreground">No differences between the two analyses.</p>
        {hasUnchanged ? (
          <div className="space-y-2">
            {unchangedFindingsToggle}
            {unchangedUnclearToggle}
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
      <CoverageNotes comparison={comparison} titles={titles} readOnly={readOnly} />

      <div className="space-y-5">
        <h3 className="text-base font-semibold text-foreground">Findings</h3>
        <Group
          {...COMPARISON_GROUPS.findingsTextRemoved}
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
          {...COMPARISON_GROUPS.findingsNotReflagged}
          count={findings.notReflagged.length}
        >
          {findings.notReflagged.map((finding) => (
            <Item key={finding.number}>
              <FindingBody finding={finding} />
              <EarlierDecisionNote item={finding} />
            </Item>
          ))}
        </Group>
        <Group {...COMPARISON_GROUPS.findingsNew} count={findings.new.length}>
          {findings.new.map((finding) => (
            <Item key={finding.number}>
              <FindingBody finding={finding} />
            </Item>
          ))}
        </Group>
        <Group
          {...COMPARISON_GROUPS.findingsChanged}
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
          {...COMPARISON_GROUPS.findingsAmbiguous}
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

      {hasUnclear ? (
        <div className="space-y-5">
          <h3 className="text-base font-semibold text-foreground">
            {UNCLEAR_ATTRIBUTIONS_HEADING}
          </h3>
          <Group
            {...COMPARISON_GROUPS.unclearTextRemoved}
            count={unclear.textRemoved.length}
          >
            {unclear.textRemoved.map((item, index) => (
              <Item key={index}>
                <UnclearBody item={item} />
                <EarlierDecisionNote item={item} />
              </Item>
            ))}
          </Group>
          <Group
            {...COMPARISON_GROUPS.unclearNoLongerListed}
            count={unclear.noLongerUnclear.length}
          >
            {unclear.noLongerUnclear.map((item, index) => (
              <Item key={index}>
                <UnclearBody item={item} />
                <EarlierDecisionNote item={item} />
              </Item>
            ))}
          </Group>
          <Group {...COMPARISON_GROUPS.unclearNew} count={unclear.new.length}>
            {unclear.new.map((item, index) => (
              <Item key={index}>
                <UnclearBody item={item} />
              </Item>
            ))}
          </Group>
          {unchangedUnclearToggle}
        </div>
      ) : null}

      <div className="space-y-5">
        <h3 className="text-base font-semibold text-foreground">Cited facts</h3>
        <Group {...COMPARISON_GROUPS.factsChanged} count={factsBy("changed").length}>
          {factsBy("changed").map((change, index) => (
            <FactRow key={`changed-${index}`} change={change} />
          ))}
        </Group>
        <Group
          {...COMPARISON_GROUPS.factsAdded}
          count={factsBy("added").length}
        >
          {factsBy("added").map((change, index) => (
            <FactRow key={`added-${index}`} change={change} />
          ))}
        </Group>
        <Group
          {...COMPARISON_GROUPS.factsRemoved}
          count={factsBy("removed").length}
        >
          {factsBy("removed").map((change, index) => (
            <FactRow key={`removed-${index}`} change={change} />
          ))}
        </Group>
        <Group
          {...COMPARISON_GROUPS.factsWordingChanged}
          count={factsBy("wordingChanged").length}
        >
          {factsBy("wordingChanged").map((change, index) => (
            <FactRow key={`reworded-${index}`} change={change} />
          ))}
        </Group>
        {unchangedFactsToggle}
      </div>

      {attributionMoves.length > 0 ? (
        <section aria-labelledby={attributionMovesHeadingId} className="space-y-3">
          <div>
            <h3
              id={attributionMovesHeadingId}
              className="text-base font-semibold text-foreground"
            >
              {ATTRIBUTION_MOVES_HEADING}
            </h3>
            <p className="mt-1 text-caption text-muted-foreground">{ATTRIBUTION_MOVES_NOTE}</p>
          </div>
          <ul className="space-y-3">
            {attributionMoves.map((move, index) => (
              <AttributionMoveRow key={`${move.kind}-${index}`} move={move} />
            ))}
          </ul>
        </section>
      ) : null}

      <div className="space-y-5">
        <h3 className="text-base font-semibold text-foreground">Questions to ask</h3>
        <Group {...COMPARISON_GROUPS.questionsNew} count={questions.new.length}>
          {questions.new.map((question, index) => (
            <Item key={index}>
              <p className="text-sm text-foreground">{question}</p>
            </Item>
          ))}
        </Group>
        <Group {...COMPARISON_GROUPS.questionsNoLongerAsked} count={questions.noLongerAsked.length}>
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
 * The "Changes since ‹earlier title›" card: its heading, the "not a redline" line, **Stop
 * comparing** and the comparison's content. With `focusOnMount` the heading takes focus once it
 * appears, for a card opened by a control on the page (`/sample`'s toggle).
 */
export function DraftComparisonCard({
  earlierTitle,
  onStop,
  focusOnMount = false,
  intro,
  children,
}: {
  earlierTitle: string;
  onStop: () => void;
  focusOnMount?: boolean;
  /** A line under the "not a redline" one, such as `/sample`'s note that both drafts are fictional. */
  intro?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Once, when the card appears: a re-render never pulls focus back.
  const focusHeading = useRef(focusOnMount);
  useEffect(() => {
    if (focusHeading.current) headingRef.current?.focus();
  }, []);
  return (
    <Card
      {...contractSectionTarget("compare")}
      role="region"
      aria-labelledby={headingId}
      className={CONTRACT_SECTION_TARGET}
    >
      <CardHeader className="flex flex-col gap-3 space-y-0 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle
            as="h2"
            id={headingId}
            ref={headingRef}
            tabIndex={focusOnMount ? -1 : undefined}
            className={cn("flex items-center gap-2", focusOnMount && "focus:outline-none")}
          >
            <GitCompareArrows className="h-5 w-5 shrink-0" aria-hidden="true" />
            Changes since {earlierTitle}
          </CardTitle>
          <CardDescription>{NOT_A_REDLINE}</CardDescription>
          {intro}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onStop} className="shrink-0">
          <X className="mr-2 h-4 w-4" aria-hidden="true" />
          Stop comparing
        </Button>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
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
    <DraftComparisonCard earlierTitle={earlierTitle} onStop={onStop}>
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
          <DraftComparisonView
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
    </DraftComparisonCard>
  );
}
