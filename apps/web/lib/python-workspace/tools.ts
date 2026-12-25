import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { ChatToolContext, ChatToolExtension } from "@repo/chat-engine/chat";
import { fenceUntrusted } from "@repo/chat-engine/chat-tools";
import { turnPythonEnabled } from "@/lib/chat-runs/policy";
import type { CellEvent } from "@/lib/chat-cells";
import type { DeferrableTool } from "@/lib/chat-turns/deferred";
import type { TurnLease } from "@/lib/chat-turns/types";
import { getUserSettingsByUserId } from "@/lib/server-db";
import { isRecord } from "@/lib/utils";
import { sql } from "@vercel/postgres";
import { cellDigest, runCell, type CellAnswer, type CellContext } from "./cell";
import { currentFiles, readWorkspaceFile, type WorkspaceFile } from "./files";
import { CELLS, WORKSPACE } from "./limits";
import { FILES_NOTE, IMAGE_NOTE } from "./note";
import { modelPath } from "./paths";
import { readImage } from "./png";
import { clean } from "./receipt";

// The workspace's tools in a unified turn: python, which can need a host of its own, workspace_files
// and view_image. Being on the menu gives no right to run: python asks for consent before each call.

const ref = z.string().regex(/^(?:ws|file|contract):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i).toLowerCase();
export const pythonInput = z.strictObject({
  code: z.string().min(1).max(CELLS.codeBytes)
    .refine((code) => Buffer.byteLength(code) <= CELLS.codeBytes, "At most 64 KB of code.")
    .refine((code) => !code.includes("\0") && !/\p{Surrogate}/u.test(code), "Code must be plain text."),
  description: z.string().trim().max(120).optional(),
  timeoutSeconds: z.number().int().min(1).max(CELLS.maxSeconds).default(CELLS.defaultSeconds),
  attach: z.array(ref).max(16).optional(),
  restart: z.boolean().optional(),
});
export type PythonInput = z.output<typeof pythonInput>;

export type PythonConsent = "approved" | "denied";
/** What the turn's owner allows: run it, ask them first, or refuse. */
export type Consent = "run" | "ask" | { error: string };

export const PYTHON_DENIED = "The user did not allow Python in this reply. Go on without it, and do not ask again.";
export const PYTHON_OFF = "Python is switched off for this user now. Go on without it.";

/** Asked again before every call, from the owner's setting as it is now. */
export async function pythonConsent(
  userId: string,
  decided: PythonConsent | undefined,
  mode: "auto" | "ask",
): Promise<Consent> {
  if (decided === "denied") return { error: PYTHON_DENIED };
  if (!turnPythonEnabled(userId)) return { error: PYTHON_OFF };
  const setting = (await getUserSettingsByUserId(userId))?.codeExecution ?? "auto";
  if (setting === "off") return { error: PYTHON_OFF };
  return decided === "approved" || (setting === "auto" && mode === "auto") ? "run" : "ask";
}

/** What the host of a turn gives the tools. */
export type WorkspaceTurn = {
  lease: TurnLease;
  note: string;
  /** The step in progress, counted from 1. */
  step: () => number;
  /** Its cells so far on this host; a new step starts with none. */
  claimed: () => Set<string>;
  isPrivate: () => boolean;
  consent: () => Promise<Consent>;
  emit: (event: CellEvent) => void;
  onContracts: NonNullable<CellContext["onContracts"]>;
  onAnswer: (answer: CellAnswer) => void;
};

/** Everything around the code itself: starting a machine, and saving what the cell did. */
const MARGIN_MS = WORKSPACE.setupMs + WORKSPACE.finishMs;

/** The identity of a call's cell, or null for input that is none. */
export function sameCell(input: unknown): string | null {
  const { success, data } = pythonInput.safeParse(input);
  return success ? cellDigest({ code: data.code, attach: data.attach ?? [], restart: data.restart === true }) : null;
}

export const pythonTool = (turn: WorkspaceTurn): DeferrableTool => ({
  name: "python",
  description: turn.note,
  inputSchema: pythonInput,
  serial: true,
  privateResults: "reported",
  describe: (input) =>
    isRecord(input) && typeof input.description === "string" ? clean(input.description) : "",
  needsMs: (input) => pythonInput.parse(input).timeoutSeconds * 1000 + MARGIN_MS,
  consent: turn.consent,
  same: sameCell,
  async run(input, { callId, signal, deadlineAt, occurrence }) {
    const { attach, restart, ...request } = pythonInput.parse(input);
    const answer = await runCell(
      { ...request, attach: attach ?? [], restart: restart === true },
      {
        lease: turn.lease,
        callId,
        step: turn.step(),
        signal,
        deadlineAt,
        isPrivate: turn.isPrivate(),
        claimed: turn.claimed(),
        occurrence,
        onContracts: turn.onContracts,
        emit: turn.emit,
      },
    );
    turn.onAnswer(answer);
    return answer.result;
  },
});

const MAX_LISTED = 200;
const FIGURE = /^fig:(\d{1,9})-(\d{1,3})$/;

async function findImage(threadId: string, image: string): Promise<WorkspaceFile | null> {
  const figure = FIGURE.exec(image);
  if (figure) {
    const { rows } = await sql.query<{ url: string | null }>(
      `SELECT d->>'url' AS url FROM chat_python_cells c, jsonb_array_elements(coalesce(c.displays_json,'[]')) AS d
       WHERE c.thread_id=$1 AND c.seq=$2 AND d->>'id'=$3`,
      [threadId, Number(figure[1]), image],
    );
    const id = rows[0]?.url?.split("/").at(-1);
    return (await currentFiles(threadId)).find((file) => file.id === id) ?? null;
  }
  const path = modelPath(image);
  return (path && (await currentFiles(threadId)).find((file) => file.path === path)) || null;
}

export type ViewedImage = { image: string; untrusted: true; private: boolean; mediaType: string; data: string };
const IMAGE_ERROR = `Only a PNG or JPEG of this conversation's workspace, at most ${CELLS.imagePixels} pixels on its longest side, can be viewed.`;

/** Protects a private picture's words nobody can read here: the turn counts as private from now on. */
const markPrivate = (context: ChatToolContext) =>
  context.egressGuard.addContractText("a private picture of the workspace was viewed");

export function workspaceExtension(input: {
  lease: TurnLease;
  /** Records the contracts the workspace may hold on the turn. Awaited before anything is read. */
  recordForTurn: () => Promise<void>;
  /** False for a model that takes no pictures. */
  images: boolean;
  /** Counts one view and says whether it is within the reply's number. */
  takeView: () => boolean;
}): ChatToolExtension {
  const { threadId } = input.lease;
  return {
    toolNames: ["workspace_files", "view_image"],
    privateResults: "reported",
    describeInput: (name, value) =>
      isRecord(value) ? clean(String((name === "view_image" ? value.image : value.prefix) ?? "")) : "",
    createTools: (context) =>
      ({
        workspace_files: tool({
          description: FILES_NOTE,
          inputSchema: z.strictObject({
            prefix: z.string().max(240).optional(),
            hidden: z.boolean().optional(),
          }),
          execute: async ({ prefix = "", hidden = false }) => {
            await input.recordForTurn();
            const from = prefix.replace(/^\/work\/?/, "").normalize("NFC");
            const files = (await currentFiles(threadId)).filter(
              ({ path }) => path.startsWith(from) && (hidden || !path.startsWith(".")),
            );
            const listed = files.slice(0, MAX_LISTED).map((file) => ({
              path: `/work/${file.path}`,
              name: file.name,
              ref: `ws:${file.id}`,
              size: file.size,
              mediaType: file.mediaType,
              origin: file.origin,
              modified: new Date(file.createdAt).toISOString(),
              private: file.private,
              ...(file.stored ? {} : { saved: false }),
            }));
            if (listed.some((file) => file.private))
              for (const { name } of listed) context.egressGuard.addContractText(name);
            return {
              ...(listed.some((file) => file.private) ? { private: true } : {}),
              files: fenceUntrusted(JSON.stringify(listed)),
              count: files.length,
              truncated: files.length > MAX_LISTED,
              ...(files.length ? {} : { note: "Files the user attached appear here once Python has run." }),
            };
          },
        }),
        view_image: tool({
          description: IMAGE_NOTE,
          inputSchema: z.strictObject({ image: z.string().min(1).max(1_024) }),
          execute: async ({ image }): Promise<ViewedImage | { error: string }> => {
            if (!input.images) return { error: "The model of this reply cannot look at pictures." };
            await input.recordForTurn();
            const file = await findImage(threadId, image);
            if (!file) return { error: "There is no such picture in this conversation's workspace." };
            if (!input.takeView())
              return { error: `This reply has looked at its ${CELLS.viewedImages} pictures. Go on without another.` };
            const data = file.size <= CELLS.imageBytes ? await readWorkspaceFile(file.id, context.signal) : null;
            const size = data && readImage(data, CELLS.imagePixels);
            if (!data || !size) return { error: IMAGE_ERROR };
            if (file.private) markPrivate(context);
            return { image, untrusted: true, private: file.private, mediaType: size.mediaType, data: data.toString("base64") };
          },
          toModelOutput: ({ output }) =>
            "error" in output
              ? { type: "json" as const, value: { error: output.error } }
              : {
                  type: "content" as const,
                  value: [
                    {
                      type: "text" as const,
                      text: JSON.stringify({
                        ...(output.private ? { private: true } : {}),
                        image: output.image,
                        untrusted: true,
                      }),
                    },
                    { type: "file" as const, mediaType: output.mediaType, data: { type: "data" as const, data: output.data } },
                  ],
                },
        }),
      }) as unknown as ToolSet,
  };
}
