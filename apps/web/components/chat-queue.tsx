"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Pencil, SendHorizontal, Trash2 } from "lucide-react";
import { RefWords } from "@/components/chat-artifacts";
import { Button } from "@/components/ui/button";
import type { QueueBlock, QueuedMessage } from "@/lib/chat-turn-events";
import { LEVEL_LABELS } from "@/lib/chat-turn-view";
import { cn } from "@/lib/utils";

// The messages waiting in a chat, above its composer. They stay there with no reply at work, and say
// why the first one has not been sent.

export type QueueActions = {
  /** The message a change is being saved for. */
  busy: string | null;
  update: (item: QueuedMessage, text: string) => Promise<boolean>;
  remove: (item: QueuedMessage) => void;
  sendNow: (item: QueuedMessage) => void;
};

const COARSE =
  "[@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11";

function reason(blocked: QueueBlock, retryAt?: string): string {
  const at = retryAt
    ? new Date(retryAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : null;
  switch (blocked) {
    case "quota":
      return at
        ? `Your request limit is used up. This is sent after ${at}.`
        : "Your request limit is used up.";
    case "capacity":
      return "Too many replies are in progress. This is sent when one has finished.";
    case "closed":
      return "Long work is paused. This is sent once it is on again.";
    case "stopped":
      return "Held back because you stopped the reply.";
    case "invalid":
      return "This can't be sent. Check the message, or remove it: a file it had may be gone.";
    case "file_gone":
      return "Not sent: a file this message is about was deleted. Edit the message to send it without that file, or remove it.";
    case "files_off":
      return "This is about a version of a file, and file versions are paused. It is sent once they are on again.";
    default:
      return "Ready to send.";
  }
}

function Item({
  item,
  index,
  live,
  actions,
}: {
  item: QueuedMessage;
  index: number;
  /** A reply is at work, so "now" means that one. */
  live: boolean;
  actions: QueueActions;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const inputId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const edit = useRef<HTMLButtonElement>(null);
  const editing = draft !== null;
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing) field.current?.focus();
    else if (wasEditing.current) edit.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const busy = actions.busy !== null;
  const name = `message ${index + 1}`;
  if (editing)
    return (
      <li className="space-y-2 py-2">
        <label htmlFor={inputId} className="sr-only">
          Edit {name}
        </label>
        <textarea
          id={inputId}
          ref={field}
          value={draft}
          maxLength={8_000}
          rows={3}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setDraft(null);
            }
          }}
          className="block w-full resize-y rounded-button border border-input bg-background px-3 py-2 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
        />
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            className={COARSE}
            disabled={busy || !draft.trim()}
            onClick={async () => {
              if (await actions.update(item, draft.trim())) setDraft(null);
            }}
          >
            Save
          </Button>
          <Button type="button" size="sm" variant="ghost" className={COARSE} onClick={() => setDraft(null)}>
            Cancel
          </Button>
        </div>
      </li>
    );
  return (
    <li className="flex flex-wrap items-start gap-x-2 gap-y-1 py-1.5">
      <div className="min-w-0 flex-1 basis-40">
        <p className="line-clamp-2 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
          {item.text}
        </p>
        {item.files.length ? (
          <p className="truncate text-xs text-muted-foreground">
            {item.files.map(({ name: file }) => file).join(", ")}
          </p>
        ) : null}
        {item.refs?.length ? <RefWords refs={item.refs} /> : null}
        {item.level ? (
          <p className="text-xs text-muted-foreground">{LEVEL_LABELS[item.level]}</p>
        ) : null}
        {item.blocked && (index === 0 || item.blocked === "file_gone") ? (
          <p className="text-xs text-muted-foreground">
            {reason(item.blocked, item.retryAt)}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 gap-1">
        {(live && item.files.length) || item.blocked === "file_gone" ? null : (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn("size-8", COARSE)}
            disabled={busy}
            title={live ? "Add to this reply now" : "Send now"}
            onClick={() => actions.sendNow(item)}
          >
            <SendHorizontal aria-hidden="true" />
            <span className="sr-only">
              {live ? "Add to this reply now" : "Send now"}, {name}
            </span>
          </Button>
        )}
        <Button
          ref={edit}
          type="button"
          variant="ghost"
          size="icon"
          className={cn("size-8", COARSE)}
          disabled={busy}
          title="Edit"
          onClick={() => setDraft(item.text)}
        >
          <Pencil aria-hidden="true" />
          <span className="sr-only">Edit {name}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("size-8", COARSE)}
          disabled={busy}
          title="Remove"
          onClick={() => actions.remove(item)}
        >
          <Trash2 aria-hidden="true" />
          <span className="sr-only">Remove {name}</span>
        </Button>
      </div>
    </li>
  );
}

export function ChatQueue({
  queue,
  live,
  actions,
}: {
  queue: readonly QueuedMessage[];
  live: boolean;
  actions: QueueActions;
}) {
  const listId = useId();
  // On a phone the list would leave no room for the reply, so it starts as one line.
  const [open, setOpen] = useState(
    () => typeof matchMedia !== "function" || matchMedia("(min-width: 640px)").matches,
  );
  if (!queue.length) return null;
  return (
    <section
      aria-label="Queued messages"
      className="mx-auto mb-2 max-w-3xl rounded-card border border-border bg-card px-3 py-1 text-sm"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
        className="-mx-1 flex min-h-8 w-full items-center gap-1.5 rounded-button px-1 text-left text-[13px] text-subtle-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      >
        Queued · {queue.length}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 transition-transform motion-reduce:transition-none",
            !open && "-rotate-90",
          )}
        />
      </button>
      <ol
        id={listId}
        hidden={!open}
        className="max-h-[min(30dvh,14rem)] divide-y divide-border overflow-y-auto overscroll-contain"
      >
        {queue.map((item, index) => (
          <Item key={item.id} item={item} index={index} live={live} actions={actions} />
        ))}
      </ol>
    </section>
  );
}
