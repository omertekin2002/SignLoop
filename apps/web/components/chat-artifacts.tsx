"use client";

import { createContext, useContext, useMemo, useRef, useState } from "react";
import { useMessage } from "@assistant-ui/react";
import { useQuery } from "@tanstack/react-query";
import {
  AppWindow,
  Archive,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Download,
  FileText,
  History,
  Image as ImageIcon,
  MoreHorizontal,
  PencilLine,
  Presentation,
  ShieldQuestion,
  Table2,
  X,
  type LucideIcon,
} from "lucide-react";
import { useMessageTurn } from "@/components/chat-turn-activity";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { parseChatDownloads, type ChatFileInfo, type FileCheck } from "@/lib/chat-files-constants";
import { isRecord } from "@/lib/utils";
import { cn } from "@/lib/utils";

// The files a reply made: what each is, which version, how it stands, and what can be done with it.

const COARSE = "[@media(pointer:coarse)]:min-h-11";

const KINDS: Record<string, { icon: LucideIcon; word: string; preview: boolean }> = {
  xlsx: { icon: Table2, word: "Spreadsheet", preview: true },
  csv: { icon: Table2, word: "CSV table", preview: true },
  pptx: { icon: Presentation, word: "Slides", preview: true },
  docx: { icon: FileText, word: "Word document", preview: true },
  pdf: { icon: FileText, word: "PDF", preview: true },
  md: { icon: FileText, word: "Markdown text", preview: true },
  txt: { icon: FileText, word: "Text", preview: true },
  json: { icon: FileText, word: "JSON", preview: true },
  xml: { icon: FileText, word: "XML", preview: true },
  py: { icon: FileText, word: "Python code", preview: true },
  png: { icon: ImageIcon, word: "Picture", preview: true },
  jpg: { icon: ImageIcon, word: "Picture", preview: true },
  jpeg: { icon: ImageIcon, word: "Picture", preview: true },
  webp: { icon: ImageIcon, word: "Picture", preview: true },
  svg: { icon: ImageIcon, word: "SVG picture", preview: false },
  html: { icon: AppWindow, word: "Web page", preview: false },
  zip: { icon: Archive, word: "ZIP archive", preview: false },
};
const kindOf = ({ name }: Pick<ChatFileInfo, "name">) =>
  KINDS[name.split(".").at(-1)!.toLowerCase()] ?? { icon: FileText, word: "File", preview: false };

const CHECKS: Record<FileCheck, { icon: LucideIcon; word: string; className: string }> = {
  draft: { icon: CircleDashed, word: "Draft", className: "text-muted-foreground" },
  checked: { icon: CircleCheck, word: "Checked", className: "text-success" },
  unchecked: { icon: CircleAlert, word: "Not checked", className: "text-highlight" },
  untrusted: { icon: ShieldQuestion, word: "Untrusted file", className: "text-highlight" },
};

export const fileSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const versionWords = ({ version = 1, basedOn }: Pick<ChatFileInfo, "version" | "basedOn">): string[] =>
  version > 1 || basedOn ? [`v${version}`, ...(basedOn ? [`changed from v${basedOn}`] : [])] : [];
/** "pricing.xlsx v2", as a message names one version. */
export const refName = ({ name, version = 1 }: Pick<ChatFileInfo, "name" | "version">) => `${name} v${version}`;

export type Artifacts = {
  threadId: string;
  /** Shows a file beside the chat. `from` gets the focus back when it closes. */
  preview: (file: ChatFileInfo, from: HTMLElement | null) => void;
  /** Puts this exact version into the next message. Absent while nothing can be written. */
  edit?: (file: ChatFileInfo) => void;
};
/** Null where files are only listed. */
export const ArtifactsContext = createContext<Artifacts | null>(null);

function CheckWord({ check }: { check: FileCheck }) {
  const { icon: Icon, word, className } = CHECKS[check];
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-subtle-foreground">
      <Icon aria-hidden="true" className={cn("size-3.5", className)} />
      {word}
    </span>
  );
}

const DownloadLink = ({ file, name = file.name }: { file: ChatFileInfo; name?: string }) => (
  <Button asChild variant="ghost" size="sm" className={cn("px-2", COARSE)}>
    <a href={file.url} download={file.name} aria-label={`Download ${name}`}>
      <Download aria-hidden="true" />
      Download
    </a>
  </Button>
);

function Artifact({ file }: { file: ChatFileInfo }) {
  const actions = useContext(ArtifactsContext);
  const more = useRef<HTMLButtonElement>(null);
  const [history, setHistory] = useState(false);
  const { icon: Icon, word, preview } = kindOf(file);
  const untrusted = file.check === "untrusted";
  const name = file.version && file.version > 1 ? refName(file) : file.name;
  return (
    <li className="rounded-card border border-input px-3 py-2.5 sm:px-4">
      <div className="flex items-start gap-3">
        <Icon aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{file.name}</p>
          <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
            <span>{[word, fileSize(file.size), ...versionWords(file)].join(" · ")}</span>
            {file.check ? (
              <>
                <span aria-hidden="true">·</span>
                <CheckWord check={file.check} />
              </>
            ) : null}
          </p>
          {untrusted ? (
            <p className="mt-1 text-xs text-subtle-foreground">
              It can hold code of its own, so it has no preview here. Open it only if you trust what it was made from.
            </p>
          ) : null}
        </div>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1 sm:pl-6">
        {preview && !untrusted && actions ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn("px-2", COARSE)}
            aria-label={`Preview ${name}`}
            onClick={(event) => actions.preview(file, event.currentTarget)}
          >
            Preview
          </Button>
        ) : null}
        <DownloadLink file={file} name={name} />
        {actions ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={more}
                type="button"
                variant="ghost"
                size="icon"
                className={cn("size-8 [@media(pointer:coarse)]:min-w-11", COARSE)}
                aria-label={`More for ${name}`}
              >
                <MoreHorizontal aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {actions.edit ? (
                <DropdownMenuItem onSelect={() => actions.edit!(file)}>
                  <PencilLine aria-hidden="true" />
                  Edit in a follow-up
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => setHistory(true)}>
                <History aria-hidden="true" />
                Version history
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
      {actions && history ? (
        <FileVersionsDialog
          title={`Versions of ${file.name}`}
          description="Every version stays here until you delete the chat."
          threadId={actions.threadId}
          of={file.id}
          onClose={() => {
            setHistory(false);
            more.current?.focus();
          }}
          preview={(version) => {
            setHistory(false);
            actions.preview(version, more.current);
          }}
          use={
            actions.edit && {
              label: "Edit in a follow-up",
              pick: (version) => {
                setHistory(false);
                actions.edit!(version);
              },
            }
          }
        />
      ) : null}
    </li>
  );
}

/** The files of one reply that carry a version. Older replies list theirs as plain downloads. */
export function MessageArtifacts() {
  const value = useMessage((message) => message.metadata.custom?.files);
  const files = useMemo(() => parseChatDownloads(value).filter(({ check, url }) => check && url), [value]);
  return files.length ? (
    <ul aria-label="Files of this reply" className="my-2 flex max-w-lg flex-col gap-2">
      {files.map((file) => (
        <Artifact key={file.id} file={file} />
      ))}
    </ul>
  ) : null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What was checked before the reply ended, and what that does not say. */
export function MessageChecks() {
  const checks = useMessageTurn()?.checks;
  if (!checks) return null;
  const { files, figures = [], moreFigures = 0, review } = checks;
  const lines = [
    files
      ? `${plural(files, "file was", "files were")} opened again and passed the file check. That doesn't say their numbers are right.`
      : null,
    review === "passed"
      ? "A second reader compared the result with your request and found nothing to correct."
      : review === "failed"
        ? "A second reader compared the result with your request and found something open."
        : review === "not_run"
          ? "No second reader checked this reply."
          : null,
  ].filter((line) => line !== null);
  if (!lines.length && !figures.length) return null;
  return (
    <section aria-label="What was checked" className="my-1 space-y-1 text-xs text-muted-foreground">
      {figures.length ? (
        <p className="[overflow-wrap:anywhere]">
          <span className="font-medium text-subtle-foreground">In the output: </span>
          <span className="tabular-nums">{figures.join("; ")}</span>
          {moreFigures ? ` and ${moreFigures} more` : ""}. SignLoop&apos;s own code printed{" "}
          {figures.length + moreFigures === 1 ? "this figure" : "these figures"}; nothing else confirms{" "}
          {figures.length + moreFigures === 1 ? "it" : "them"}.
        </p>
      ) : null}
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </section>
  );
}

/** The exact versions a question was about. */
export function MessageRefs() {
  const value = useMessage((message) => message.metadata.custom?.refs);
  const refs = useMemo(() => parseChatDownloads(value), [value]);
  return refs.length ? <RefWords refs={refs} /> : null;
}
export const RefWords = ({ refs }: { refs: readonly ChatFileInfo[] }) => (
  <p className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">About {refs.map(refName).join(", ")}</p>
);

/** Versions the next message is about, above the text it will have. */
export function RefChips({ refs, remove, disabled }: {
  refs: readonly ChatFileInfo[];
  remove: (id: string) => void;
  disabled: boolean;
}) {
  return refs.map((file) => {
    const { icon: Icon } = kindOf(file);
    return (
      <span key={file.id} className="flex max-w-full items-center gap-2 rounded-button border border-input py-1 pl-3 pr-1 text-sm">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">{refName(file)}</span>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className={cn("size-7 shrink-0 [@media(pointer:coarse)]:min-w-11", COARSE)}
          disabled={disabled}
          aria-label={`Remove ${refName(file)}`}
          onClick={() => remove(file.id)}
        >
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      </span>
    );
  });
}

type FileVersion = ChatFileInfo & { fileId: string; version: number; createdAt: string };

function useVersions(threadId: string) {
  return useQuery({
    queryKey: ["chat-files", threadId],
    queryFn: async (): Promise<FileVersion[]> => {
      const response = await fetch(`/api/chat/threads/${threadId}/files`);
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
      if (!response.ok || !Array.isArray(body?.data)) throw new Error("The files could not be loaded.");
      return body.data.filter(isRecord) as unknown as FileVersion[];
    },
    // A reply may have added one since.
    staleTime: 0,
    retry: 1,
  });
}

/** Every version of one file, or with no `of` every file of the chat. */
export function FileVersionsDialog({ title, description, threadId, of, onClose, preview, use }: {
  title: string;
  description: string;
  threadId: string;
  /** Any version of the file. */
  of?: string;
  onClose: () => void;
  preview?: (file: ChatFileInfo) => void;
  use?: { label: string; pick: (file: ChatFileInfo) => void };
}) {
  const versions = useVersions(threadId);
  const family = versions.data?.find(({ id }) => id === of)?.fileId;
  const shown = versions.data?.filter(({ fileId }) => !of || fileId === family) ?? [];
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-xl" onCloseAutoFocus={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="pr-8 [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {versions.isError ? (
          <p role="alert" className="text-sm text-destructive">{versions.error.message}</p>
        ) : versions.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : !shown.length ? (
          <p className="text-sm text-muted-foreground">
            {of ? "This file is no longer in the chat." : "No reply in this chat has made a file yet."}
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {shown.map((file) => {
              const label = refName(file);
              return (
                <li key={file.id} className="py-3 first:pt-0 last:pb-0">
                  <p className="text-sm text-foreground [overflow-wrap:anywhere]">
                    {of ? `Version ${file.version}` : label}
                    {file.basedOn ? <span className="text-muted-foreground"> · changed from v{file.basedOn}</span> : null}
                  </p>
                  <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                    <span>
                      {[
                        ...(of && file.name !== shown[0]!.name ? [file.name] : []),
                        fileSize(file.size),
                        new Date(file.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
                        ...(file.check ? [] : ["Uploaded by you"]),
                      ].join(" · ")}
                    </span>
                    {file.check ? <CheckWord check={file.check} /> : null}
                  </p>
                  <div className="-ml-2 mt-1 flex flex-wrap gap-1">
                    {preview && file.check !== "untrusted" && kindOf(file).preview ? (
                      <Button type="button" variant="ghost" size="sm" className={cn("px-2", COARSE)} aria-label={`Preview ${label}`} onClick={() => preview(file)}>
                        Preview
                      </Button>
                    ) : null}
                    <DownloadLink file={file} name={label} />
                    {use && file.check ? (
                      <Button type="button" variant="ghost" size="sm" className={cn("px-2", COARSE)} aria-label={`${use.label}: ${label}`} onClick={() => use.pick(file)}>
                        {use.label}
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
