"use client";

import { useContext, useId, useState } from "react";
import { useMessage } from "@assistant-ui/react";
import { TurnActionsContext } from "@/components/chat-turn-activity";
import { Button } from "@/components/ui/button";
import {
  canThinkLonger,
  LEVEL_LABELS,
  offerText,
  type TurnView,
} from "@/lib/chat-turn-view";

const COARSE = "[@media(pointer:coarse)]:min-h-11";

/** Below a reply that could have thought longer, for an owner who decides that themselves. It is read
 * from the saved reply, so it is the same after a reload and on every device. */
export function EffortOfferCard({ view }: { view: TurnView }) {
  const actions = useContext(TurnActionsContext);
  const isLast = useMessage((state) => state.isLast);
  const [now] = useState(Date.now);
  const textId = useId();
  if (!actions?.offer || !isLast || !canThinkLonger(view, now)) return null;
  const { effortOffer } = view;
  const { offer, busy } = actions;
  const failure =
    actions.failure?.runId === view.runId ? actions.failure.message : null;
  return (
    <section
      aria-labelledby={textId}
      className="mt-2 space-y-3 rounded-card border border-border bg-card p-4 text-sm text-card-foreground"
    >
      <p id={textId} className="[overflow-wrap:anywhere]">
        {offerText(effortOffer!)}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          className={COARSE}
          disabled={busy !== null}
          onClick={() => offer(view.runId, effortOffer!.id, true)}
        >
          {busy === "accept_effort" ? "Starting…" : "Think longer"}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={COARSE}
          disabled={busy !== null}
          onClick={() => offer(view.runId, effortOffer!.id, false)}
        >
          Keep {LEVEL_LABELS[effortOffer!.from]}
        </Button>
      </div>
      {failure ? (
        <p role="alert" className="text-destructive">
          {failure}
        </p>
      ) : null}
    </section>
  );
}
