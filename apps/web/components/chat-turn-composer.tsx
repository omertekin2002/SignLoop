"use client";

import { type ReactNode, type RefObject } from "react";
import { ComposerPrimitive, useAssistantRuntime } from "@assistant-ui/react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { ArrowUp, Paperclip, Square } from "lucide-react";
import { ComposerFile } from "@/components/chat-files";
import { AttachFiles } from "@/components/chat-message";
import { ChatPlanCard } from "@/components/chat-plan-card";
import { Button } from "@/components/ui/button";
import { pasteChatFiles } from "@/lib/chat-clipboard";
import type { ChatPlan } from "@/lib/chat-plan";

// The composer of a chat whose messages run as unified turns. There is nothing to choose before
// sending. It stays open while a reply is worked on, so the next message can be written meanwhile.

/** Why the last message, or Stop, did not go through. */
export type ComposerProblem = { message: string; status?: number; code?: string };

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
  /** A reply is worked on or waits: Send gives way to Stop. */
  running: boolean;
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
            // The draft waits for the reply; Enter must not add an empty line to it.
            if (
              running &&
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            )
              event.preventDefault();
          }}
          disabled={disabled}
          placeholder={placeholder}
          submitMode="enter"
          rows={1}
        />
        <div className="mt-2 flex items-center gap-2">
          {user ? (
            <AttachFiles
              accept={accept}
              disabled={disabled}
              className={COARSE}
              add={(file) => runtime.thread.composer.addAttachment(file)}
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
          <span className="flex-1" />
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
      <div className="mx-auto mt-3 max-w-3xl text-center text-caption text-muted-foreground">
        {caption}
        {usageNote ? " · " : null}
        {/* Rendered while empty so the count is announced when it first appears. */}
        <span aria-live="polite">{usageNote}</span>
      </div>
    </ComposerPrimitive.Root>
  );
}
