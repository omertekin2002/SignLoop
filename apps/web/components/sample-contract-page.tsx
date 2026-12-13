"use client";

import { useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { ArrowLeft, FlaskConical, GitCompareArrows, Upload } from "lucide-react";
import { BriefExportMenu } from "@/components/brief-export-menu";
import { ContractDecisionSections } from "@/components/contract-decision-sections";
import { ContractSectionDisclosureProvider } from "@/components/contract-section-disclosure";
import { ContractSectionsNav } from "@/components/contract-sections-nav";
import {
  DraftComparisonCard,
  DraftComparisonView,
} from "@/components/draft-comparison-section";
import {
  ContractSourceProvider,
  JurisdictionSource,
  OpenContractSource,
} from "@/components/contract-source";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { listedConfirmedParty, partyChoices } from "@/lib/contract-party";
import {
  CONTRACT_SECTION_IDS,
  CONTRACT_SECTION_TARGET,
  contractSectionLinks,
  contractSectionTarget,
} from "@/lib/contract-sections";
import type { DraftComparison } from "@/lib/draft-comparison";
import type { BriefSource } from "@/components/download-brief";
import {
  SAMPLE_ANALYSIS,
  SAMPLE_ANALYSIS_CREATED_AT,
  SAMPLE_ANALYZED_ON,
  SAMPLE_CONTRACT_ID,
  SAMPLE_CONTRACT_TEXT,
  SAMPLE_CONTRACT_TITLE,
  SAMPLE_EARLIER_CONTRACT_TITLE,
  SAMPLE_MODEL_LINE,
} from "@/lib/sample-contract";
import { cn } from "@/lib/utils";

/**
 * The fixed notice at the top of `/sample`: what the page is, that nothing is uploaded or saved,
 * that it is not legal advice, and the way to analyse a contract of one's own. It cannot be
 * dismissed, and its link is the page's one filled action.
 */
function SampleBanner() {
  const headingId = useId();
  const { user } = useAuth();
  return (
    // A section named by its heading is a region landmark.
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-4 rounded-card border border-highlight/40 bg-highlight/[0.06] px-5 py-4 text-sm text-foreground md:flex-row md:items-center md:justify-between"
    >
      <div className="flex gap-3">
        <FlaskConical className="mt-0.5 h-5 w-5 shrink-0 text-highlight" aria-hidden="true" />
        <div className="space-y-1">
          <h2 id={headingId} className="font-medium text-highlight">
            This is a fictional sample agreement
          </h2>
          <p>
            Every name and clause in it is invented, and so is the client brief
            it is checked against. Nothing on this page is uploaded and nothing
            is saved: the party you pick and the drafts you edit stay in this
            tab. SignLoop is not legal advice.
          </p>
        </div>
      </div>
      <Button asChild className="shrink-0 self-start md:self-center">
        {/* Signed out, sign-in returns to the dashboard, where uploads start. */}
        <Link href={user ? "/dashboard" : "/sign-in"} prefetch={false}>
          <Upload className="mr-2 h-4 w-4" aria-hidden="true" />
          Upload your own
        </Link>
      </Button>
    </section>
  );
}

/** The analysis's governing-law proposal, as the contract page shows it, with nothing to confirm. */
function SampleJurisdiction() {
  const proposed = SAMPLE_ANALYSIS.proposed_jurisdiction?.jurisdiction ?? null;
  return (
    <Card {...contractSectionTarget("jurisdiction")} className={CONTRACT_SECTION_TARGET}>
      <CardHeader>
        <CardTitle as="h2">Jurisdiction</CardTitle>
        <CardDescription>
          On your own contracts you confirm a jurisdiction, and later analyses
          compare terms with common practice there. The sample keeps the
          analysis&apos;s proposal as it is.
        </CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        {proposed ? (
          <div>
            <p>
              The governing-law clause names{" "}
              <span className="font-medium">{proposed}</span>.
            </p>
            <JurisdictionSource />
          </div>
        ) : (
          <p className="text-muted-foreground">
            This sample analysis proposes no jurisdiction, so it makes no
            regional comparisons.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const NOT_SET = "";

/** The sample's decision brief: its fixed analysis, marked as a sample, from the party picked here. */
function sampleBrief(party: string | null): BriefSource {
  return {
    contract: { id: SAMPLE_CONTRACT_ID, title: SAMPLE_CONTRACT_TITLE, status: "ANALYZED" },
    analysis: {
      createdAt: SAMPLE_ANALYSIS_CREATED_AT,
      riskBadge: SAMPLE_ANALYSIS.risk_badge ?? null,
      resultJson: SAMPLE_ANALYSIS,
    },
    party,
    latest: true,
    sample: true,
  };
}

/**
 * A stand-in for "Which party are you?" that saves nothing: a plain radio group whose choice lives in
 * this page's state, so a reload starts at "Not set" again. A party picked by click (or Space) turns
 * it compact, like the contract page's card: "You are ‹party›" and a Change party that reopens the
 * group. Arrow keys move the choice as in any radio group and leave it open, so the options can be
 * browsed; Done closes it on the party chosen.
 */
function SamplePartySwitch({
  parties,
  party,
  onChange,
}: {
  parties: readonly string[];
  party: string | null;
  onChange: (party: string | null) => void;
}) {
  const legendId = useId();
  const name = useId();
  const [open, setOpen] = useState(true);
  // Where focus goes once the control the person used disappears.
  const focusNext = useRef<"change" | "choice" | null>(null);
  // An arrow key is down: the change it makes moves the choice without closing the group.
  const arrowKey = useRef(false);
  const focusWhen =
    (target: "change" | "choice") => (element: HTMLElement | null) => {
      if (element && focusNext.current === target) {
        focusNext.current = null;
        element.focus();
      }
    };
  const compact = party !== null && !open;
  const close = () => {
    focusNext.current = "change";
    setOpen(false);
  };
  const choices = [
    ...parties.map((value) => ({ value, label: value })),
    { value: NOT_SET, label: "Not set" },
  ];
  return (
    <Card
      {...contractSectionTarget("party")}
      data-compact={compact ? "" : undefined}
      className={CONTRACT_SECTION_TARGET}
    >
      <CardHeader>
        <CardTitle as="h2" id={legendId}>
          Which party are you?
        </CardTitle>
        {compact ? null : (
          <CardDescription>
            Try the sample from either side. On your own contracts this choice is
            saved with the contract; here it stays on this page.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent
        className={
          compact
            ? "flex flex-wrap items-center justify-between gap-x-4 gap-y-3 text-sm"
            : "text-sm"
        }
      >
        {/* The chosen side, announced when it changes. */}
        <div role="status" aria-live="polite">
          {compact ? (
            <p>
              You are <span className="font-medium">{party}</span>.
            </p>
          ) : null}
        </div>
        {compact ? (
          <Button
            ref={focusWhen("change")}
            variant="outline"
            onClick={() => {
              focusNext.current = "choice";
              setOpen(true);
            }}
          >
            Change party
          </Button>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <div role="radiogroup" aria-labelledby={legendId} className="flex flex-wrap gap-2">
              {choices.map((choice) => {
                const checked = (party ?? NOT_SET) === choice.value;
                return (
                  <label
                    key={choice.value || "not-set"}
                    className={cn(
                      "inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-button border px-4 py-2 transition-colors focus-within:ring-2 focus-within:ring-ring",
                      checked
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-input text-muted-foreground hover:border-foreground/40 hover:text-foreground",
                    )}
                  >
                    <input
                      ref={checked ? focusWhen("choice") : undefined}
                      type="radio"
                      name={name}
                      value={choice.value}
                      checked={checked}
                      onKeyDown={(event) => {
                        if (event.key.startsWith("Arrow")) arrowKey.current = true;
                      }}
                      onKeyUp={() => {
                        arrowKey.current = false;
                      }}
                      onChange={() => {
                        const next = choice.value === NOT_SET ? null : choice.value;
                        if (next !== null && !arrowKey.current) close();
                        onChange(next);
                      }}
                      className="h-4 w-4 accent-primary focus-visible:outline-none"
                    />
                    {choice.label}
                  </label>
                );
              })}
            </div>
            {party !== null ? (
              <Button variant="ghost" onClick={close}>
                Done
              </Button>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Both drafts' titles, as the comparison names them. */
const SAMPLE_COMPARISON_TITLES = {
  earlier: SAMPLE_EARLIER_CONTRACT_TITLE,
  later: SAMPLE_CONTRACT_TITLE,
};

/**
 * Compare on the sample: the contract page's "Changes since ‹earlier›" card over a fixed
 * comparison with the fictional earlier draft, read-only (no carry control, no contract links).
 */
function SampleDraftComparison({
  comparison,
  onStop,
}: {
  comparison: DraftComparison;
  onStop: () => void;
}) {
  return (
    <DraftComparisonCard
      earlierTitle={SAMPLE_EARLIER_CONTRACT_TITLE}
      onStop={onStop}
      focusOnMount
      intro={
        <p className="text-sm text-muted-foreground">
          The earlier draft is fictional too: the same invented agreement with
          a monthly fee of 1,500 GBP and no late-payment interest clause. Both
          analyses are fixed for this page, and nothing is saved.
        </p>
      }
    >
      <DraftComparisonView
        comparison={comparison}
        titles={SAMPLE_COMPARISON_TITLES}
        readOnly
      />
    </DraftComparisonCard>
  );
}

/**
 * The public, read-only `/sample` page: a fictional agreement and its fixed analysis through the
 * contract page's own sections. Every write and fetch path is off: no analysis id (so no decisions
 * or Ask links), no chat, notes, upload, re-run or delete, a jurisdiction card with nothing to
 * confirm, a party switch held in state, and source text served from memory. The contract page's
 * Export menu downloads and prints the decision brief, built in the browser and marked as a
 * fictional sample (`sample: true`), with the party picked here and no decisions. **Compare with
 * its earlier draft** opens `comparison` (`SAMPLE_COMPARISON`, computed on the server) in the
 * contract page's comparison card, read-only, in this page's state only: no URL, query or storage.
 */
export function SampleContractPage({ comparison }: { comparison: DraftComparison }) {
  const [party, setParty] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const compareToggle = useRef<HTMLButtonElement>(null);
  const stopComparing = () => {
    setComparing(false);
    // The card and its Stop comparing button are gone: continue from the control that opened it.
    compareToggle.current?.focus();
  };
  const parties = partyChoices(SAMPLE_ANALYSIS.parties);
  const youParty = listedConfirmedParty(party, SAMPLE_ANALYSIS.parties);
  const brief = useMemo(() => sampleBrief(youParty), [youParty]);
  const sections = contractSectionLinks({
    compare: comparing,
    analysis: {
      contractId: SAMPLE_CONTRACT_ID,
      result: SAMPLE_ANALYSIS,
      party: youParty,
      latest: true,
      stale: false,
      extractionWarning: null,
    },
  });

  return (
    <ContractSourceProvider
      contractId={SAMPLE_CONTRACT_ID}
      result={SAMPLE_ANALYSIS}
      localText={SAMPLE_CONTRACT_TEXT}
    >
      <main className="app-page pb-12">
        <div className="app-header">
          <div className="mx-auto max-w-7xl space-y-8 px-4 pb-6 pt-10 sm:px-6 lg:px-8">
            <SampleBanner />
            <div>
              <Link
                href="/"
                className="mb-6 inline-flex items-center text-nav-label font-semibold uppercase text-muted-foreground transition-colors hover:text-foreground"
              >
                <ArrowLeft className="mr-2 h-4 w-4" aria-hidden="true" />
                Back to SignLoop
              </Link>
              <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
                <div>
                  <p className="app-eyebrow">Sample contract</p>
                  <h1 className="app-title mt-3">{SAMPLE_CONTRACT_TITLE}</h1>
                  <p className="mt-4 text-sm text-muted-foreground">
                    A fixed analysis of an invented agreement, to show what
                    SignLoop does with a contract.
                  </p>
                </div>
                {/* Outline actions only: the banner's Upload your own is the page's one filled one. */}
                <div className="flex flex-wrap items-center gap-2">
                  <OpenContractSource />
                  <BriefExportMenu brief={brief} />
                  <Button
                    ref={compareToggle}
                    type="button"
                    variant="outline"
                    aria-expanded={comparing}
                    aria-controls={comparing ? CONTRACT_SECTION_IDS.compare : undefined}
                    onClick={() => setComparing((open) => !open)}
                  >
                    <GitCompareArrows className="mr-2 h-4 w-4" aria-hidden="true" />
                    Compare with its earlier draft
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
          {/* Which reference cards are open: the nav, the cards and Before you sign share it. */}
          <ContractSectionDisclosureProvider>
          <ContractSectionsNav links={sections} />
          {/* Where the contract page puts its comparison: ahead of Overview. */}
          {comparing ? (
            <SampleDraftComparison comparison={comparison} onStop={stopComparing} />
          ) : null}
          <ContractDecisionSections
            contractId={SAMPLE_CONTRACT_ID}
            analysisId={null}
            chatAvailable={false}
            result={SAMPLE_ANALYSIS}
            extractionWarning={null}
            riskBadge={SAMPLE_ANALYSIS.risk_badge ?? "UNKNOWN"}
            analyzedOn={SAMPLE_ANALYZED_ON}
            model={SAMPLE_MODEL_LINE}
            stale={false}
            party={youParty}
            latest
            partyCard={
              <SamplePartySwitch parties={parties} party={youParty} onChange={setParty} />
            }
            jurisdictionCard={<SampleJurisdiction />}
          />
          </ContractSectionDisclosureProvider>
        </div>
      </main>
    </ContractSourceProvider>
  );
}
