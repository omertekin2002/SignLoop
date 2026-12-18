"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { escalateReply, TaskRequestError } from "@/lib/chat-runs/client";
import type { RunReceipt } from "@/lib/chat-runs/types";

const BUDGETS = [30, 60] as const;

/** Why the task did not start, in the owner's terms. Each refusal leaves the reply paused. */
export function escalationFailure(error: unknown): string {
  switch (error instanceof TaskRequestError ? error.code : undefined) {
    case "closed":
      return "New background tasks are paused. Use Continue instead.";
    case "exhausted":
      return "Background tasks have used today’s allowance. Use Continue instead.";
    case "ineligible":
    case "unavailable":
      return "This reply can’t move to the background. Use Continue instead.";
    case "conflict":
      return "This reply has changed. Reload the chat and try again.";
  }
  if (error instanceof TaskRequestError && error.status === 401)
    return error.message;
  return "Unable to start the task right now. Please retry.";
}

/**
 * "Continue in background" for a saved reply that paused for time: asks for a time limit, then
 * turns the reply into a background task. The reply stays as it is unless the task finishes.
 */
export function EscalateReplyButton({
  threadId,
  messageId,
  turnId,
  disabled,
  onStarted,
}: {
  threadId: string;
  messageId: string;
  turnId: string;
  disabled?: boolean;
  onStarted: (run: RunReceipt) => void;
}) {
  const [open, setOpen] = useState(false);
  const [budget, setBudget] = useState<(typeof BUDGETS)[number]>(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);
  const request = useRef<AbortController | null>(null);
  const field = useId();
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const run = await escalateReply(
        threadId,
        { messageId, turnId, budgetMinutes: budget },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      started.current = true;
      setOpen(false);
      onStarted(run);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(escalationFailure(failure));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // The request commits on the server whether or not the dialog is open; keep it open so
        // its result is shown.
        if (busy) return;
        if (next) {
          setError(null);
          started.current = false;
        }
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled}>
          Continue in background
        </Button>
      </DialogTrigger>
      <DialogContent
        className="sm:max-w-[480px]"
        // After a start the trigger is replaced by the moved notice; the task card takes focus.
        onCloseAutoFocus={(event) => {
          if (started.current) event.preventDefault();
        }}
      >
        <form onSubmit={(event) => void submit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Continue in the background?</DialogTitle>
            <DialogDescription>
              SignLoop keeps working on this request for up to the time you
              choose, even if you close the app. It starts from the steps this
              reply already finished and doesn’t use another request. Pages are
              read again before they’re cited, and the answer is checked before
              it replaces this reply. If the task can’t finish, this reply stays
              and you can still continue it.
            </DialogDescription>
          </DialogHeader>
          <fieldset className="space-y-2 text-sm" disabled={busy}>
            <legend className="mb-1 text-muted-foreground">Time limit</legend>
            <div className="flex flex-wrap gap-2">
              {BUDGETS.map((minutes) => {
                const id = `${field}-${minutes}`;
                return (
                  <label
                    key={minutes}
                    htmlFor={id}
                    className="inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-button border border-input px-3 py-1 has-[:checked]:border-foreground/60 has-[:checked]:bg-foreground/[0.06] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring [@media(pointer:coarse)]:min-h-11"
                  >
                    <input
                      id={id}
                      type="radio"
                      name={`${field}-budget`}
                      value={minutes}
                      checked={budget === minutes}
                      onChange={() => setBudget(minutes)}
                      className="accent-primary"
                    />
                    {minutes} minutes
                  </label>
                );
              })}
            </div>
          </fieldset>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Starting…" : "Continue in background"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
