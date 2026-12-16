import type { ModelMessage } from "ai";
import {
  replayedPrivateText,
  replayedPrivatePhrases,
  type ChatMessage,
} from "@repo/chat-engine/chat";
import {
  createContractEgressGuard,
  fenceUntrusted,
} from "@repo/chat-engine/chat-tools";
import {
  compactAgentMessages,
  parseAgentMessages,
} from "@repo/chat-engine/chat-agent-history";
import {
  pairChatDecisionResults,
  validateChatDecisionHistory,
  type ChatDecisionToolResolution,
} from "@repo/chat-engine/chat-decision";
import {
  getChatDocumentsForUser,
  getChatFileForUser,
  getRecentChatMessagesForThreadForUser,
} from "@/lib/server-db";
import { isChatImage, type ChatDocument } from "@/lib/chat-files-constants";
import {
  getActions,
  latestDrafts,
  readSources,
  savedVersions,
} from "./artifacts";
import { clip } from "./text";
import { currentCalendar } from "./calendar/access";
import { verifiedFocus } from "./focus";
import { primarySources } from "./specialists/scope";
import { RunError } from "./store";
import { sessionContext } from "./browser/session";
import type { RunRow, RunAction, RunWork } from "./types";

// A delegation's input is empty and its report holds only owner-listed names, codes, numbers and
// hosts, so it never seeds the guard with page text.
const PUBLIC = new Set([
  "search_web",
  "read_url",
  "http_get",
  "read_source",
  "browse_page",
  "browser_open",
  "browser_act",
  "delegate_research",
]);

/** Re-read live history and re-seed privacy from every private tool, including ones
 * absent from the current step. Compaction need not preserve raw results for this. */
export async function taskContext(run: RunRow) {
  if (run.runtimeVersion === 3 || run.input.calendar) await currentCalendar(run);
  const [messages, uploads, files, sources, actions, selected, focus] =
    await Promise.all([
      getRecentChatMessagesForThreadForUser(run.userId, run.threadId, 12),
      getChatDocumentsForUser(
        run.userId,
        run.threadId,
        run.input.files.map((f) => f.id),
      ),
      latestDrafts(run),
      readSources(run),
      getActions(run),
      savedVersions(
        run.userId,
        run.threadId,
        run.input.files.map((f) => f.id),
      ),
      verifiedFocus(run),
    ]);
  if (!messages) throw new RunError("gone");
  const documents = uploads.filter(
    (file): file is ChatDocument =>
      "text" in file && !isChatImage(file.mediaType),
  );
  if (
    documents.length !== run.input.files.length ||
    selected.length !== documents.length
  )
    throw new RunError("unverified");
  // Text is immutable and available from SQL. Fetch original bytes only at
  // the first decision and verification boundaries, not on every wake.
  if (
    (run.work.next === "decide" && !actions.length) ||
    run.work.next === "verify"
  ) {
    await Promise.all(
      selected
        .filter((file) => file.external)
        .map(async (file) => {
          if (!(await getChatFileForUser(run.userId, run.threadId, file.id)))
            throw new RunError("unverified");
        }),
    );
  }
  const replay: ChatMessage[] = [
    ...messages,
    { role: "assistant", content: "", agentMessages: run.work.history },
  ];
  const names = new Set<string>();
  for (const message of replay)
    for (const exchange of message.agentMessages ?? []) {
      if (!Array.isArray(exchange.content)) continue;
      for (const part of exchange.content)
        if (
          (part.type === "tool-call" || part.type === "tool-result") &&
          !PUBLIC.has(part.toolName)
        )
          names.add(part.toolName);
    }
  const guard = createContractEgressGuard(
    () => replayedPrivateText(replay, names),
    () => replayedPrivatePhrases(replay, names),
  );
  // createTaskResearch protects all selected documents before offering a reader.
  for (const action of actions) {
    if (!PUBLIC.has(action.tool)) {
      guard.addContractText(
        JSON.stringify([action.input, action.result]).replace(
          /\\(?:u[0-9a-fA-F]{4}|.)/g,
          " ",
        ),
      );
    }
  }
  for (const file of files) guard.addPrivatePhrase(file.name);
  // Assistant text based on account data can only be used in a turn that carries
  // its revisions. General tasks get plain conversation context and selected files.
  // Only the current owner instruction may supply invitation content.
  // A run continued from a paused reply replays that reply's steps as its history, so the
  // reply and its question are not earlier discussion.
  const escalated = run.input.escalation?.messageId.toLowerCase();
  const previous = run.input.calendar ? [] : messages
    .filter(
      (m) =>
        !(escalated && (m.id === escalated || m.turnId?.toLowerCase() === run.turnId)) &&
        !m.contractEvidence?.length &&
        !m.pendingApprovals &&
        !m.interrupted &&
        !m.paused,
    )
    .map(({ role, content }) => ({ role, content }))
    .slice(-6);
  for (const m of previous) guard.addContractText(m.content);
  return {
    guard,
    selected,
    focus,
    allDrafts: files,
    documents,
    files: files.filter((f) => !run.work.discardedDrafts?.includes(f.id)),
    sources,
    actions,
    previous,
  };
}
export type TaskContext = Awaited<ReturnType<typeof taskContext>>;

/** Replay is intentionally small. Supply complete windows from the durable
 * ledger for the last batch, including tails that a replay excerpt omits.
 * A reviewer can see the document ranges actually consulted across batches. */
export function evidenceContext(ctx: TaskContext, review = false) {
  const batch = ctx.actions.at(-1)?.batch;
  const latest = ctx.actions.filter(
    (a) => a.batch === batch && a.state === "succeeded",
  );
  // After a delegation, only the pages its report rests on get a full window: one per product,
  // plus the pages a conflict or an open gap leaves to resolve. Its other reads get the
  // per-page share, as earlier reads do.
  const fresh = new Set(
    latest.filter((a) => a.tool !== "delegate_research").map((a) => a.id),
  );
  const primary = new Set(
    ctx.actions
      .filter(
        (a) =>
          a.batch === batch &&
          a.tool === "delegate_research" &&
          (a.state === "succeeded" || a.state === "failed"),
      )
      .flatMap((a) => primarySources(a.receipt)),
  );
  const max = review ? 128_000 : 32_000;
  const perPage = Math.min(
    12_000,
    Math.floor(max / Math.max(ctx.sources.length, 1)),
  );
  const pages = ctx.sources.map(
    (
      {
        id,
        url,
        title,
        status,
        passage,
        actionId,
        browserState,
        browserSession,
        browserLocation,
        browserSteps,
      },
      index,
    ) => {
      const size =
        fresh.has(actionId) || primary.has(id) ? 12_000 : perPage;
      return {
        id,
        number: index + 1,
        url,
        title,
        status,
        browserState,
        // Only a browser session's capture carries these, so other pages read as before.
        ...(browserSession
          ? {
              browserLocation,
              steps: browserSteps?.map((step) => step.label),
            }
          : {}),
        passage: clip(passage, size),
        truncated: passage.length > size,
      };
    },
  );
  const windows = (review ? ctx.actions : latest).filter(
    (a) =>
      a.state === "succeeded" &&
      (a.tool === "read_file" ||
        [
          "calendar_free_busy",
          "draft_invitation",
          "read_contract",
          "get_notes",
          "get_analysis",
          "list_decisions",
          "check_quotes",
        ].includes(a.tool) ||
        a.tool === "read_file_range" ||
        a.tool === "inspect_file" ||
        a.tool === "job_output" ||
        a.tool === "read_source" ||
        (!review && a.tool === "search_web")),
  );
  // Each successful window contains at most 12k characters. A bounded tail
  // covers the largest allowed batch and avoids duplicating repeated windows.
  const distinct = new Map<string, RunAction>();
  for (const a of windows) {
    distinct.delete(a.digest);
    distinct.set(a.digest, a);
  }
  const consulted = [...distinct.values()]
    .slice(-16)
    .map(({ tool, input, result }) => ({ tool, input, result }));
  // The decision prompt lists each browser session's observations and latest menu; a run without
  // session actions gets no key.
  const browser = review ? undefined : sessionContext(ctx.actions);
  return fenceUntrusted(
    JSON.stringify({
      pages,
      ...(browser ? { browser } : {}),
      consulted,
      earlierWindowsOmitted: distinct.size > consulted.length,
    }),
  );
}

export function completeExchange(
  work: RunWork,
  actions: RunAction[],
): ModelMessage[] {
  if (!work.pending || !work.pendingCalls) throw new RunError("invalid");
  const resolutions: ChatDecisionToolResolution[] = actions.map((a) => {
    if (a.state === "denied")
      return { toolCallId: a.callId, approval: { approved: false } };
    if (a.state !== "succeeded" && a.state !== "failed")
      throw new RunError("invalid");
    const text = JSON.stringify(a.result ?? null);
    return {
      toolCallId: a.callId,
      ...(a.effect === "local" || a.effect === "external"
        ? { approval: { approved: true } }
        : {}),
      output: {
        type: "text",
        value:
          text.length > 6000
            ? clip(text, 6000) + "\n[Excerpt. Reopen by source or file ID.]"
            : text,
      },
    };
  });
  const exchange = pairChatDecisionResults(
    {
      decision: { type: "tool-calls", text: "", proposals: work.pendingCalls },
      responseMessages: work.pending,
    },
    resolutions,
  );
  const protectedCalls = new Set(
    work.pendingCalls
      .filter(
        (p) =>
          p.type === "approval-request" ||
          p.type === "denied" ||
          (p.type === "tool-call" && p.approval),
      )
      .map((p) => p.toolCallId),
  );
  const required = work.pendingCalls.map((p) => p.toolCallId);
  // A single group has to fit the engine's entire replay budget. Keep the latest
  // calls paired even after many compactions. A smaller retry can omit reasoning
  // and optional metadata, but must never alter signed inputs or denial parts.
  for (const small of [false, true]) {
    const bounded = exchange.map((m) => {
      if (m.role === "assistant" && Array.isArray(m.content)) {
        const parts = m.content.filter(
          (p) =>
            !small ||
            p.type === "tool-call" ||
            p.type === "tool-approval-request",
        );
        return {
          role: m.role,
          content: parts.map((p) => {
            if (p.type !== "tool-call" || protectedCalls.has(p.toolCallId))
              return p;
            const input = JSON.stringify(p.input ?? null);
            const shorten = small
              ? input.length > 100
              : input.length > 3500 &&
                actions.some(
                  (a) => a.callId === p.toolCallId && a.effect === "draft",
                );
            if (!shorten && !small) return p;
            return {
              type: p.type,
              toolCallId: p.toolCallId,
              toolName: p.toolName,
              input: shorten
                ? { excerpt: clip(input, small ? 60 : 500), stored: true }
                : p.input,
            };
          }),
        };
      }
      if (m.role === "tool")
        return {
          role: m.role,
          content: m.content.map((p) => {
            if (
              p.type !== "tool-result" ||
              p.output.type === "execution-denied"
            )
              return p;
            const text =
              p.output.type === "text"
                ? p.output.value
                : JSON.stringify(p.output);
            const limit = small
              ? Math.min(400, Math.floor(2400 / required.length))
              : 1500;
            if (JSON.stringify(p.output).length <= limit) return p;
            return {
              type: p.type,
              toolCallId: p.toolCallId,
              toolName: p.toolName,
              output: { type: "text", value: clip(text, limit) + " [Excerpt]" },
            };
          }),
        };
      return m;
    });
    const replay = parseAgentMessages(
      compactAgentMessages([...work.history, ...bounded]),
    );
    if (!replay?.length || validateChatDecisionHistory(replay)) continue;
    const last = [...replay].reverse().find((m) => m.role === "assistant");
    const ids =
      last && Array.isArray(last.content)
        ? last.content
            .filter((p) => p.type === "tool-call")
            .map((p) => p.toolCallId)
        : [];
    if (
      required.length === ids.length &&
      required.every((id) => ids.includes(id))
    )
      return replay;
  }
  // Preserve the previous complete checkpoint and the actual ledger when the new
  // exchange cannot be reduced. In particular, never replay an unpaired approval.
  throw new RunError("invalid");
}
