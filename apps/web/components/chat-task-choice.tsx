"use client";

import { useAuiState } from "@assistant-ui/react";
import {
  suggestedBudget,
  validChoice,
  type TaskAccess,
  type TaskChoice,
} from "@/lib/chat-runs/choice";
import { Button } from "./ui/button";

export type SavedDraft = { text: string; budget: 30 | 60 };

export function TaskChoiceSelect({
  access,
  value,
  change,
}: {
  access: TaskAccess;
  value: TaskChoice;
  change: (choice: TaskChoice) => void;
}) {
  const hasImages = useAuiState((s) =>
    s.composer.attachments.some((file) => file.type === "image"),
  );
  const running = useAuiState((s) => s.thread.isRunning);
  const suggestion = useAuiState((s) =>
    value === "auto" ? suggestedBudget(s.composer.text) : null,
  );
  return (
    <select
      aria-label="Reply mode"
      disabled={running || hasImages}
      title={
        hasImages
          ? "Images need a quick reply"
          : "Background tasks continue after you close this chat"
      }
      className="h-9 min-w-0 max-w-[11.5rem] rounded-button border border-input bg-card px-1.5 text-[13px] text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
      value={hasImages ? "short" : value}
      onChange={(event) => {
        const mode = event.target.value;
        const next = mode === "30" || mode === "60" ? Number(mode) : mode;
        if (validChoice(next)) change(next);
      }}
    >
      {access.automatic && (
        <option value="auto">
          {suggestion ? "Auto · " + suggestion + " min" : "Auto · quick"}
        </option>
      )}
      <option value="short">Quick reply</option>
      <option value="30">30 min task</option>
      <option value="60">60 min task</option>
    </select>
  );
}

export function ComputeChoice({
  checked,
  change,
  disabled,
}: {
  checked: boolean;
  change: (checked: boolean) => void;
  disabled: boolean;
}) {
  const images = useAuiState((s) =>
    s.composer.attachments.some((file) => file.type === "image"),
  );
  const running = useAuiState((s) => s.thread.isRunning);
  if (images) return null;
  return (
    <label className="flex min-h-11 cursor-pointer items-start gap-2 px-2 pb-2 text-sm">
      <input
        type="checkbox"
        className="mt-1 size-4 shrink-0 accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        checked={checked}
        disabled={running || disabled}
        onChange={(event) => change(event.target.checked)}
      />
      <span>
        Run and test Python or JavaScript for this task
        <span className="block text-xs text-muted-foreground">
          Code runs offline in a temporary Vercel Sandbox with copies of the
          files you select. Web research is off.
        </span>
      </span>
    </label>
  );
}

export function TemporaryTaskOffer({
  onCopy,
}: {
  onCopy: (draft: SavedDraft) => void;
}) {
  const text = useAuiState((s) => s.composer.text);
  const budget = suggestedBudget(text);
  if (!budget) return null;
  return (
    <div className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-1 rounded-card border bg-card px-3 py-2 text-sm">
      <p className="min-w-0 flex-1 basis-60">
        Background work needs a saved chat. Copy only this draft text and review
        before sending.
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => onCopy({ text, budget })}
      >
        Copy to saved chat
      </Button>
    </div>
  );
}
