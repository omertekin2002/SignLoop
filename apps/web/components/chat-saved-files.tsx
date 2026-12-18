"use client";

import { useAuiState } from "@assistant-ui/react";
import { X } from "lucide-react";
import type { ChatThreadDetail } from "@/lib/workspace-query-options";
import { MAX_CHAT_FILES_PER_MESSAGE } from "@/lib/chat-files-constants";

export function SavedFiles({
  files,
  selected,
  change,
  disabled,
}: {
  files: NonNullable<ChatThreadDetail["savedFiles"]>;
  selected: string[];
  change: (ids: string[]) => void;
  disabled: boolean;
}) {
  const pending = useAuiState((s) => s.composer.attachments.length);
  const running = useAuiState((s) => s.thread.isRunning);
  const images = useAuiState((s) =>
    s.composer.attachments.some((f) => f.type === "image"),
  );
  const choices = files.filter((file) => !selected.includes(file.id));
  if (!files.length && !selected.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 px-2 pb-1.5">
      <select
        aria-label="Use saved file"
        className="h-9 max-w-full rounded-button border border-input bg-card px-1.5 text-[13px] text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
        disabled={
          disabled ||
          running ||
          images ||
          !choices.length ||
          selected.length + pending >= MAX_CHAT_FILES_PER_MESSAGE
        }
        value=""
        onChange={(event) => {
          const id = event.target.value;
          if (choices.some((f) => f.id === id)) change([...selected, id]);
        }}
      >
        <option value="" disabled>
          Use saved file
        </option>
        {choices.map((file) => (
          <option key={file.id} value={file.id}>
            {file.name} · v{file.revision}
          </option>
        ))}
      </select>
      {selected.map((id) => {
        const file = files.find((f) => f.id === id);
        const label = file
          ? file.name + " · v" + file.revision
          : "Earlier version";
        return (
          <button
            type="button"
            className="flex min-h-9 max-w-full items-center gap-1 rounded-button bg-muted px-2 text-sm text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            key={id}
            aria-label={"Remove " + label}
            disabled={disabled || running}
            onClick={() => change(selected.filter((v) => v !== id))}
          >
            <span className="truncate">{label}</span>
            <X className="size-4 shrink-0" aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}
