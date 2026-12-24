"use client";

import { type ReactNode, type RefObject } from "react";
import {
  ComposerPrimitive,
  useAssistantRuntime,
  useComposer,
} from "@assistant-ui/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { ArrowUp, ListPlus, Paperclip, Square } from "lucide-react";
import { ComposerFile } from "@/components/chat-files";
import { AttachFiles } from "@/components/chat-message";
import { ChatPlanCard } from "@/components/chat-plan-card";
import { Button } from "@/components/ui/button";
import { pasteChatFiles } from "@/lib/chat-clipboard";
import type { ChatPlan } from "@/lib/chat-plan";

// The composer of a chat whose messages run as unified turns. Nothing has to be chosen before
// sending; how hard the reply thinks can be. It stays open while a reply is worked on, so the next message can be written meanwhile.

/** Why the last message, or Stop, did not go through. */
export type ComposerProblem = { message: string; status?: number; code?: string };

/** What a message does while a reply is at work or waits: join it, wait its turn, answer its
 * question, or change its plan. */
export type AddMode = "steer" | "queue" | "answer" | "plan";
const ADD_LABELS: Record<AddMode, string> = {
  steer: "Add to this reply",
  queue: "Send after this reply",
  answer: "Send answer",
  plan: "Send what to change",
};
/** The other way, one press away. */
const OTHER: Partial<Record<AddMode, { mode: AddMode; label: string }>> = {
  steer: { mode: "queue", label: "Queue" },
  queue: { mode: "steer", label: "Add now" },
};

const COARSE = "[@media(pointer:coarse)]:min-h-11";

function Problem({ problem }: { problem: ComposerProblem }) {
  return (
    <div
      role="alert"
      className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-card border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-foreground"
    >
      <p className="min-w-0 flex-1 basis-48">{problem.message}</p>
      {problem.status === 401 ? (
        <Button asChild variant="outline" size="sm" className={COARSE}>
          <a href="/sign-in">Sign in</a>
        </Button>
      ) : problem.code === "update" ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={COARSE}
          onClick={() => window.location.reload()}
        >
          Update page
        </Button>
      ) : null}
    </div>
  );
}

export function TurnComposer({
  inputRef,
  accept,
  disabled,
  canSend,
  running,
  adding,
  onAdd,
  review,
  queue,
  effort,
  refs,
  addSaved,
  stopping,
  onStop,
  problem,
  unsaved,
  scope,
  plan,
  placeholder,
  caption,
  usageNote,
}: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  accept: string;
  disabled: boolean;
  canSend: boolean;
  /** A reply is worked on or waits: Stop is offered, and Send adds to it. */
  running: boolean;
  /** What Send does then. Null while the reply can't take anything yet. */
  adding: AddMode | null;
  onAdd: (mode: AddMode) => void;
  /** The reply waits for its owner: what for, and the way there. */
  review: { text: string; open: () => void } | null;
  queue: ReactNode;
  effort: ReactNode;
  /** Versions of files the message is about. */
  refs: ReactNode;
  /** Opens the files of this chat. Null where replies have none to choose from. */
  addSaved: (() => void) | null;
  stopping: boolean;
  onStop: () => void;
  problem: ComposerProblem | null;
  /** Set when the last reply could not be saved; brings back the saved chat. */
  unsaved: (() => Promise<void>) | null;
  scope: ReactNode;
  plan: ChatPlan | null;
  placeholder: string;
  caption: string;
  usageNote: string;
}) {
  const runtime = useAssistantRuntime();
  const { user } = useAuth();
  const text = useComposer((state) => state.text);
  const files = useComposer((state) => state.attachments.length);
  const ready = Boolean(adding && text.trim()) && !disabled;
  // Files are read when a reply starts, so a message with files always waits for the next one.
  const mode = adding === "steer" && files ? "queue" : adding;
  const other = mode && !files ? OTHER[mode] : undefined;
  return (
    <ComposerPrimitive.Root
      className="shrink-0 bg-transparent px-4 pb-2 pt-1 sm:px-6 sm:pb-3 sm:pt-2"
      // Enter submits the form directly, so the same guard sits here as on Send.
      onSubmit={(event) => {
        if (!canSend || running) event.preventDefault();
      }}
    >
      {scope}
      <ChatPlanCard plan={plan} />
      {review ? (
        <div className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-2 text-sm text-foreground">
          <span className="min-w-0 flex-1 basis-40">{review.text}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={COARSE}
            onClick={review.open}
          >
            Review
          </Button>
        </div>
      ) : null}
      {queue}
      {problem ? <Problem problem={problem} /> : null}
      {unsaved ? (
        <div
          role="alert"
          className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-card border border-highlight/40 bg-highlight/[0.06] px-4 py-3 text-sm text-foreground"
        >
          <span className="min-w-0 flex-1 basis-48">
            This response could not be saved. Copy anything important, then
            restore the saved conversation before continuing.
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={COARSE}
            onClick={() => void unsaved().catch(() => {})}
          >
            Restore saved chat
          </Button>
        </div>
      ) : null}
      <div className="mx-auto w-full max-w-3xl rounded-card border border-input bg-card p-2.5 transition-colors focus-within:border-ring sm:p-3">
        <div className="flex flex-wrap gap-2 px-2">
          <ComposerPrimitive.Attachments
            components={{ Attachment: ComposerFile }}
          />
          {refs}
        </div>
        <ComposerPrimitive.Input
          ref={inputRef}
          className="composer-input-no-scrollbar block min-h-16 max-h-[min(30dvh,16rem)] w-full resize-none bg-transparent px-2 py-1 text-base leading-6 text-foreground outline-none placeholder:text-muted-foreground"
          aria-label="Chat message"
          addAttachmentOnPaste={false}
          onPaste={(event) =>
            pasteChatFiles(
              event,
              (file) => runtime.thread.composer.addAttachment(file),
              Boolean(user) && !disabled,
            )
          }
          onKeyDown={(event) => {
            // The library sends nothing while a reply runs, so the message goes its own way.
            if (
              !running ||
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            )
              return;
            event.preventDefault();
            if (ready && mode) onAdd(mode);
          }}
          disabled={disabled}
          placeholder={placeholder}
          submitMode="enter"
          rows={1}
        />
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {user ? (
            <AttachFiles
              accept={accept}
              disabled={disabled}
              className={COARSE}
              add={(file) => runtime.thread.composer.addAttachment(file)}
              other={addSaved && { label: "Add from this chat", open: addSaved }}
            />
          ) : (
            <a
              href="/sign-in"
              className="inline-flex h-9 items-center gap-2 rounded-button px-2 text-xs font-medium text-subtle-foreground hover:bg-muted hover:text-foreground"
            >
              <Paperclip className="size-4" aria-hidden="true" />
              Sign in to attach files
            </a>
          )}
          {effort}
          {/* On the narrowest screens these take a line of their own. */}
          <div className="ml-auto flex items-center gap-2">
            {running && ready && other ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={`px-2 ${COARSE}`}
                onClick={() => onAdd(other.mode)}
              >
                {other.label}
              </Button>
            ) : null}
            {running ? (
              <Button
                type="button"
                variant="secondary"
                size="icon"
                className={`size-9 shrink-0 ${COARSE} [@media(pointer:coarse)]:min-w-11`}
                disabled={stopping}
                onClick={onStop}
              >
                <Square className="size-4 fill-current" aria-hidden="true" />
                <span className="sr-only">
                  {stopping ? "Stopping…" : "Stop"}
                </span>
              </Button>
            ) : null}
            {running ? (
              ready && mode ? (
                <Button
                  type="button"
                  size="icon"
                  title={ADD_LABELS[mode]}
                  className={`size-9 shrink-0 ${COARSE} [@media(pointer:coarse)]:min-w-11 [&_svg]:size-[18px]`}
                  onClick={() => onAdd(mode)}
                >
                  {mode === "queue" ? <ListPlus /> : <ArrowUp />}
                  <span className="sr-only">{ADD_LABELS[mode]}</span>
                </Button>
              ) : null
            ) : (
              <ComposerPrimitive.Send asChild disabled={disabled || !canSend}>
                <Button
                  type="button"
                  size="icon"
                  className={`size-9 shrink-0 ${COARSE} [@media(pointer:coarse)]:min-w-11 [&_svg]:size-[18px]`}
                >
                  <ArrowUp />
                  <span className="sr-only">Send message</span>
                </Button>
              </ComposerPrimitive.Send>
            )}
          </div>
        </div>
      </div>
      <div className="mx-auto mt-3 max-w-3xl text-center text-caption text-muted-foreground">
        {running && files && (mode === "answer" || mode === "plan")
          ? "Your files stay here for your next message."
          : caption}
        {usageNote ? " · " : null}
        {/* Rendered while empty so the count is announced when it first appears. */}
        <span aria-live="polite">{usageNote}</span>
      </div>
    </ComposerPrimitive.Root>
  );
}
