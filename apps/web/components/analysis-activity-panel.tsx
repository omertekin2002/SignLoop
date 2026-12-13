import { memo, useId, useMemo } from "react";
import { Check, Loader2, Minus, X } from "lucide-react";
import type {
  AnalysisActivityCall,
  AnalysisCallStatus,
} from "@/lib/analysis-activity";
import { cn } from "@/lib/utils";

const STATUS_TEXT: Record<AnalysisCallStatus, string> = {
  running: "In progress",
  writing: "Writing the result",
  done: "Done",
  failed: "Failed",
  skipped: "Skipped: out of time",
};

function StatusIcon({ status }: { status: AnalysisCallStatus }) {
  const className = "h-4 w-4 shrink-0";
  if (status === "running" || status === "writing")
    return <Loader2 aria-hidden className={cn(className, "animate-spin text-primary")} />;
  if (status === "done")
    return <Check aria-hidden className={cn(className, "text-success")} />;
  if (status === "failed")
    return <X aria-hidden className={cn(className, "text-destructive")} />;
  return <Minus aria-hidden className={cn(className, "text-muted-foreground")} />;
}

/** `**bold**` spans as <strong>, everything else as text. Summaries use them for part headings. */
function Emphasis({ text }: { text: string }) {
  return text.split(/(\*\*[^*\n]+\*\*)/).map((piece, index) =>
    /^\*\*[^*\n]+\*\*$/.test(piece) ? (
      <strong key={index} className="font-medium text-foreground">
        {piece.slice(2, -2)}
      </strong>
    ) : (
      piece
    ),
  );
}

/**
 * One model call. Memoised: the reducer keeps a call's object while its events leave it unchanged,
 * so a reasoning update to one call re-renders and re-splits only that call.
 */
const ActivityCall = memo(function ActivityCall({ call }: { call: AnalysisActivityCall }) {
  const paragraphs = useMemo(
    () =>
      call.reasoning
        .split(/\n{2,}/)
        .map((paragraph) => paragraph.trim())
        .filter(Boolean),
    [call.reasoning],
  );
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusIcon status={call.status} />
        <span className="text-sm text-foreground">{call.label}</span>
        <span className="sr-only">{STATUS_TEXT[call.status]}</span>
        {call.status === "skipped" ? (
          <span aria-hidden className="text-caption text-muted-foreground">
            {STATUS_TEXT.skipped}
          </span>
        ) : null}
        {call.model ? (
          <span className="text-caption text-muted-foreground">
            {call.model}
          </span>
        ) : null}
      </div>
      {call.failedModels.length ? (
        <p className="mt-1 text-caption text-muted-foreground">
          Retried after {call.failedModels.join(", ")} failed.
        </p>
      ) : null}
      {paragraphs.length ? (
        <div className="mt-2 space-y-2 border-l-2 border-primary/30 pl-3 text-sm text-muted-foreground">
          {paragraphs.map((paragraph, index) => (
            <p key={index} className="whitespace-pre-wrap break-words">
              <Emphasis text={paragraph} />
            </p>
          ))}
        </div>
      ) : null}
      {call.status === "writing" ? (
        <p className="mt-2 text-caption text-muted-foreground">
          Writing the result…
        </p>
      ) : call.status === "running" && !paragraphs.length ? (
        <p className="mt-2 text-caption text-muted-foreground">
          Thinking…
        </p>
      ) : null}
    </li>
  );
});

/**
 * What a running analysis is doing: each model call (the contract, or each section and the merge
 * for a long one), its model and state, and the reasoning summaries the model streams. Shown only
 * while the analysis this page started runs; nothing here is stored.
 */
export function AnalysisActivityPanel({
  calls,
  className,
  headingLevel = 3,
}: {
  calls: readonly AnalysisActivityCall[];
  className?: string;
  /** 2 where the panel is a top-level section of the page; 3 inside a card titled by an `<h2>`. */
  headingLevel?: 2 | 3;
}) {
  const headingId = useId();
  const Heading = headingLevel === 2 ? "h2" : "h3";
  if (!calls.length) return null;
  return (
    <section
      aria-labelledby={headingId}
      className={cn("rounded-card border bg-card text-left", className)}
    >
      <div className="border-b px-4 py-3">
        <Heading id={headingId} className="text-sm font-medium">
          What the model is doing
        </Heading>
        <p className="text-caption text-muted-foreground">
          Its calls, and summaries of its reasoning as it works. They aren’t saved.
        </p>
      </div>
      <ol className="divide-y">
        {calls.map((call) => (
          <ActivityCall key={call.id} call={call} />
        ))}
      </ol>
    </section>
  );
}
