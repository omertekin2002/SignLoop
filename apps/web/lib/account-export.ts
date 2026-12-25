import { ExportArchive } from "@/lib/export-archive";
import { readObject } from "@/lib/object-storage";
import { readWorkspaceFile } from "@/lib/python-workspace/files";
import {
  getChatFileForUser,
  getChatImageForUser,
  getChatRunFileForUser,
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
  type AccountExportCell,
  type AccountExportData,
} from "@/lib/server-db";
import { getVisualForUser } from "@/lib/visuals/store";

export const EXPORT_ROOT = "signloop-export";

/** `signloop-export-<UTC date>.zip`, the download's file name. */
export function exportFileName(exportedAt: Date): string {
  return `${EXPORT_ROOT}-${exportedAt.toISOString().slice(0, 10)}.zip`;
}

/** A chat's cells as one Python file: what ran, in order, each under how it ended. */
export function notebookOf(cells: readonly Pick<AccountExportCell, "cell" | "description" | "status" | "code">[]): string {
  return cells
    .map(({ cell, description, status, code }) => {
      const name = description?.replace(/\s+/g, " ").trim();
      return `# %% Cell ${cell}${name ? `: ${name}` : ""} (${status})\n${code.trimEnd()}\n`;
    })
    .join("\n");
}

function readme(exportedAt: Date, missing: string[], unlinked: string[], hasTurns: boolean, hasQueue: boolean, hasWorkspace: boolean, hasVisuals: boolean): string {
  const lines = [
    "SignLoop data export",
    `Exported: ${exportedAt.toISOString()}`,
    "",
    "contracts.json   Your contracts with their extracted text, uploaded files, your notes",
    "                 (null if you never wrote any) and your decisions on their",
    '                 "Before you sign" items. "revisionOf" is the id of the earlier draft',
    "                 a contract revises (null if it revises none). \"confirmedParty\" is the",
    "                 party you confirmed you are in it (null if you confirmed none).",
    "analyses.json    Every analysis of those contracts, by contractId.",
    "projects.json    Your projects with their reference documents and extracted text.",
    "chats.json       Your saved chats with their messages, files and images. \"plan\" is the",
    "                 checklist the assistant kept for a chat (null if it kept none).",
    "                 \"tasks\" are the background tasks you started in a chat: your request,",
    "                 its requirements, checks, check history, blockers, assumptions and",
    "                 optional ideas, your instructions, progress updates, the changes you",
    "                 approved or declined, the sources it captured and every version of its",
    "                 files. \"published\" is true for a version it delivered to the chat.",
    "                 The others are provisional drafts. \"records\" holds the latest result",
    "                 of each check and \"invalidations\" when and why an earlier result",
    "                 stopped counting. \"blockers\" says what kept a requirement from being",
    "                 met and how to unblock it. \"improvements\" are optional ideas it",
    "                 suggested and did not do.",
    '                 Each action includes the proposed change, your decision and its time',
    '                 when available. An unanswered proposal has a null "approved" value.',
    '                 Matching "fileId" values link revisions across tasks. Each "id" identifies',
    '                 a single immutable version. Its "digest" is the SHA-256 of the download.',
    '                 "jobs" lists isolated runs, test results and capped logs when present.',
    "                 Inspect scripts before running any downloaded code.",
    '                 A source the task read in a browser also has "browserState", what the',
    '                 page showed, and "screenshot", a PNG whose "digest" is its SHA-256.',
    '                 A browser session\'s capture also has "browserSteps", the steps that led',
    '                 to it, and "browserLocation", the address the page showed.',
    "                 Calendar tasks can include private invitation drafts and decisions.",
    ...(hasTurns
      ? [
          '                 "turns" lists the replies a chat worked on: how each ended, when, and at',
          "                 which thinking levels. Their text is in the messages. A reply still in",
          '                 progress has a "path" to live-reply.json with what it had written.',
          '                 "addedMessages" are what you wrote while it worked, "questions" what it',
          '                 asked you and your answers, and "approvals" the exact changes and',
          "                 requests it asked you to approve, with your decision and its time.",
        ]
      : []),
    ...(hasQueue
      ? [
          '                 "queued" has a "path" to queued.json: messages you lined up that had',
          "                 not been sent yet, each with its thinking level (null means Auto).",
        ]
      : []),
    ...(hasWorkspace
      ? [
          '                 "workspace" is a chat\'s Python workspace. "cells" has a "path" to cells.json:',
          "                 the code SignLoop ran, how each cell ended and what it printed. \"notebook\"",
          '                 has the same code as one Python file. "files" lists every version of the',
          "                 files it made or used, and \"archived\" where it is in this archive. A version",
          "                 without it was not kept. Inspect",
          "                 code before running it.",
        ]
      : []),
    "calendar.json    Your connected Google Calendar account and permission, if present.",
    "                 Credentials and sign-in details are excluded.",
    "settings.json    Your model, personality and chat settings (null if you never changed them).",
    "",
    "files/contracts/<contract id>/   Original contract uploads.",
    "files/projects/<project id>/     Original project reference documents.",
    "files/chats/<chat id>/           Files and generated images from saved chats.",
    ...(hasWorkspace
      ? ["files/chats/<chat id>/workspace/   Files of its Python workspace, charts and logs included."]
      : []),
    ...(hasVisuals
      ? ["files/chats/<chat id>/visuals/   Pages that replies showed, as text. Inspect one before running it."]
      : []),
    "files/chats/<chat id>/tasks/<task id>/   Every file version a background task saved.",
    "files/chats/<chat id>/tasks/<task id>/screenshots/   Its browser screenshots, by source id.",
    "",
    'Each "path" in the JSON files points to the file in this archive. Files are exactly as',
    "they were stored. File names were made safe for every system, and repeated names were",
    'numbered, as in "contract (2).pdf".',
  ];
  if (unlinked.length) {
    lines.push("", "Uploaded contract files no longer linked to a contract:", ...unlinked.map((path) => `  ${path}`));
  }
  if (missing.length) {
    lines.push(
      "",
      "These files were deleted or could not be found while the export was made:",
      ...missing.map((path) => `  ${path}`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Group rows by a parent id, dropping the now-implied key. Rows keep their order. */
function groupBy<K extends string, T extends Record<K, string>>(rows: T[], key: K): Map<string, Omit<T, K>[]> {
  const groups = new Map<string, Omit<T, K>[]>();
  for (const { [key]: parent, ...row } of rows) {
    const group = groups.get(parent) ?? [];
    group.push(row);
    groups.set(parent, group);
  }
  return groups;
}

/**
 * Lay out one owner's data as the export ZIP and return it as a stream. JSON documents name each
 * file's archive path; stored objects and chat bytes are read only as the stream reaches them.
 */
export function createAccountExport(input: {
  userId: string;
  data: AccountExportData;
  exportedAt: Date;
  signal?: AbortSignal;
}): ReadableStream<Uint8Array> {
  const { userId, data, exportedAt, signal } = input;
  const archive = new ExportArchive(EXPORT_ROOT);
  const stored = (storageKey: string) => () => readObject(storageKey, signal);

  const filesByContract = new Map<string, unknown[]>();
  const unlinked: string[] = [];
  for (const file of data.contractFiles) {
    const path = file.storageKey
      ? archive.addFile(["files", "contracts", file.contractId ?? "unlinked"], file.fileName, stored(file.storageKey))
      : null;
    if (!file.contractId) {
      if (path) unlinked.push(path);
      continue;
    }
    const files = filesByContract.get(file.contractId) ?? [];
    files.push({
      id: file.id,
      fileName: file.fileName,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      extractionMethod: file.extractionMethod,
      extractionConfidence: file.extractionConfidence,
      uploadedAt: file.createdAt,
      path,
    });
    filesByContract.set(file.contractId, files);
  }

  const notesByContract = new Map(
    data.contractNotes.map(({ contractId, ...notes }) => [contractId, notes]),
  );

  const decisionsByContract = new Map<string, unknown[]>();
  for (const { contractId, ...decision } of data.clarifyDecisions) {
    const decisions = decisionsByContract.get(contractId) ?? [];
    decisions.push(decision);
    decisionsByContract.set(contractId, decisions);
  }

  const documentsByProject = new Map<string, unknown[]>();
  for (const { storageKey, projectId, ...document } of data.contextDocuments) {
    const path = storageKey
      ? archive.addFile(
          ["files", "projects", projectId],
          document.originalFilename || document.title,
          stored(storageKey),
        )
      : null;
    const documents = documentsByProject.get(projectId) ?? [];
    documents.push({ ...document, path });
    documentsByProject.set(projectId, documents);
  }

  const messages = groupBy(data.chatMessages, "threadId");
  const chatFiles = groupBy(data.chatFiles, "threadId");
  const chatImages = groupBy(data.chatImages, "threadId");
  const visuals = groupBy(data.chatVisuals ?? [], "threadId");
  const runs = groupBy(data.chatRuns, "threadId");
  const turns = groupBy(data.chatTurns ?? [], "threadId");
  const queue = groupBy(data.chatQueue ?? [], "threadId");
  const workspaceFiles = groupBy(data.workspaceFiles ?? [], "threadId");
  const cells = groupBy(data.pythonCells ?? [], "threadId");
  const written = (thread: string, name: string, text: () => string) =>
    archive.addFile(["files", "chats", thread, "workspace"], name, async () => Buffer.from(text()));
  const instructions = groupBy(data.chatRunInstructions, "runId");
  const progress = groupBy(data.chatRunProgress, "runId");
  const actions = groupBy(data.chatRunActions, "runId");
  const jobs = groupBy(data.chatRunJobs, "runId");
  const invitations = groupBy(data.calendarDrafts ?? [], "runId");
  const sources = groupBy(data.chatRunSources, "runId");
  const runFiles = groupBy(data.chatRunFiles, "runId");
  const chats = data.chatThreads.map((thread) => ({
    ...thread,
    messages: messages.get(thread.id) ?? [],
    files: (chatFiles.get(thread.id) ?? []).map((file) => ({
      ...file,
      path: archive.addFile(["files", "chats", thread.id], file.filename, async () =>
        (await getChatFileForUser(userId, thread.id, file.id))?.data ?? null,
      ),
    })),
    images: (chatImages.get(thread.id) ?? []).map((image) => ({
      ...image,
      // Chat images are the PNGs that image generation returned.
      path: archive.addFile(["files", "chats", thread.id], `${image.id}.png`, () =>
        getChatImageForUser(userId, thread.id, image.id),
      ),
    })),
    ...(visuals.has(thread.id)
      ? {
          visuals: visuals.get(thread.id)!.map(({ id, title, description, createdAt }) => ({
            title,
            description,
            createdAt,
            // The page as the model wrote it. As text, so that opening it runs nothing.
            path: archive.addFile(["files", "chats", thread.id, "visuals"], `${title}.html.txt`, async () => {
              const page = await getVisualForUser(userId, thread.id, id);
              return page && Buffer.from(page.html);
            }),
          })),
        }
      : {}),
    ...(turns.has(thread.id)
      ? {
          turns: turns.get(thread.id)!.map(({ liveReply, ...turn }) => ({
            ...turn,
            ...(liveReply
              ? {
                  path: archive.addFile(
                    ["files", "chats", thread.id],
                    "live-reply.json",
                    async () => Buffer.from(JSON.stringify(liveReply, null, 2)),
                  ),
                }
              : {}),
          })),
        }
      : {}),
    ...(queue.has(thread.id)
      ? {
          queued: {
            path: archive.addFile(["files", "chats", thread.id], "queued.json", async () =>
              Buffer.from(JSON.stringify(queue.get(thread.id), null, 2)),
            ),
          },
        }
      : {}),
    ...(cells.has(thread.id) || workspaceFiles.has(thread.id)
      ? {
          workspace: {
            ...(cells.has(thread.id)
              ? {
                  cells: { path: written(thread.id, "cells.json", () => JSON.stringify(cells.get(thread.id), null, 2)) },
                  notebook: { path: written(thread.id, "notebook.py", () => notebookOf(cells.get(thread.id)!)) },
                }
              : {}),
            files: (workspaceFiles.get(thread.id) ?? []).map(({ id, saved, source, sourceName, ...file }) => ({
              ...file,
              // Its content is a stranger's, not the owner's or SignLoop's.
              ...(source ? { source, sourceName, fromOutside: true } : {}),
              ...(saved
                ? {
                    archived: archive.addFile(
                      ["files", "chats", thread.id, "workspace", ...file.path.split("/").slice(0, -1)],
                      file.path.split("/").at(-1)!,
                      () => readWorkspaceFile(id, signal),
                    ),
                  }
                : {}),
            })),
          },
        }
      : {}),
    tasks: (runs.get(thread.id) ?? []).map(({ requestText, requestFiles, ...run }) => ({
      ...run,
      request: { text: requestText, files: requestFiles },
      instructions: instructions.get(run.id) ?? [],
      progress: progress.get(run.id) ?? [],
      actions: actions.get(run.id) ?? [],
      ...(invitations.has(run.id) ? { invitations: invitations.get(run.id) } : {}),
      ...(jobs.has(run.id) ? { jobs: jobs.get(run.id) } : {}),
      sources: (sources.get(run.id) ?? []).map(({ screenshot, ...source }) =>
        screenshot
          ? {
              ...source,
              screenshot: {
                ...screenshot,
                // Archived only when the bytes still match the digest listed beside them.
                path: archive.addFile(
                  ["files", "chats", thread.id, "tasks", run.id, "screenshots"],
                  `${source.id}.png`,
                  async () => {
                    const shot = await getChatRunScreenshotForUser(userId, run.id, source.id, thread.id);
                    return shot?.digest === screenshot.digest && isVerifiedChatRunScreenshot(shot.data, shot.digest)
                      ? shot.data
                      : null;
                  },
                ),
              },
            }
          : source,
      ),
      files: (runFiles.get(run.id) ?? []).map((file) => ({
        ...file,
        path: archive.addFile(["files", "chats", thread.id, "tasks", run.id], file.filename, () =>
          getChatRunFileForUser(userId, thread.id, run.id, file.id),
        ),
      })),
    })),
  }));

  return archive.stream({
    modifiedAt: exportedAt,
    documents: {
      "contracts.json": data.contracts.map(({ textContent, ...contract }) => ({
        ...contract,
        text: textContent,
        files: filesByContract.get(contract.id) ?? [],
        notes: notesByContract.get(contract.id) ?? null,
        decisions: decisionsByContract.get(contract.id) ?? [],
      })),
      "analyses.json": data.analyses,
      "projects.json": data.projects.map((project) => ({
        ...project,
        contextDocuments: documentsByProject.get(project.id) ?? [],
      })),
      "chats.json": chats,
      ...(data.calendarConnection ? { "calendar.json": data.calendarConnection } : {}),
      "settings.json": data.settings,
    },
    readme: (missing) => readme(exportedAt, missing, unlinked, Boolean(data.chatTurns?.length), Boolean(data.chatQueue?.length), Boolean(data.pythonCells?.length || data.workspaceFiles?.length), Boolean(data.chatVisuals?.length)),
  });
}
