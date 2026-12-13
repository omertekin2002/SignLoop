"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { Bot, ClipboardCheck, MessageSquare, NotebookPen, Search, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  capContractSearch,
  CONTRACT_ADDED_FILTERS,
  CONTRACT_DECISION_FILTERS,
  CONTRACT_STATUS_FILTERS,
  describeContractListFilters,
  hasContractListFilters,
  isContractAddedFilter,
  isContractDecisionFilter,
  isContractStatusFilter,
  splitExcerptMatches,
  type ChatSearchMatch,
  type ContractAddedFilter,
  type ContractDecisionFilter,
  type ContractListFilters,
  type ContractNotesSearchField,
  type ContractSearchMatch,
  type ContractStatusFilter,
} from "@/lib/contract-search";
import { CLARIFY_DECISION_STATE_LABELS } from "@/lib/clarify-decision-constants";
import { CONTRACT_NOTE_FIELD_LABELS } from "@/lib/contract-notes-constants";
import { cn } from "@/lib/utils";
import {
  useWorkspaceList,
  type WorkspaceListFilters,
} from "@/lib/use-workspace-list";

export const CONTRACT_SEARCH_DEBOUNCE_MS = 300;

export type SearchableContract = {
  id: string;
  title: string;
  projectId?: string | null;
  /** The project a contract is filed in; only searches and filters return contracts in projects. */
  projectTitle?: string | null;
  /** Where a searched contract matched; absent when the list was not searched. */
  match?: ContractSearchMatch;
};

export type SearchableProject = {
  id: string;
  title: string;
};

export type SearchableChatThread = {
  id: string;
  title: string;
  /** Where a searched chat matched; absent when the list was not searched. */
  match?: ChatSearchMatch;
};

/** The search box's text, and the trimmed term it settles on after typing pauses. Clearing is immediate. */
export function useWorkspaceSearch(delay = CONTRACT_SEARCH_DEBOUNCE_MS) {
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");

  useEffect(() => {
    const next = input.trim();
    if (next === search) return;
    const timer = setTimeout(() => setSearch(next), delay);
    return () => clearTimeout(timer);
  }, [delay, input, search]);

  const clear = useCallback(() => {
    setInput("");
    setSearch("");
  }, []);

  return { input, setInput, search, clear };
}

export const useContractSearch = useWorkspaceSearch;

/** A search box's text, held outside React state so typing re-renders only the field reading it. */
export type SearchInputStore = {
  get: () => string;
  set: (value: string) => void;
  subscribe: (listener: () => void) => () => void;
};

function createSearchInputStore(): SearchInputStore {
  let value = "";
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type IsolatedWorkspaceSearch = {
  /** The box's text; render it with `WorkspaceSearchInput`. */
  input: SearchInputStore;
  /** The trimmed term, settled after typing pauses. */
  search: string;
  clear: () => void;
};

/**
 * `useWorkspaceSearch` for a large owner: the owner re-renders only when the term settles or is
 * cleared, not on every keystroke, because the typed text lives in a store that only
 * `WorkspaceSearchInput` reads. Same debounce, and clearing is immediate.
 */
export function useIsolatedWorkspaceSearch(
  delay = CONTRACT_SEARCH_DEBOUNCE_MS,
): IsolatedWorkspaceSearch {
  const [input] = useState(createSearchInputStore);
  const [search, setSearch] = useState("");
  const settled = useRef("");

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = input.subscribe(() => {
      clearTimeout(timer);
      const next = input.get().trim();
      if (next === settled.current) return;
      timer = setTimeout(() => {
        settled.current = next;
        setSearch(next);
      }, delay);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [delay, input]);

  const clear = useCallback(() => {
    settled.current = "";
    setSearch("");
    input.set("");
  }, [input]);

  return useMemo(() => ({ input, search, clear }), [clear, input, search]);
}

type SearchFieldProps = {
  value: string;
  onChange: (value: string) => void;
  onClear: () => void;
};

/** One of the search fields below, showing what is typed into an isolated search. */
export function WorkspaceSearchInput({
  search,
  field: Field,
  className,
}: {
  search: Pick<IsolatedWorkspaceSearch, "input" | "clear">;
  field: ComponentType<SearchFieldProps & { className?: string }>;
  className?: string;
}) {
  const { input, clear } = search;
  const value = useSyncExternalStore(input.subscribe, input.get, input.get);
  return (
    <Field
      value={value}
      onChange={input.set}
      onClear={clear}
      className={className}
    />
  );
}

/** A labelled search box, capped at the length the API accepts: Escape or the clear button empties it at once. */
export function WorkspaceSearchField({
  label,
  placeholder,
  value,
  onChange,
  onClear,
  compact = false,
  className,
}: SearchFieldProps & {
  label: string;
  placeholder: string;
  /** A smaller field for the sidebar, whose label is read by assistive technology only. */
  compact?: boolean;
  className?: string;
}) {
  const id = useId();

  return (
    <div className={cn(compact ? "py-1" : "mb-6 max-w-md", className)}>
      <Label htmlFor={id} className={cn(compact && "sr-only")}>
        {label}
      </Label>
      <div className={cn("relative", !compact && "mt-2")}>
        <Search
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute top-1/2 -translate-y-1/2 text-muted-foreground",
            compact ? "left-3 h-3.5 w-3.5" : "left-4 h-4 w-4",
          )}
        />
        <Input
          id={id}
          type="search"
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          className={cn(
            "[&::-webkit-search-cancel-button]:hidden",
            compact ? "h-8 pl-8 pr-8 md:text-xs" : "bg-card pl-10 pr-10",
            !value && "text-ellipsis pr-3",
          )}
          // Capped here as the API counts, in code points after trimming; a native maxLength counts
          // UTF-16 code units, and leading spaces too.
          onChange={(event) => onChange(capContractSearch(event.target.value))}
          onKeyDown={(event) => {
            if (event.key === "Escape" && value) {
              event.preventDefault();
              onClear();
            }
          }}
        />
        {value ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "absolute top-1/2 -translate-y-1/2 text-muted-foreground",
              compact ? "right-0.5 h-7 w-7" : "right-1 h-8 w-8",
            )}
            aria-label="Clear search"
            onClick={onClear}
          >
            <X className={compact ? "h-3.5 w-3.5" : "h-4 w-4"} />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function ContractSearchField(
  props: SearchFieldProps & { className?: string },
) {
  return (
    <WorkspaceSearchField
      label="Search contracts"
      placeholder="Search titles, text, analyses, notes and decisions"
      {...props}
    />
  );
}

export function ProjectSearchField(
  props: SearchFieldProps & { className?: string },
) {
  return (
    <WorkspaceSearchField
      label="Search projects"
      placeholder="Search by project name"
      {...props}
    />
  );
}

export function ChatSearchField(
  props: SearchFieldProps & { className?: string },
) {
  return (
    <WorkspaceSearchField
      label="Search chats"
      placeholder="Search titles and messages"
      compact
      {...props}
    />
  );
}

/**
 * The contracts list's status, added-date and decision filters. They apply at once; there is
 * nothing to debounce.
 */
export function useContractFilters() {
  const [status, setStatus] = useState<ContractStatusFilter | null>(null);
  const [added, setAdded] = useState<ContractAddedFilter | null>(null);
  const [decisions, setDecisions] = useState<ContractDecisionFilter | null>(
    null,
  );

  const clear = useCallback(() => {
    setStatus(null);
    setAdded(null);
    setDecisions(null);
  }, []);

  const filters = useMemo<ContractListFilters>(
    () => ({ status, added, decisions }),
    [status, added, decisions],
  );

  return {
    filters,
    active: hasContractListFilters(filters),
    setStatus,
    setAdded,
    setDecisions,
    clear,
  };
}

const ANY_FILTER = "";

const filterSelectClassName =
  "filter-field mt-2 h-10 w-full rounded-button border border-input bg-card px-3 py-2 text-[14px] text-foreground transition-colors hover:border-foreground/40 focus:border-ring focus:outline-none focus:ring-1 focus:ring-ring";

/** Labelled status, added-date and decision selects, with an action that clears them all. */
export function ContractFilterControls({
  filters,
  onStatusChange,
  onAddedChange,
  onDecisionsChange,
  onClear,
}: {
  filters: ContractListFilters;
  onStatusChange: (status: ContractStatusFilter | null) => void;
  onAddedChange: (added: ContractAddedFilter | null) => void;
  onDecisionsChange: (decisions: ContractDecisionFilter | null) => void;
  onClear: () => void;
}) {
  const statusId = useId();
  const addedId = useId();
  const decisionsId = useId();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const count = Object.values(filters).filter(Boolean).length;

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="absolute -top-1 right-0 gap-1.5 px-2 text-primary-text sm:hidden"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded(!expanded)}
      >
        <SlidersHorizontal /> Filters{count ? ` (${count})` : ""}
      </Button>
      <div
        id={panelId}
        className={cn(
          "flex min-w-0 flex-[1_1_37.5rem] flex-wrap items-end gap-3",
          !expanded && "max-sm:hidden",
        )}
      >
        <div className="min-w-0 flex-[1_1_11.5rem]">
          <Label htmlFor={statusId}>Status</Label>
          <select
            id={statusId}
            className={cn(filterSelectClassName, filters.status && "border-foreground/50 bg-secondary font-medium")}
            value={filters.status ?? ANY_FILTER}
            onChange={(event) => {
              const value = event.target.value;
              onStatusChange(isContractStatusFilter(value) ? value : null);
            }}
          >
            <option value={ANY_FILTER}>Any status</option>
            {Object.entries(CONTRACT_STATUS_FILTERS).map(([value, { label }]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="min-w-0 flex-[1_1_11rem]">
          <Label htmlFor={addedId}>Added</Label>
          <select
            id={addedId}
            className={cn(filterSelectClassName, filters.added && "border-foreground/50 bg-secondary font-medium")}
            value={filters.added ?? ANY_FILTER}
            onChange={(event) => {
              const value = event.target.value;
              onAddedChange(isContractAddedFilter(value) ? value : null);
            }}
          >
            <option value={ANY_FILTER}>Any time</option>
            {Object.entries(CONTRACT_ADDED_FILTERS).map(([value, { label }]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="relative min-w-0 flex-[1.2_1_13rem]">
          <Label htmlFor={decisionsId}>Decisions</Label>
          <select
            id={decisionsId}
            className={cn(filterSelectClassName, filters.decisions && "border-foreground/50 bg-secondary font-medium")}
            value={filters.decisions ?? ANY_FILTER}
            onChange={(event) => {
              const value = event.target.value;
              onDecisionsChange(isContractDecisionFilter(value) ? value : null);
            }}
          >
            <option value={ANY_FILTER}>Any decisions</option>
            {Object.entries(CONTRACT_DECISION_FILTERS).map(
              ([value, { label }]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ),
            )}
          </select>
          {count > 0 && (
            <Button
              type="button"
              variant="ghost"
              className="absolute -top-0.5 right-0 h-7 gap-1 px-1.5 text-xs text-primary-text"
              onClick={onClear}
            >
              <X /> Clear filters
            </Button>
          )}
        </div>
      </div>
    </>
  );
}

type SearchResultsProps = {
  search: string;
  enabled: boolean;
  onClear: () => void;
  renderLoadError: (retry: () => void) => ReactNode;
};

/** What a list was narrowed by, e.g. `“lease” and the filters: analyzed`. */
function describeMatch(search: string, filterLabel: string): ReactNode {
  if (!filterLabel) return <>&ldquo;{search}&rdquo;</>;
  if (!search) return <>the filters: {filterLabel}</>;
  return (
    <>
      &ldquo;{search}&rdquo; and the filters: {filterLabel}
    </>
  );
}

/** Search results across every page of one workspace list, with their own empty and error states. */
export function WorkspaceSearchResults<T>({
  listKey,
  path,
  noun,
  emptyHint,
  search,
  enabled,
  onClear,
  renderItems,
  renderLoadError,
  compact = false,
  filters,
  filterLabel = "",
}: SearchResultsProps & {
  /** The list's query-key prefix, so invalidating the list refreshes its searches too. */
  listKey: string;
  path: string;
  noun: { one: string; many: string };
  emptyHint: ReactNode;
  renderItems: (items: T[]) => ReactNode;
  /** Sidebar-sized states: one line each instead of a page section. */
  compact?: boolean;
  /** Query parameters that narrow the list besides the search. */
  filters?: WorkspaceListFilters;
  /** The active filters in words; empty when none is set. */
  filterLabel?: string;
}) {
  const list = useWorkspaceList<T>(listKey, path, enabled, search, filters);
  const items = list.data ?? [];
  const total = list.total ?? items.length;
  const match = describeMatch(search, filterLabel);
  const clearLabel = !filterLabel
    ? "Clear search"
    : search
      ? "Clear search and filters"
      : "Clear filters";

  if (list.isLoadingError) return renderLoadError(() => void list.refetch());

  if (compact) {
    if (list.isLoading) {
      return (
        <p role="status" className="px-3 py-1.5 text-xs text-muted-foreground">
          Searching {noun.many}…
        </p>
      );
    }

    if (items.length === 0) {
      return (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">
          <p role="status" className="break-words">
            No {noun.many} match {match}
          </p>
          <p className="mt-1">{emptyHint}</p>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="mt-1 h-auto p-0 text-xs"
            onClick={onClear}
          >
            {clearLabel}
          </Button>
        </div>
      );
    }

    return (
      <>
        <p
          role="status"
          className="break-words px-3 py-1 text-[10px] text-muted-foreground"
        >
          {total === 1
            ? `1 ${noun.one} matches`
            : `${total} ${noun.many} match`}{" "}
          {match}
        </p>
        {renderItems(items)}
        {list.hasNextPage ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        ) : null}
      </>
    );
  }

  if (list.isLoading) {
    return (
      <div className="workspace-grid">
        {[1, 2, 3].map((item) => (
          <Skeleton key={item} className="h-44 w-full" />
        ))}
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="flex min-h-[400px] max-w-xl flex-col items-start justify-center">
        <p className="app-eyebrow flex items-center gap-2">
          <Search className="h-4 w-4" />
          No results
        </p>
        <h3 className="mt-4 break-words text-heading-xs md:text-subheading">
          No {noun.many} match {match}
        </h3>
        <p className="app-lede mt-4 max-w-md">{emptyHint}</p>
        <Button
          type="button"
          variant="outline"
          className="mt-8"
          onClick={onClear}
        >
          {clearLabel}
        </Button>
      </div>
    );
  }

  return (
    <>
      <p role="status" className="mb-6 text-sm text-muted-foreground">
        {total === 1 ? `1 ${noun.one} matches` : `${total} ${noun.many} match`}{" "}
        {match}
      </p>
      {renderItems(items)}
      {list.hasNextPage ? (
        <Button
          variant="ghost"
          size="sm"
          className="mt-6"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </>
  );
}

/** An excerpt with every match of the search in it highlighted. */
function HighlightedExcerpt({
  snippet,
  search,
  className,
  as: Element = "p",
}: {
  snippet: string;
  search: string;
  className?: string;
  /** `span` (shown as a block) where a paragraph is not allowed, e.g. inside a button. */
  as?: "p" | "span";
}) {
  return (
    <Element
      className={cn(
        "mt-1 break-words leading-relaxed",
        Element === "span" && "block",
        className,
      )}
    >
      {splitExcerptMatches(snippet, search).map((part, index) =>
        part.match ? (
          <mark
            key={index}
            className="rounded-sm bg-highlight/20 px-0.5 text-foreground"
          >
            {part.text}
          </mark>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </Element>
  );
}

/**
 * An excerpt of the contract text a search matched, with the search highlighted, under a label
 * saying where it matched. Title matches show none.
 */
export function ContractTextMatch({
  snippet,
  search,
}: {
  snippet: string;
  search: string;
}) {
  return (
    <div className="mb-3 text-xs">
      <p className="text-muted-foreground">Matched in contract text</p>
      <HighlightedExcerpt
        snippet={snippet}
        search={search}
        className="text-subtle-foreground"
      />
    </div>
  );
}

const NOTES_FIELD_LABELS: Record<ContractNotesSearchField, string> = {
  acceptance_reasons: CONTRACT_NOTE_FIELD_LABELS.acceptanceReasons,
  open_questions: CONTRACT_NOTE_FIELD_LABELS.openQuestions,
};

/** Where in the owner's own words a search matched, e.g. "Matched in your decision · Still open". */
export function ownWordsMatchLabel(
  match: Extract<ContractSearchMatch, { in: "decision" | "notes" }>,
): string {
  return match.in === "decision"
    ? `Matched in your decision · ${CLARIFY_DECISION_STATE_LABELS[match.state]}`
    : `Matched in your notes · ${NOTES_FIELD_LABELS[match.field]}`;
}

/**
 * An excerpt of the owner's own words a search matched (a decision's reason or item, or a note),
 * with the search highlighted. It is set apart like the notes card, under a label saying whose
 * words they are, so it is never mistaken for the contract's text.
 */
export function ContractOwnWordsMatch({
  match,
  search,
}: {
  match: Extract<ContractSearchMatch, { in: "decision" | "notes" }>;
  search: string;
}) {
  return (
    <div className="mb-3 rounded-card border bg-secondary/40 px-3 py-2 text-xs">
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <NotebookPen className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {ownWordsMatchLabel(match)}
      </p>
      <HighlightedExcerpt
        snippet={match.snippet}
        search={search}
        className="text-foreground"
      />
    </div>
  );
}

/** Where in the latest analysis a search matched, e.g. "Matched in the analysis · Finding". */
export function analysisMatchLabel(
  match: Extract<ContractSearchMatch, { in: "finding" | "question" }>,
): string {
  return match.in === "finding"
    ? "Matched in the analysis · Finding"
    : "Matched in the analysis · Question to ask";
}

/**
 * An excerpt of what the contract's latest analysis said (a finding or a question it said to ask),
 * with the search highlighted. Its unfilled hairline panel sets it apart from both the owner's own
 * words (the notes card's filled panel) and the contract's text (no panel), and its label says it
 * is the analysis's wording, not the contract's or the owner's. No dashed outline: DESIGN.md keeps
 * those for file drop zones.
 */
export function ContractAnalysisMatch({
  match,
  search,
}: {
  match: Extract<ContractSearchMatch, { in: "finding" | "question" }>;
  search: string;
}) {
  return (
    <div className="mb-3 rounded-card border px-3 py-2 text-xs">
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <ClipboardCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {analysisMatchLabel(match)}
      </p>
      <HighlightedExcerpt
        snippet={match.snippet}
        search={search}
        className="text-foreground"
      />
    </div>
  );
}

/** What a searched contract card shows about where it matched; nothing for a title or no search. */
export function ContractMatchExcerpt({
  match,
  search,
}: {
  match: ContractSearchMatch | undefined;
  search: string;
}) {
  switch (match?.in) {
    case "text":
      return <ContractTextMatch snippet={match.snippet} search={search} />;
    case "decision":
    case "notes":
      return <ContractOwnWordsMatch match={match} search={search} />;
    case "finding":
    case "question":
      return <ContractAnalysisMatch match={match} search={search} />;
    default:
      return null;
  }
}

/**
 * Search and filter results across every contract the owner has, standalone or in a project.
 * Either a search or a filter (or both) is set.
 */
export function ContractSearchResults<T extends SearchableContract>({
  renderContracts,
  filters = {},
  ...props
}: SearchResultsProps & {
  renderContracts: (contracts: T[]) => ReactNode;
  filters?: ContractListFilters;
}) {
  const filterLabel = describeContractListFilters(filters);
  const filterParams = useMemo<WorkspaceListFilters>(
    () => ({
      status: filters.status,
      added: filters.added,
      decisions: filters.decisions,
    }),
    [filters.status, filters.added, filters.decisions],
  );
  return (
    <WorkspaceSearchResults<T>
      {...props}
      listKey="contracts"
      path="/contracts?standalone=true"
      noun={{ one: "contract", many: "contracts" }}
      filters={filterParams}
      filterLabel={filterLabel}
      emptyHint={
        filterLabel ? (
          <>
            Filters look at every contract, including contracts inside
            projects.{" "}
            {filters.decisions
              ? "Still-open decisions count only on a contract's latest analysis. "
              : ""}
            Try another filter or a longer period
            {props.search ? ", or a different word" : ""}.
          </>
        ) : (
          <>
            Search looks at contract titles and, for 3 or more characters,
            contract text, the findings and questions of each contract&apos;s
            latest analysis, and your own notes and decisions, including
            contracts inside projects. Try a different word or phrase.
          </>
        )
      }
      renderItems={renderContracts}
    />
  );
}

/** Name-search results across every page of the owner's projects. */
export function ProjectSearchResults<T extends SearchableProject>({
  renderProjects,
  ...props
}: SearchResultsProps & { renderProjects: (projects: T[]) => ReactNode }) {
  return (
    <WorkspaceSearchResults<T>
      {...props}
      listKey="projects"
      path="/projects"
      noun={{ one: "project", many: "projects" }}
      emptyHint="Search looks at project names. Try a shorter or different word."
      renderItems={renderProjects}
    />
  );
}

/** Whose message a chat search matched: the owner's question or the assistant's answer. */
export function chatMessageMatchLabel(
  match: Extract<ChatSearchMatch, { in: "message" }>,
): string {
  return match.role === "user"
    ? "Matched in your message"
    : "Matched in the answer";
}

/**
 * What a searched sidebar chat shows about where it matched: for a message match, a label saying
 * whose words they are and a compact excerpt with the search highlighted; nothing for a title or
 * no search. The excerpt is plain text, never rendered as Markdown, so a cut-off Markdown token in
 * an answer cannot break the layout or add markup. The owner's words sit in a filled panel, as
 * their notes do on the dashboard, and the assistant's in an unfilled hairline panel, as the
 * analysis's do.
 */
export function ChatMatchExcerpt({
  match,
  search,
}: {
  match: ChatSearchMatch | undefined;
  search: string;
}) {
  if (match?.in !== "message") return null;
  const Icon = match.role === "user" ? MessageSquare : Bot;
  return (
    <span
      className={cn(
        "mt-1.5 block rounded-md border px-2 py-1 text-[11px]",
        match.role === "user" && "bg-secondary/40",
      )}
    >
      <span className="flex items-center gap-1 text-muted-foreground">
        <Icon className="h-3 w-3 shrink-0" aria-hidden />
        {chatMessageMatchLabel(match)}
      </span>
      <HighlightedExcerpt
        snippet={match.snippet}
        search={search}
        className="mt-0.5 font-normal text-foreground"
        as="span"
      />
    </span>
  );
}

/** Search results across every page of the owner's saved chats, sized for the sidebar. */
export function ChatSearchResults<T extends SearchableChatThread>({
  renderThreads,
  ...props
}: SearchResultsProps & { renderThreads: (threads: T[]) => ReactNode }) {
  return (
    <WorkspaceSearchResults<T>
      {...props}
      listKey="chat-threads"
      path="/chat/threads"
      noun={{ one: "chat", many: "chats" }}
      emptyHint="Search looks at chat titles and, for 3 or more characters, your messages and the answers in each chat. Try a different word or phrase."
      renderItems={renderThreads}
      compact
    />
  );
}
