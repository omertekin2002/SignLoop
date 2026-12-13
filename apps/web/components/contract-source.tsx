"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from "react";
import { BookOpenText } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { apiClient, getApiErrorMessage, type ApiError } from "@/lib/api-client";
import {
  citationForReport,
  JURISDICTION_CITATION,
  NOTICE_CITATION,
  parseSourceIdentity,
  parseSourcePage,
  PAYMENT_CITATION,
  RENEWAL_CITATION,
  TERM_CITATION,
  type CitationRef,
  type SourceCitation,
} from "@/lib/source-citation-types";
import { localSourcePage, sourceTextRevision } from "@/lib/local-source-page";
import { formatNoticePeriod, isNoticePeriodStated } from "@/lib/notice-period";
import { formatAutoRenew, isRenewalStated } from "@/lib/renewal";
import { isPaymentStated } from "@/lib/payment";
import { isTermStated } from "@/lib/term";
import { isSubstantiveText } from "@/lib/substantive-text";
import {
  LISTED_EXIT_RIGHTS,
  LISTED_FEES,
  LISTED_OBLIGATIONS,
  LISTED_PENALTIES,
  listedCitationRef,
  type KnownListedFact,
} from "@/lib/listed-citations";
import { keyDateCitationRef } from "@/lib/key-date-citations";
import { projectDifferenceCitationRef } from "@/lib/project-difference-citations";
import {
  groupObligationsByParty,
  obligationOwnerLabel,
  recordsObligationOwners,
  storedObligationOwner,
  type ListedObligation,
} from "@/lib/obligation-attribution";
import {
  anyListedPartiesLine,
  listedPartiesLine,
  type PaidListedFact,
  PAYMENT_PARTIES_NOTE,
  paymentPartiesLine,
} from "@/lib/payment-parties";
import {
  EXIT_RIGHTS_NOTE,
  exitRightHolderLine,
  listedExitRights,
} from "@/lib/exit-rights";
import { cn, isRecord } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type SourceContextValue = {
  open: (ref?: CitationRef) => void;
  citation: (ref: CitationRef) => SourceCitation | null;
};

const SourceContext = createContext<SourceContextValue | null>(null);

type SourceRequest = { offset: number; revision?: string; flag?: CitationRef };

/**
 * The caller keys this workspace by contract/report/revision, retiring old requests on a switch.
 * With `localText`, the contract's whole text is already in the browser (the public `/sample`
 * page): each page of it is built here in the source route's shape, with the route's checks
 * (`localSourcePage`), and no request is made.
 */
export function ContractSourceProvider({
  contractId,
  analysisId,
  result,
  localText,
  children,
}: {
  contractId: string;
  analysisId?: string;
  result: unknown;
  /** The contract's text, served from memory instead of `GET /contracts/<id>/source`. */
  localText?: string;
  children: ReactNode;
}) {
  const [request, setRequestState] = useState<SourceRequest | null>(null);
  // Read by `open` without making it depend on `request`, so opening or closing a quotation never
  // changes the context value and re-renders every section that shows one.
  const requestRef = useRef<SourceRequest | null>(null);
  const setRequest = useCallback((next: SourceRequest | null) => {
    requestRef.current = next;
    setRequestState(next);
  }, []);
  const opener = useRef<HTMLElement | null>(null);
  const citation = useCallback(
    (ref: CitationRef) => citationForReport(result, contractId, ref),
    [result, contractId],
  );
  const open = useCallback(
    (ref?: CitationRef) => {
      const match = ref === undefined ? null : citation(ref);
      if (ref !== undefined && !match) return;
      if (requestRef.current === null)
        opener.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      setRequest(
        match
          ? {
              offset: Math.max(0, match.start - 250),
              revision: match.revision,
              flag: ref,
            }
          : { offset: 0 },
      );
    },
    [citation, setRequest],
  );
  const context = useMemo<SourceContextValue>(() => ({ open, citation }), [open, citation]);
  const local = localText !== undefined;
  const sourceQuery = useQuery({
    queryKey: ["contract-source", contractId, analysisId, request, ...(local ? ["local"] : [])],
    enabled: request !== null,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    // A tab switch while reading a quotation must not blank the passage to fetch it again.
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (localText !== undefined) {
        const flagged = request!.flag !== undefined ? citation(request!.flag) : null;
        if (request!.flag !== undefined && !flagged)
          throw new Error("Verified source quotation unavailable for this finding");
        // The text's own revision, so a report about other text fails the citation check. Where
        // the page has no Web Crypto (a non-secure origin), the report's: the check still compares
        // each quotation with the text between its offsets.
        const revision =
          typeof crypto !== "undefined" && crypto.subtle
            ? await sourceTextRevision(localText)
            : parseSourceIdentity(isRecord(result) ? result.source : null)?.revision;
        if (!revision) throw new Error("Could not load source text. Please try again.");
        return localSourcePage({
          contractId,
          text: localText,
          revision,
          offset: request!.offset,
          requestedRevision: request!.revision,
          citation: flagged,
        });
      }
      const response = await apiClient.get(`/contracts/${contractId}/source`, {
        signal,
        params: {
          offset: request!.offset,
          revision: request!.revision,
          ...(request!.flag !== undefined
            ? { analysisId, flag: request!.flag }
            : {}),
        },
      });
      const page = parseSourcePage(response.data);
      if (!page) throw new Error("Source response is not a source page");
      if (
        page.contractId.toLowerCase() !== contractId.toLowerCase() ||
        (request?.revision && request.revision !== page.revision)
      )
        throw new Error(
          "Source response does not match the requested revision",
        );
      return page;
    },
  });
  // Never keep a previous page visible while a revision/deletion recheck is running or fails.
  const page =
    !sourceQuery.isFetching && !sourceQuery.isError
      ? sourceQuery.data
      : undefined;
  const chars = Array.from(page?.text ?? "");
  const match = page?.highlight;
  const canHighlight =
    page &&
    match &&
    request?.flag !== undefined &&
    match.contract_id.toLowerCase() === contractId.toLowerCase() &&
    match.revision === page.revision &&
    match.start >= page.offset &&
    match.end <= page.offset + chars.length &&
    chars.slice(match.start - page.offset, match.end - page.offset).join("") ===
      match.quote;
  const move = (offset: number) => {
    if (page) setRequest({ ...request, offset, revision: page.revision });
  };

  return (
    <SourceContext.Provider value={context}>
      {children}
      <Dialog
        open={request !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setRequest(null);
        }}
      >
        <DialogContent
          className="flex max-w-3xl flex-col gap-4"
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault();
              opener.current.focus();
            }
          }}
        >
          <DialogHeader className="pr-6">
            <DialogTitle>Extracted contract text</DialogTitle>
            <DialogDescription>
              {local
                ? "The text of the fictional sample agreement. Nothing was uploaded."
                : "Text extracted from your upload. Formatting, tables, or scanned content may be missing."}
              {request?.flag !== undefined &&
                " A matched quotation confirms text provenance, not the analysis’s interpretation."}
            </DialogDescription>
          </DialogHeader>
          {sourceQuery.isFetching && (
            <p role="status" className="py-6 text-sm text-muted-foreground">
              Loading source text…
            </p>
          )}
          {sourceQuery.isError && (
            <div role="alert" className="space-y-3 py-4 text-sm">
              <p>
                {getApiErrorMessage(
                  sourceQuery.error,
                  "Could not load source text. Please try again.",
                )}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    void sourceQuery.refetch();
                  }}
                >
                  Retry
                </Button>
                {(sourceQuery.error as ApiError).response?.status === 409 && (
                  <Button variant="ghost" onClick={() => open()}>
                    Open current source
                  </Button>
                )}
              </div>
            </div>
          )}
          {page && (
            <>
              {page.extractionWarning && (
                <p role="status" className="text-sm text-highlight">
                  {page.extractionWarning}
                </p>
              )}
              {request?.flag !== undefined && (
                <p role="status" className="text-sm text-muted-foreground">
                  {canHighlight
                    ? "Quotation matched in the analyzed text. Highlighted below."
                    : "Showing another passage of the same source. The matched quotation is outside this page."}
                </p>
              )}
              {page.totalCharacters === 0 ? (
                <p role="status" className="py-6 text-sm text-muted-foreground">
                  No extracted text yet. Upload a contract file to read its
                  source.
                </p>
              ) : (
                <>
                  <nav
                    aria-label="Source text pages"
                    className="flex flex-wrap items-center justify-between gap-2 text-xs max-sm:[&>button]:flex-1 max-sm:[&>button]:px-1"
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={page.previousOffset === null}
                      onClick={() => move(page.previousOffset!)}
                    >
                      Previous passage
                    </Button>
                    <p className="text-muted-foreground max-sm:order-first max-sm:basis-full">
                      Characters {page.offset + 1}–{page.offset + chars.length}{" "}
                      of {page.totalCharacters}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={page.nextOffset === null}
                      onClick={() => move(page.nextOffset!)}
                    >
                      Next passage
                    </Button>
                  </nav>
                  <div
                    // The passage scrolls, so keyboard users must be able to focus it to scroll it
                    // (axe's scrollable-region-focusable); a labelled region is not a widget.
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                    tabIndex={0}
                    role="region"
                    aria-label="Source passage"
                    className="max-h-[50dvh] overflow-y-auto whitespace-pre-wrap break-words rounded-lg border bg-background p-4 text-sm leading-7 sm:p-6 [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {canHighlight ? (
                      <>
                        {chars.slice(0, match.start - page.offset).join("")}
                        <mark className="rounded bg-highlight/20 text-foreground underline decoration-highlight decoration-2 underline-offset-4">
                          {match.quote}
                        </mark>
                        {chars.slice(match.end - page.offset).join("")}
                      </>
                    ) : (
                      page.text
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </SourceContext.Provider>
  );
}

export function OpenContractSource() {
  const source = useContext(SourceContext);
  return (
    <Button variant="outline" onClick={() => source?.open()}>
      <BookOpenText aria-hidden /> View source text
    </Button>
  );
}

function QuotedSource({
  citationRef,
  label,
}: {
  citationRef: CitationRef;
  label: string;
}) {
  const source = useContext(SourceContext);
  const citation = source?.citation(citationRef);
  return citation ? (
    <div className="mt-3 space-y-2">
      <blockquote className="whitespace-pre-wrap break-words border-l-2 border-input pl-3 text-sm leading-relaxed text-subtle-foreground">
        “{citation.quote}”
      </blockquote>
      <Button
        variant="outline"
        size="sm"
        onClick={() => source?.open(citationRef)}
        aria-label={label}
      >
        View matched quotation
      </Button>
    </div>
  ) : null;
}

/**
 * A link to a quotation another section already shows, for a summary that repeats a cited item
 * ("Your side"): a "View quotation" button that opens the source text at that quotation, named by
 * `noun` and `context` so it is told apart from the item's own button, or the "No verified
 * quotation" marker when the item has none.
 */
export function SourceQuotationLink({
  citationRef,
  noun,
  context,
}: {
  citationRef: CitationRef;
  /** What the item is, e.g. "fee 1" or "the payment". */
  noun: string;
  context: string;
}) {
  const source = useContext(SourceContext);
  return source?.citation(citationRef) ? (
    <Button
      variant="outline"
      size="sm"
      className="mt-2"
      onClick={() => source.open(citationRef)}
      aria-label={`View quotation of ${noun} (${context})`}
    >
      View quotation
    </Button>
  ) : (
    <p className="mt-2 inline-block rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
      No verified quotation
    </p>
  );
}

/** The verified governing-law quotation behind a report's jurisdiction proposal, if it has one. */
export function JurisdictionSource() {
  return (
    <QuotedSource
      citationRef={JURISDICTION_CITATION}
      label="View matched quotation of the governing-law clause"
    />
  );
}

export function FindingSource({ index }: { index: number }) {
  const source = useContext(SourceContext);
  return source?.citation(index) ? (
    <QuotedSource
      citationRef={index}
      label={`View matched quotation for finding ${index + 1}`}
    />
  ) : (
    <p className="mt-2 text-xs text-muted-foreground">
      Verified source quotation unavailable.
    </p>
  );
}

/**
 * A stated summary fact's evidence: the verified quotation of the clause stating it, or a visible
 * "No verified quotation" marker (as in reports analysed before quotations existed). Unknown facts
 * get neither and keep their unchanged "Not specified" text.
 */
function StatedFactSource({
  stated,
  citationRef,
  label,
  caveat = "The quotation shows where this value comes from, not that this reading of it is correct.",
}: {
  stated: boolean;
  citationRef: CitationRef;
  label: string;
  caveat?: string;
}) {
  const source = useContext(SourceContext);
  if (!stated) return null;
  return source?.citation(citationRef) ? (
    <>
      <QuotedSource citationRef={citationRef} label={label} />
      <p className="mt-2 text-xs text-muted-foreground">{caveat}</p>
    </>
  ) : (
    <p className="mt-2 inline-block rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
      No verified quotation
    </p>
  );
}

/**
 * A report's notice period in one of three states: with the verified quotation of the clause that
 * states it, stated with a visible "No verified quotation" marker, or the unchanged "Not specified"
 * when no period is stated.
 */
export function NoticePeriodSource({
  cancellation,
}: {
  cancellation: {
    notice_period_days?: number | null;
    notice_period_text?: string | null;
  };
}) {
  return (
    <>
      <p className="text-sm">{formatNoticePeriod(cancellation)}</p>
      <StatedFactSource
        stated={isNoticePeriodStated(cancellation)}
        citationRef={NOTICE_CITATION}
        label="View matched quotation of the notice-period clause"
      />
    </>
  );
}

/**
 * A report's renewal in one of three states: whether it auto-renews and its period with the
 * verified quotation of the clause stating them, stated with a visible "No verified quotation"
 * marker, or the unchanged "Not specified" when renewal is not stated.
 */
export function RenewalSource({
  renewal,
}: {
  renewal: { auto_renew?: boolean | null; renewal_period?: string | null };
}) {
  return (
    <>
      <p className="text-sm">
        {formatAutoRenew(renewal.auto_renew, "Not specified")}
      </p>
      {renewal.renewal_period && (
        <p className="text-xs text-muted-foreground">
          Period: {renewal.renewal_period}
        </p>
      )}
      <StatedFactSource
        stated={isRenewalStated(renewal)}
        citationRef={RENEWAL_CITATION}
        label="View matched quotation of the renewal clause"
      />
    </>
  );
}

/**
 * A report's payment amount and frequency in one of three states: with the verified quotation of
 * the clause stating them, stated with a visible "No verified quotation" marker, or the unchanged
 * "Not specified" when neither is stated. When `report` records who pays whom
 * (`paymentPartiesLine`) and the payment is stated, one line under them says so ("Paid by ‹payer›
 * to ‹payee›", or "You pay ‹payee›" with the confirmed `party`), with its reading note.
 */
export function PaymentSource({
  payments,
  report,
  party = null,
}: {
  payments: { amount?: string | null; frequency?: string | null };
  /** The stored report, whose `payment_parties` says who pays whom. */
  report?: unknown;
  /** The party the person confirmed, when the latest analysis still lists it. */
  party?: string | null;
}) {
  const whoPays = report === undefined ? null : paymentPartiesLine(report, party);
  return (
    <>
      <p className="text-sm font-medium">
        {payments.amount || "Not specified"}
      </p>
      {payments.frequency && (
        <p className="text-xs text-muted-foreground">{payments.frequency}</p>
      )}
      {whoPays && (
        <>
          <p className="mt-1 text-xs font-medium text-foreground">{whoPays}</p>
          <p className="text-xs text-muted-foreground">{PAYMENT_PARTIES_NOTE}</p>
        </>
      )}
      <StatedFactSource
        stated={isPaymentStated(payments)}
        citationRef={PAYMENT_CITATION}
        label="View matched quotation of the payment clause"
      />
    </>
  );
}

/**
 * A report's term in one of three states: its minimum term, then its start and end when stated,
 * with the verified quotation of the clause stating them; stated with a visible "No verified
 * quotation" marker; or the unchanged "Not specified" when none is stated. The start and end are
 * listed whenever stated, so the quotation never backs a value the card hides.
 */
export function TermSource({
  term,
}: {
  term: {
    start?: string | null;
    end?: string | null;
    minimum_term?: string | null;
  };
}) {
  return (
    <>
      <p className="text-sm">{term.minimum_term || "Not specified"}</p>
      {isSubstantiveText(term.start) && (
        <p className="text-xs text-muted-foreground">Starts: {term.start}</p>
      )}
      {isSubstantiveText(term.end) && (
        <p className="text-xs text-muted-foreground">Ends: {term.end}</p>
      )}
      <StatedFactSource
        stated={isTermStated(term)}
        citationRef={TERM_CITATION}
        label="View matched quotation of the term clause"
      />
    </>
  );
}

/**
 * A cited list's items in one of three states: each item with the verified quotation of the clause
 * stating it, a listed item with a visible "No verified quotation" marker, or the list's unchanged
 * empty text when there are none. Each quotation is looked up by its own item's position in the
 * stored list, which `listedCitation` matches on the exact text.
 */
function ListedSources({
  fact,
  items,
  noun,
  empty,
  className,
  detail,
}: {
  fact: KnownListedFact;
  items: unknown;
  noun: string;
  empty: ReactNode;
  className: string;
  /** A line under an item's text, beside its quotation, such as who owes an obligation. */
  detail?: (item: string) => ReactNode;
}) {
  const listed = Array.isArray(items)
    ? items.flatMap((item, index) =>
        typeof item === "string" && item.trim() ? [{ item, index }] : [],
      )
    : [];
  if (!listed.length) return <>{empty}</>;
  return (
    <ListedItems
      fact={fact}
      listed={listed}
      noun={noun}
      className={className}
      detail={detail}
    />
  );
}

/**
 * Listed items, each with the quotation its position in the stored list names. Shared by the flat
 * lists and the obligation groups, so an item keeps its quotation and label in either.
 */
function ListedItems({
  fact,
  listed,
  noun,
  className,
  detail,
}: {
  fact: KnownListedFact;
  listed: readonly ListedObligation[];
  noun: string;
  className: string;
  detail?: (item: string) => ReactNode;
}) {
  return (
    <ul className={className}>
      {listed.map(({ item, index }) => (
        <li key={index}>
          <p>{item}</p>
          {detail?.(item)}
          <StatedFactSource
            stated
            citationRef={listedCitationRef(fact, index)}
            label={`View matched quotation of ${noun} ${index + 1}`}
          />
        </li>
      ))}
    </ul>
  );
}

/**
 * The "who pays" line under one item of a cited list (`listedPartiesLine`), or null when it shows
 * none.
 */
function whoPaysLine(
  fact: PaidListedFact,
  report: unknown,
  item: string,
  party: string | null,
): ReactNode {
  const whoPays = listedPartiesLine(fact, report, item, party);
  return whoPays ? (
    <p className="mt-1 text-xs font-medium text-foreground">{whoPays}</p>
  ) : null;
}

/**
 * A report's cancellation penalties, each with its own quotation (`ListedSources`). When `report`
 * records who pays a penalty (`listedPartiesLine`), one line under it says so ("Paid by ‹payer› to
 * ‹payee›", or "You pay this" with the confirmed `party`), before its quotation, and the reading
 * note shows once above the list. A penalty without a verified quotation, or a report stored before
 * penalty parties, shows no such line.
 */
export function PenaltiesSource({
  penalties,
  report,
  party = null,
}: {
  penalties: unknown;
  /** The stored report, whose `summary.cancellation.penalty_parties` says who pays each penalty. */
  report?: unknown;
  /** The party the person confirmed, when the latest analysis still lists it. */
  party?: string | null;
}) {
  return (
    <>
      {report !== undefined && anyListedPartiesLine(LISTED_PENALTIES, report) && (
        <p className="mb-2 text-xs text-muted-foreground">{PAYMENT_PARTIES_NOTE}</p>
      )}
      <ListedSources
        fact={LISTED_PENALTIES}
        items={penalties}
        noun="penalty"
        empty={<p className="text-sm">None listed</p>}
        className="list-disc space-y-3 pl-5 text-sm"
        detail={
          report === undefined
            ? undefined
            : (item) => whoPaysLine(LISTED_PENALTIES, report, item, party)
        }
      />
    </>
  );
}

/**
 * A report's ways to end the agreement (`summary.cancellation.exit_rights`), each with its holder
 * line ("Held by ‹party›", "Either party", "Unclear who holds this right", or "You hold this right"
 * with the confirmed `party`) and then its own quotation, with the reading note once above the list.
 * A right without a verified quotation shows "No verified quotation" and no holder line. Renders
 * nothing for a report that lists none, as reports stored before exit rights do.
 */
export function ExitRightsSource({
  report,
  party = null,
}: {
  /** The stored report, whose `summary.cancellation.exit_right_holders` says who holds each right. */
  report: unknown;
  /** The party the person confirmed, when the latest analysis still lists it. */
  party?: string | null;
}) {
  const listed = listedExitRights(report);
  if (!listed.length) return null;
  return (
    <>
      <p className="mb-2 text-xs text-muted-foreground">{EXIT_RIGHTS_NOTE}</p>
      <ListedItems
        fact={LISTED_EXIT_RIGHTS}
        listed={listed}
        noun="exit right"
        className="list-disc space-y-3 pl-5 text-sm"
        detail={(item) => {
          const holder = exitRightHolderLine(report, item, party);
          return holder ? (
            <p className="mt-1 text-xs font-medium text-foreground">{holder}</p>
          ) : null;
        }}
      />
    </>
  );
}

/**
 * A report's extra fees, each with its own quotation (`ListedSources`). When `report` records who
 * pays a fee (`listedPartiesLine`), one line under it says so ("Paid by ‹payer› to ‹payee›", or "You
 * pay ‹payee›" with the confirmed `party`), before its quotation. A fee without a verified
 * quotation, or a report stored before fee parties, shows no such line. `note` shows the reading
 * note above the list, for when the payment does not already show it.
 */
export function FeesSource({
  fees,
  report,
  party = null,
  note = false,
}: {
  fees: unknown;
  /** The stored report, whose `summary.payments.fee_parties` says who pays each fee. */
  report?: unknown;
  /** The party the person confirmed, when the latest analysis still lists it. */
  party?: string | null;
  /** Whether to show `PAYMENT_PARTIES_NOTE` here (`paymentPartiesNotePlacement`). */
  note?: boolean;
}) {
  return (
    <>
      {note && <p className="mb-2 text-xs text-muted-foreground">{PAYMENT_PARTIES_NOTE}</p>}
      <ListedSources
        fact={LISTED_FEES}
        items={fees}
        noun="fee"
        empty={
          <p className="text-muted-foreground">
            None identified in this analysis.
          </p>
        }
        className="list-disc space-y-3 pl-5"
        detail={
          report === undefined
            ? undefined
            : (item) => whoPaysLine(LISTED_FEES, report, item, party)
        }
      />
    </>
  );
}

const OBLIGATION_LIST = "list-disc space-y-3 pl-5";

type ObligationGroups = ReturnType<typeof groupObligationsByParty>;
const obligationGroupsCache = new WeakMap<object, Map<string | null, ObligationGroups>>();

/**
 * `groupObligationsByParty`, worked out once per stored report and party: the Obligations section
 * asks for it twice per render (its note and its list), and a report on screen never changes.
 */
export function obligationGroupsFor(
  report: unknown,
  party: string | null | undefined,
): ObligationGroups {
  if (!report || typeof report !== "object") return groupObligationsByParty(report, party ?? null);
  const key = party ?? null;
  let byParty = obligationGroupsCache.get(report);
  if (byParty?.has(key)) return byParty.get(key)!;
  const groups = groupObligationsByParty(report, key);
  if (!byParty) {
    byParty = new Map();
    obligationGroupsCache.set(report, byParty);
  }
  byParty.set(key, groups);
  return groups;
}

/**
 * A report's obligations, each with its own quotation (`ListedSources`) and, when the report records
 * who owes its obligations, "Owed by ‹party›" or "Unclear who owes this" beside it. A report stored
 * before attributions shows no label. With `party`, the confirmed party the latest analysis still
 * lists, an attributed report's obligations are grouped instead (`groupObligationsByParty`): what
 * that party delivers, what it receives, and what is unclear, each obligation once with the same
 * quotation or marker.
 */
export function ObligationsSource({
  report,
  party = null,
}: {
  report: unknown;
  party?: string | null;
}) {
  const obligations = isRecord(report) ? report.obligations : undefined;
  const attributed = recordsObligationOwners(report);
  const groups = obligationGroupsFor(report, party);
  if (groups) {
    return (
      <div className="space-y-5">
        {groups.map((group) => (
          <section key={group.key}>
            <h3 className="text-sm font-medium text-foreground">{group.heading}</h3>
            {group.ownerLine ? (
              <p className="mt-1 text-xs text-muted-foreground">{group.ownerLine}</p>
            ) : null}
            <div className="mt-2 space-y-4">
              {group.lists.map((list) =>
                list.heading ? (
                  <section key={list.heading}>
                    <h4 className="text-xs font-medium text-muted-foreground">
                      {list.heading}
                    </h4>
                    <ListedItems
                      fact={LISTED_OBLIGATIONS}
                      listed={list.items}
                      noun="obligation"
                      className={cn(OBLIGATION_LIST, "mt-2")}
                    />
                  </section>
                ) : (
                  <ListedItems
                    key="items"
                    fact={LISTED_OBLIGATIONS}
                    listed={list.items}
                    noun="obligation"
                    className={OBLIGATION_LIST}
                  />
                ),
              )}
            </div>
          </section>
        ))}
      </div>
    );
  }
  return (
    <ListedSources
      fact={LISTED_OBLIGATIONS}
      items={obligations}
      detail={
        attributed
          ? (item) => {
              const owner = storedObligationOwner(report, item) ?? null;
              return (
                <p
                  className={cn(
                    "mt-1 text-xs",
                    owner ? "font-medium text-foreground" : "text-muted-foreground",
                  )}
                >
                  {obligationOwnerLabel(owner)}
                </p>
              );
            }
          : undefined
      }
      noun="obligation"
      empty={
        <p className="text-muted-foreground">
          None identified in this analysis.
        </p>
      }
      className={OBLIGATION_LIST}
    />
  );
}

/**
 * A key date's evidence: the verified quotation of the clause stating it or that it is derived from,
 * looked up by the date's position in the stored `key_dates` (`key-date-<n>`), which
 * `keyDateCitation` matches on its exact type and date; or a visible "No verified quotation" marker.
 * Display-only: the quotation never makes a calculated date correct, and the caveat says so.
 */
export function KeyDateSource({ index }: { index: number }) {
  return (
    <StatedFactSource
      stated
      citationRef={keyDateCitationRef(index)}
      label={`View matched quotation of key date ${index + 1}`}
      caveat="The quotation shows which clause this date comes from, not that the date was worked out correctly."
    />
  );
}

/** The blockquote of either side of a project difference, so the two read as a pair. */
export const DIFFERENCE_QUOTATION =
  "whitespace-pre-wrap break-words border-l-2 border-input pl-3 text-sm leading-relaxed text-subtle-foreground";

/**
 * A project difference's contract side: the verified contract quotation stored with the difference
 * at `index` in `project_differences` (`project-difference-<n>`), with a "View in contract" button
 * that opens the source text at it, or a visible "No verified quotation" marker when it doesn't
 * resolve against this contract. The difference's project quotation is never looked up here: it is
 * not contract text.
 */
export function ProjectDifferenceContractSource({
  index,
  topic,
}: {
  index: number;
  topic: string;
}) {
  const source = useContext(SourceContext);
  const citationRef = projectDifferenceCitationRef(index);
  const citation = source?.citation(citationRef);
  return citation ? (
    <div className="mt-3 space-y-2">
      <blockquote className={DIFFERENCE_QUOTATION}>
        “{citation.quote}”
      </blockquote>
      <Button
        variant="outline"
        size="sm"
        onClick={() => source?.open(citationRef)}
        aria-label={`View in contract: the contract's quotation on ${topic}`}
      >
        View in contract
      </Button>
    </div>
  ) : (
    <p className="mt-3 inline-block rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
      No verified quotation
    </p>
  );
}
