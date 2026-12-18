import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import { documentRange } from "@/lib/chat-document-tools";
import {
  CHAT_FILE_TYPES,
  MAX_CHAT_FILE_TEXT,
  MAX_CHAT_GENERATED_FILE_BYTES,
} from "@/lib/chat-files-constants";
import type { GeneratedChatFile } from "@/lib/chat-file-generation";
import { getChatFileForUser } from "@/lib/server-db";
import { openDraft } from "./artifacts";
import { TASK_LIMITS } from "./budget";
import type { TaskContext } from "./context";
import { digest } from "./store";
import type { Capability, ToolOutcome } from "./task-tools";
import { clip, storableText } from "./text";
import type { FileRef, RunRow } from "./types";

export const FILE_TOOL_NOTE =
  "Use selectedVersions and drafts for file work. fileId stays the same after an edit. expectedVersion is the exact id of the version you read. Inspect first, then read_file_range at the relevant offsets. Use edit_file for a follow-up change. Preserve all unrelated text. PDF and Word exports render the extracted text with simple headings and lists and do not preserve the original layout. Use export_file for a new copy. deliver_file selects private versions for verification and delivery. If omitted, all current drafts except scripts are proposed for delivery. Select scripts only when requested. Never put IDs in a reply.";
const target = z.strictObject({ fileId: z.uuid(), expectedVersion: z.uuid() });
const range = target.extend({
  offset: z.number().int().min(0).max(MAX_CHAT_FILE_TEXT),
  length: z.number().int().min(1).max(12_000).optional(),
});
const edit = target.extend({
  find: z.string().min(1).max(12_000),
  replace: z.string().max(16_000),
  offset: z.number().int().min(0).max(MAX_CHAT_FILE_TEXT).optional(),
});
const formats = ["txt", "md", "docx", "pdf"] as const;
const exportSchema = target.extend({
  format: z.enum(formats),
  name: z.string().trim().min(1).max(160),
});
const delivery = z.strictObject({
  versionIds: z.array(z.uuid()).min(1).max(2),
});
type Target = z.infer<typeof target>;
const refused = (error: string): ToolOutcome => ({
  failed: true,
  output: { error },
  message: error,
});
const stale = () =>
  refused(
    "That version is unavailable or has changed. Inspect the current file before editing.",
  );
const amount = {
  draftRevisions: 1,
  storedBytes: MAX_CHAT_GENERATED_FILE_BYTES,
};

/** No regex, whitespace coercion or implicit rebase. An explicit offset
 * disambiguates repeated text, including overlapping occurrences. */
export function exactEdit(
  original: string,
  change: { find: string; replace: string; offset?: number },
) {
  const { find, replace, offset } = change;
  if (
    !find ||
    find === replace ||
    !storableText(find) ||
    !storableText(replace) ||
    /\p{Cc}/u.test(replace.replace(/[\n\r\t]/g, ""))
  )
    return null;
  const at = offset ?? original.indexOf(find);
  if (
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !original.startsWith(find, at) ||
    (offset === undefined && original.indexOf(find, at + 1) !== -1)
  )
    return null;
  const text =
    original.slice(0, at) + replace + original.slice(at + find.length);
  if (text.length > MAX_CHAT_FILE_TEXT || !text.trim() || !storableText(text))
    return null;
  return { text, offset: at };
}

function outline(text: string) {
  const items: { offset: number; heading: string }[] = [];
  for (const match of text.matchAll(
    /^(?:#{1,6}[\t ]+|(?:section|chapter)[\t ]+|\d{1,3}[.)][\t ]+)[^\n\r]{1,180}/gim,
  )) {
    items.push({ offset: match.index, heading: clip(match[0], 160) });
    if (items.length === 60) break;
  }
  return items;
}

function formatFor(ref: FileRef, compute: boolean) {
  if (compute && ref.mediaType === CHAT_FILE_TYPES.py) return "py";
  if (compute && ref.mediaType === CHAT_FILE_TYPES.js) return "js";
  if (ref.mediaType === "text/plain" && /\.(?:md|markdown)$/i.test(ref.name))
    return "md";
  return formats.find((format) => CHAT_FILE_TYPES[format] === ref.mediaType);
}

/** Only versions selected for this turn and this run's own live drafts are
 * addressable. Unrelated files, private drafts of earlier runs and storage
 * locations are never supplied to the model. */
export async function resolveVersion(
  run: RunRow,
  ctx: TaskContext,
  ref: Target,
  forEdit = false,
) {
  const matches = (file: FileRef) =>
    file.fileId === ref.fileId && file.id === ref.expectedVersion;
  const draft = ctx.files.find(matches);
  if (draft) {
    const opened = await openDraft(run, draft.id);
    if (!opened || opened.digest !== draft.digest) return null;
    return {
      file: draft,
      text: opened.text,
      bytes: opened.data,
      editable: true,
    };
  }
  const selected = ctx.selected.find(matches);
  if (
    !selected ||
    (forEdit &&
      (!selected.latest ||
        ctx.allDrafts.some((file) => file.fileId === selected.fileId)))
  )
    return null;
  const doc = ctx.documents.find((doc) => doc.id === selected.id);
  if (!doc) return null;
  const opened = await getChatFileForUser(
    run.userId,
    run.threadId,
    selected.id,
  );
  if (!opened || digest(opened.data) !== selected.digest) return null;
  const editable =
    selected.generated ||
    (selected.mediaType.startsWith("text/") &&
      Buffer.from(doc.text).equals(opened.data));
  return { file: selected, text: doc.text, bytes: opened.data, editable };
}

/** Receipts, compact history and Workflow events contain no file bodies. */
export function draftOutcome(
  file: GeneratedChatFile,
  prior?: FileRef,
  message = "Saved a provisional file",
): ToolOutcome {
  const fileId = prior?.fileId ?? randomUUID();
  const output = {
    id: file.id,
    fileId,
    name: file.name,
    revision: (prior?.revision ?? 0) + 1,
    size: file.size,
    digest: digest(Buffer.from(file.data, "base64")),
    status: "draft",
  };
  return {
    output,
    drafts: [
      {
        file,
        fileId,
        expectedRevision: prior?.revision,
        expectedVersion: prior?.id,
      },
    ],
    message,
  };
}

export function composeFileTools(
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  tools: Map<string, Capability>,
) {
  if (!ctx.selected.length && !ctx.files.length) return;
  tools.set("inspect_file", {
    effect: "read",
    schema: tool({
      description:
        "Open a selected file or current draft. Return its format, verified digest, size, text length and heading offsets.",
      inputSchema: target,
    }),
    async run(input) {
      const version = await resolveVersion(run, ctx, target.parse(input));
      if (!version) return stale();
      const { id, fileId, revision, name, mediaType, digest, size } =
        version.file;
      return {
        output: {
          id,
          fileId,
          revision,
          name,
          mediaType,
          digest,
          size,
          editable:
            !!formatFor(version.file, !!run.input.compute) &&
            version.editable &&
            (!("latest" in version.file) ||
              (version.file.latest &&
                !ctx.allDrafts.some((f) => f.fileId === fileId))),
          characterCount: version.text.length,
          outline: fenceUntrusted(JSON.stringify(outline(version.text))),
        },
        message: "Checked the file and its section headings",
      };
    },
  });
  tools.set("read_file_range", {
    effect: "read",
    schema: tool({
      description:
        "Read up to 12,000 characters of one exact file version. Use zero-based UTF-16 offset and nextOffset.",
      inputSchema: range,
    }),
    async run(input) {
      const args = range.parse(input);
      const version = await resolveVersion(run, ctx, args);
      if (!version) return stale();
      const { text, ...bounds } = documentRange(
        version.text,
        args.offset,
        args.length,
      );
      ctx.guard.addContractText(text);
      return {
        output: {
          id: version.file.id,
          ...bounds,
          content: fenceUntrusted(text),
        },
        message: "Read the selected file range",
      };
    },
  });
  if (ctx.files.length)
    tools.set("deliver_file", {
      effect: "draft",
      schema: tool({
        description:
          "Choose exactly which current draft version IDs to submit together for checking. Replace any previous selection. Only verified files reach the owner.",
        inputSchema: delivery,
      }),
      async run(input) {
        const { versionIds } = delivery.parse(input);
        if (
          new Set(versionIds).size !== versionIds.length ||
          !versionIds.every((id) => ctx.files.some((file) => file.id === id))
        )
          return stale();
        return {
          output: { versionIds, status: "selected" },
          change: { deliveryIds: versionIds },
          message: "Selected files for final checks",
        };
      },
    });
  if (run.usage.draftRevisions >= TASK_LIMITS.draftRevisions) return;
  tools.set("edit_file", {
    effect: "draft",
    amount,
    schema: tool({
      description:
        "Replace one exact, unique text span in the expected version. For repeated text include its zero-based offset. Use an empty replacement to delete a span. Returns a new immutable draft.",
      inputSchema: edit,
    }),
    async run(input) {
      const args = edit.parse(input);
      const version = await resolveVersion(run, ctx, args, true);
      if (!version) return stale();
      const format = formatFor(version.file, !!run.input.compute);
      if (!format || !version.editable)
        return refused(
          "This original cannot be edited in place. Export the extracted text to a new document first.",
        );
      if (
        ctx.files.length >= 2 &&
        !ctx.files.some((f) => f.fileId === args.fileId)
      )
        return refused(
          "Exclude an unwanted draft before editing another document.",
        );
      const changed = exactEdit(version.text, args);
      if (!changed)
        return refused(
          "The edit was ambiguous, invalid or made no change. Read the exact range and use a precise offset.",
        );
      signal.throwIfAborted();
      const { generateChatFile } = await import("@/lib/chat-file-generation");
      const file = await generateChatFile({
        name: version.file.name,
        format,
        content: changed.text,
        workspaceText: true,
      });
      if (file.text !== changed.text)
        return refused(
          "The renderer could not preserve the rest of this file.",
        );
      return draftOutcome(
        file,
        version.file,
        "Saved an exact edit as a new version",
      );
    },
  });
  tools.set("export_file", {
    effect: "draft",
    amount,
    schema: tool({
      description:
        "Render a selected version's source text as a separate TXT, Markdown, DOCX or PDF draft. This creates a new file. Use a distinct name.",
      inputSchema: exportSchema,
    }),
    async run(input) {
      const args = exportSchema.parse(input);
      if (ctx.files.length >= 2)
        return refused(
          "Exclude an unwanted draft before exporting another document.",
        );
      const version = await resolveVersion(run, ctx, args);
      if (!version) return stale();
      signal.throwIfAborted();
      const { generateChatFile } = await import("@/lib/chat-file-generation");
      const file = await generateChatFile({
        name: args.name,
        format: args.format,
        content: version.text,
        workspaceText: true,
      });
      if ([...ctx.files, ...ctx.selected].some((f) => f.name === file.name))
        return refused("Choose a different filename for this export.");
      return draftOutcome(file, undefined, "Exported a new private draft");
    },
  });
}
