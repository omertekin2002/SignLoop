"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Mail } from "lucide-react";
import { toast } from "sonner";
import {
  UNCLEAR_CLARIFICATION_LABEL,
  type UnclearClarificationDraft as Draft,
} from "@/lib/unclear-clarification";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * SignLoop's own editable clarification draft for one Unclear item, behind a closed-by-default
 * disclosure. Edits live only in this component's state: nothing is saved, sent to a chat or
 * shown with the analysis's draft emails. Copy puts the subject and the current body on the
 * clipboard. Key it by its draft, so a new template (a re-analysis) starts it afresh.
 */
export function UnclearClarificationDraft({
  draft,
  name,
}: {
  draft: Draft;
  /** The item's kind and value, so each disclosure and copy button has its own accessible name. */
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const id = useId();
  const panelId = `${id}-panel`;

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(`Subject: ${subject}\n\n${body}`);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Denied permission or a non-secure context; neither is recoverable from here.
      toast.error("Could not copy to the clipboard.");
    }
  };

  return (
    <div className="mt-3">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="-ml-4"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Mail aria-hidden="true" />
        Draft a clarification question{" "}<span className="sr-only">on {name}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn("transition-transform", open && "rotate-180")}
        />
      </Button>
      {open ? (
        <div
          id={panelId}
          className="mt-2 space-y-3 rounded-card bg-secondary/40 px-3 py-3 text-sm"
        >
          <p className="text-caption text-muted-foreground">
            {UNCLEAR_CLARIFICATION_LABEL}
          </p>
          <div className="space-y-2">
            <Label htmlFor={`${id}-subject`}>
              Subject{" "}<span className="sr-only">of the clarification question on {name}</span>
            </Label>
            <Input
              id={`${id}-subject`}
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-body`}>
              Message{" "}<span className="sr-only">of the clarification question on {name}</span>
            </Label>
            <Textarea
              id={`${id}-body`}
              rows={9}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copy}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? "Copied" : "Copy"}{" "}
              <span className="sr-only">clarification question on {name}</span>
            </Button>
            <span role="status" className="sr-only">
              {copied ? "Copied to clipboard" : ""}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
