"use client";

import { useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiClient, getApiErrorMessage, type ApiError } from "@/lib/api-client";
import { orderPartyChoices, partyChoices } from "@/lib/contract-party";
import {
  CONTRACT_SECTION_TARGET,
  contractSectionTarget,
} from "@/lib/contract-sections";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import type { ContractDetail } from "@/lib/workspace-query-options";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

type PartyUpdate = Pick<ContractDetail, "confirmedParty" | "partyConfirmedAt">;

/**
 * "Which party are you?": the person picks one of the parties the latest analysis names, in one
 * click. The analysis proposes the names; only the person's click confirms one, and a revised
 * draft asks again (the earlier draft's choice is a hint, listed first). "You are" appears only
 * while the confirmed party is still one the latest analysis lists, and only then, while the person
 * is not changing it, is the card compact: one line with Change party and Clear party.
 */
export function ContractParty({
  contractId,
  confirmed,
  latestParties,
  earlierParty,
}: {
  contractId: string;
  confirmed: string | null;
  /** The latest analysis's `parties`, or null before any analysis. */
  latestParties: unknown;
  /** The party confirmed on the linked earlier draft, or null. */
  earlierParty: string | null;
}) {
  const queryClient = useQueryClient();
  const questionId = useId();
  const [changing, setChanging] = useState(false);
  const [pendingParty, setPendingParty] = useState<string | null | undefined>(undefined);
  // Where focus goes once the control the person pressed disappears.
  const focusAfterSave = useRef<"change" | "first-choice" | null>(null);

  const hasAnalysis = latestParties !== null && latestParties !== undefined;
  const choices = orderPartyChoices(partyChoices(latestParties), earlierParty);
  const listed = confirmed !== null && choices.includes(confirmed);

  const detailKey = ["contract", contractId] as const;
  const save = useMutation({
    mutationFn: async (party: string | null) =>
      (
        await apiClient.patch<PartyUpdate>(`/contracts/${contractId}`, {
          party,
        })
      ).data,
    // The page reads the party from the contract's cached detail, so writing it there first regroups
    // the report at once; the server's answer then replaces it, and a refusal puts it back.
    onMutate: async (party) => {
      setPendingParty(party);
      const wasChanging = changing;
      focusAfterSave.current = party === null ? "first-choice" : "change";
      setChanging(false);
      // A detail read already on its way would land over the choice.
      await queryClient.cancelQueries({ queryKey: detailKey, exact: true });
      const previous = queryClient.getQueryData<ContractDetail>(detailKey);
      queryClient.setQueryData<ContractDetail>(detailKey, (current) =>
        current
          ? {
              ...current,
              confirmedParty: party,
              partyConfirmedAt: party === null ? null : new Date().toISOString(),
            }
          : current,
      );
      return { previous, wasChanging };
    },
    onSuccess: (saved) => {
      const currentDetail = queryClient.getQueryData<ContractDetail>(detailKey);
      queryClient.setQueryData<ContractDetail>(detailKey, (current) =>
        current ? { ...current, ...saved } : current,
      );
      // Revised drafts display this contract's confirmed party as a hint; mark cached revisions stale.
      const revisionIds = new Set(
        (currentDetail?.revisedBy ?? []).map((draft) => draft.id),
      );
      for (const [key, data] of queryClient.getQueriesData<ContractDetail>({ queryKey: ["contract"] })) {
        if (
          key.length === 2 &&
          typeof key[1] === "string" &&
          data?.revisionOf?.id?.toLowerCase() === contractId.toLowerCase()
        ) {
          revisionIds.add(key[1]);
        }
      }
      if (revisionIds.size > 0) {
        void invalidateAfterWrite(
          queryClient,
          ...[...revisionIds].map((revisionId) => ["contract", revisionId] as const),
        );
      }
    },
    onError: (error: ApiError, _party, context) => {
      toast.error(getApiErrorMessage(error, "Could not save which party you are"));
      // Put back what the page showed before the click, and where the person was.
      if (context) {
        queryClient.setQueryData<ContractDetail>(detailKey, context.previous);
        setChanging(context.wasChanging);
      }
      focusAfterSave.current = null;
      // Then read the contract again: a 409 means the latest analysis changed under the page, so
      // this shows its parties, and any other failure may still have saved.
      void invalidateAfterWrite(queryClient, detailKey);
    },
    onSettled: () => setPendingParty(undefined),
  });

  // The controls stay disabled until the save is answered, and a disabled button can't take focus,
  // so focus moves once it is enabled.
  const focusWhen = (target: "change" | "first-choice") => (button: HTMLButtonElement | null) => {
    if (button && !button.disabled && focusAfterSave.current === target) {
      focusAfterSave.current = null;
      button.focus();
    }
  };

  const showPicker = choices.length > 0 && (!listed || changing);
  // Settled, with nothing to warn about: the saved line and its controls only.
  const compact = listed && !changing;

  return (
    <Card
      {...contractSectionTarget("party")}
      role="region"
      aria-labelledby={questionId}
      data-compact={compact ? "" : undefined}
      className={CONTRACT_SECTION_TARGET}
    >
      <CardHeader>
        <CardTitle as="h2" id={questionId}>
          Which party are you?
        </CardTitle>
        {compact ? null : (
          <CardDescription>
            Pick yourself from the parties the analysis names. It stays with this
            contract and is not sent to the chat or the analysis.
          </CardDescription>
        )}
      </CardHeader>
      <CardContent
        className={
          compact
            ? "flex flex-wrap items-center justify-between gap-x-4 gap-y-3 text-sm"
            : "space-y-4 text-sm"
        }
      >
        {/* The saved state, announced when it changes. */}
        <div role="status" aria-live="polite">
          {confirmed !== null ? (
            <p>
              {listed ? (
                <>
                  You are <span className="font-medium">{confirmed}</span>.
                </>
              ) : (
                <>
                  You confirmed <span className="font-medium">{confirmed}</span>,
                  which the latest analysis doesn&apos;t list. Pick again.
                </>
              )}
            </p>
          ) : null}
        </div>

        {!hasAnalysis ? (
          <p className="text-muted-foreground">
            The choice appears once an analysis names the parties to this
            contract.
          </p>
        ) : choices.length === 0 ? (
          <p className="text-muted-foreground">
            The latest analysis names no parties, so there is nothing to pick
            yet. The choice appears once an analysis names them.
          </p>
        ) : null}

        {showPicker ? (
          <div className="space-y-3">
            {earlierParty ? (
              <p className="text-muted-foreground">
                On the earlier draft you confirmed{" "}
                <span className="font-medium text-foreground">{earlierParty}</span>.
              </p>
            ) : null}
            <div role="group" aria-labelledby={questionId} className="flex flex-wrap gap-2">
              {choices.map((party, index) => (
                <Button
                  key={party}
                  ref={index === 0 ? focusWhen("first-choice") : undefined}
                  variant="outline"
                  className="h-auto min-h-10 whitespace-normal text-left"
                  disabled={save.isPending}
                  onClick={() => save.mutate(party)}
                >
                  {save.isPending && pendingParty === party ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : null}
                  {party}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {confirmed !== null ? (
          <div className="flex flex-wrap gap-2">
            {listed && !changing ? (
              <Button
                ref={focusWhen("change")}
                variant="outline"
                disabled={save.isPending}
                onClick={() => {
                  focusAfterSave.current = "first-choice";
                  setChanging(true);
                }}
              >
                Change party
              </Button>
            ) : null}
            {listed && changing ? (
              <Button
                variant="ghost"
                disabled={save.isPending}
                onClick={() => {
                  focusAfterSave.current = "change";
                  setChanging(false);
                }}
              >
                Cancel
              </Button>
            ) : null}
            <Button
              variant="outline"
              disabled={save.isPending}
              onClick={() => save.mutate(null)}
            >
              {save.isPending && pendingParty === null ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : null}
              Clear party
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
