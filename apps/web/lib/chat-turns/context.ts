import { sql } from "@vercel/postgres";
import type { ChatDocument } from "@/lib/chat-files-shared";
import type { ChatMessage } from "@/lib/chat";
import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { chatToolApprovalSecret } from "@/lib/chat-engine-config";
import {
  chatSystemPrompt,
  loadContextFiles,
  selectContextFiles,
  toEarlierHistoryMessage,
} from "@/lib/chat-context";
import {
  boundCanonicalChatHistory,
  MAX_CHAT_MESSAGES,
} from "@/lib/chat-history-bounds";
import {
  getChatThreadFocusForUser,
  getChatThreadPlanForUser,
  getRecentChatMessagesForThreadForUser,
  type ChatMessageRecord,
} from "@/lib/server-db";
import { turnDownloadsEnabled, turnFilesEnabled, turnPythonEnabled, turnVisualsEnabled } from "@/lib/chat-runs/policy";
import { recordForFiles, type WorkspaceContract } from "@/lib/python-workspace/contracts";
import { workspaceImage } from "@/lib/python-workspace/image";
import { pythonNote } from "@/lib/python-workspace/note";
import { workspaceStore } from "@/lib/python-workspace/store";
import { OUTPUTS_NOTE, withRefs } from "@/lib/turn-files/note";
import { addedPrompt } from "./inbox";
import { isLeaseCurrent } from "./lease";
import { TURN_NOTE } from "./note";
import { TurnFencedError, type TurnInput, type TurnLease, type TurnOwner, type TurnSetup } from "./types";

// What a turn's model calls start from: the instructions, the chat before the question, and the
// question. The chat cannot change while the turn is live, so every segment reads the same.

export type TurnContext = {
  messages: ChatMessage[];
  documents: ChatDocument[];
  setup: TurnSetup;
  /** What the turn depends on because of its files. Recorded on its run already. */
  contracts: WorkspaceContract[];
  /** Versions its owner chose with the question. */
  refs: readonly ChatFileInfo[];
};

/** Settings and models as the request found them; a resumed turn keeps its first segment's. */
export type TurnSettings = Pick<
  TurnSetup,
  "personality" | "primaryModel" | "imageInput" | "images" | "longWorkAsk" | "effortAuto"
> & { codeExecution?: "auto" | "ask" | "off" };

/** Whether an uploaded file or a contract has reached this chat, the question included. */
async function isPrivateThread(owner: TurnOwner): Promise<boolean> {
  const { rowCount } = await sql.query(
    `SELECT 1 FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id
     WHERE t.id=$1 AND t.user_id=$2 AND (
       m.metadata_json->>'contractEvidenceInvalid'='true' OR m.metadata_json ? 'focusContractId'
       OR coalesce(m.metadata_json->'contractEvidence','[]'::jsonb) NOT IN ('[]'::jsonb,'null'::jsonb)
       OR (m.role='user' AND coalesce(m.metadata_json->'files','[]'::jsonb) NOT IN ('[]'::jsonb,'null'::jsonb)))
     UNION ALL SELECT 1 FROM chat_workspace_files f JOIN chat_threads t ON t.id=f.thread_id
       WHERE t.id=$1 AND t.user_id=$2 AND f.private
     UNION ALL SELECT 1 FROM chat_sandbox_sessions s JOIN chat_threads t ON t.id=s.thread_id
       WHERE t.id=$1 AND t.user_id=$2 AND s.private
     LIMIT 1`,
    [owner.threadId, owner.userId],
  );
  return Boolean(rowCount);
}

async function newSetup(
  owner: TurnOwner,
  { codeExecution = "auto", ...settings }: TurnSettings,
): Promise<TurnSetup> {
  const [focus, plan, privateThread] = await Promise.all([
    getChatThreadFocusForUser(owner.userId, owner.threadId),
    getChatThreadPlanForUser(owner.userId, owner.threadId),
    isPrivateThread(owner),
  ]);
  const files = turnFilesEnabled(owner.userId);
  const downloads = turnDownloadsEnabled(owner.userId);
  return {
    ...settings,
    ...(turnPythonEnabled(owner.userId) && codeExecution !== "off"
      ? {
          python: {
            mode: codeExecution,
            note: pythonNote(workspaceImage(), workspaceStore() !== null, files ? OUTPUTS_NOTE : undefined, downloads),
          },
          ...(downloads ? { downloads } : {}),
        }
      : {}),
    ...(files ? { files } : {}),
    ...(turnVisualsEnabled(owner.userId) ? { visuals: true as const } : {}),
    focus: focus?.contract ?? null,
    plan: plan ?? null,
    privateThread,
    approvals: chatToolApprovalSecret() !== null,
  };
}

/** What the owner added or answered while an earlier reply was worked on, before that reply. A
 * question is the assistant's: an address in it must not count as one the owner gave. */
function ownerWords({ turn }: ChatMessageRecord): ChatMessage[] {
  return [
    ...(turn?.questions ?? []).flatMap(({ text, answer }): ChatMessage[] =>
      answer
        ? [
            { role: "assistant", content: text },
            { role: "user", content: answer },
          ]
        : [],
    ),
    ...(turn?.steers ?? []).flatMap((item): ChatMessage[] =>
      item.state === "applied"
        ? [{ role: "user", content: addedPrompt(item.text) }]
        : [],
    ),
  ];
}

export async function loadTurnContext(
  owner: TurnLease,
  turn: { userMessageId: string; input: TurnInput },
  source: { setup: TurnSetup } | { settings: TurnSettings },
): Promise<TurnContext> {
  const [saved, setup] = await Promise.all([
    getRecentChatMessagesForThreadForUser(
      owner.userId,
      owner.threadId,
      MAX_CHAT_MESSAGES,
    ),
    "setup" in source ? source.setup : newSetup(owner, source.settings),
  ]);
  const at = saved?.findIndex((message) => message.id === turn.userMessageId) ?? -1;
  if (!saved || at < 0) throw new Error("The turn's question is missing");
  const earlier = saved.slice(0, at);
  const { text, files: attached, refs = [] } = turn.input;
  const python = Boolean(setup.python);
  // The versions its owner chose come first among the documents, with what they attached.
  const fileIds = [...new Set([...refs, ...attached].map((file) => file.id))];
  const question: ChatMessage = {
    role: "user",
    content: withRefs(text, refs, { python }),
    ...(fileIds.length ? { fileIds } : {}),
  };
  const conversation = [
    ...boundCanonicalChatHistory(
      earlier.flatMap((message) => [
        ...ownerWords(message),
        toEarlierHistoryMessage(message),
      ]),
      question.content.length,
    ),
    question,
  ];
  const contracts = new Map<string, WorkspaceContract>();
  const files = await loadContextFiles({
    userId: owner.userId,
    threadId: owner.threadId,
    conversationMessages: conversation,
    savedMessages: earlier,
    currentFileIds: fileIds,
    beforeLoad: async (ids) => {
      for (const contract of await recordForFiles(owner, ids)) contracts.set(contract.id, contract);
    },
  });
  // A contract deleted meanwhile ended the turn, and what was just loaded may quote it.
  if ((!files || contracts.size) && !(await isLeaseCurrent(owner))) throw new TurnFencedError();
  if (!files) throw new Error("A file of the turn is missing");
  const { documents, images, messages } = selectContextFiles(conversation, [
    ...files.current,
    ...files.earlier,
  ]);
  if (images.length && refs.length)
    messages.at(-1)!.content = withRefs(text, refs, { python, shown: new Set(images.map(({ id }) => id)) });
  return {
    messages: [
      {
        role: "system",
        content: `${chatSystemPrompt(setup.personality)}\n\n${TURN_NOTE}`,
      },
      ...messages,
    ],
    documents,
    setup,
    contracts: [...contracts.values()],
    refs,
  };
}
