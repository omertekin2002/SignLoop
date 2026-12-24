import type { ChatToolContext } from "@repo/chat-engine/chat";
import { createChatSourceCatalog } from "@repo/chat-engine/chat-source-catalog";
import type { WorkspaceContract } from "@/lib/python-workspace/contracts";
import { DOWNLOADS } from "@/lib/python-workspace/download-limits";
import type { DownloadTurn } from "@/lib/python-workspace/downloads";
import { TURN_LIMITS } from "./limits";
import type { TurnSession } from "./segment";
import type { TurnSetup, TurnUsage } from "./types";

// download_to_workspace as one step, or one deferred call, of a turn uses it.

export function downloadsOf(
  session: TurnSession,
  setup: TurnSetup | null,
  use: Pick<DownloadTurn, "isPrivate" | "isApproved" | "sources"> & {
    /** The counters of the step in progress, which its checkpoint will save. */
    usage?: TurnUsage;
    onContracts: (contracts: readonly WorkspaceContract[]) => void;
  },
): DownloadTurn | undefined {
  if (!setup?.python || !setup.downloads) return undefined;
  const { usage: counted, ...rest } = use;
  return {
    ...rest,
    lease: session.lease,
    take: () => {
      const now = counted ?? session.work.usage;
      if ((now.downloads ?? 0) >= DOWNLOADS.perTurn || now.pageReads >= TURN_LIMITS.pageReads)
        return "This reply has used up its downloads. Go on with the files that are there, and say what is missing.";
      const spent = (usage: TurnUsage) => ({ downloads: (usage.downloads ?? 0) + 1, pageReads: usage.pageReads + 1 });
      // Kept outside the step too, before the request is sent: a step that is given up gets nothing back.
      session.work = { ...session.work, usage: { ...session.work.usage, ...spent(session.work.usage) } };
      if (counted) Object.assign(counted, spent(counted));
      return null;
    },
  };
}

/** The numbered sources of a turn between two model calls: what is added goes into its checkpoint. */
export function savedSources(session: TurnSession): ChatToolContext["sources"] {
  const { state } = session.work.checkpoint!;
  const catalog = createChatSourceCatalog(state.webSearch?.sources ?? [], state.readSources);
  return {
    hasRoom: catalog.hasRoom,
    add: (source) => {
      const number = catalog.addSource(source);
      const { checkpoint } = session.work;
      const search = checkpoint!.state.webSearch ?? { query: "", attemptedQueries: [], successfulSearches: 0 };
      session.work = {
        ...session.work,
        checkpoint: {
          ...checkpoint!,
          state: {
            ...checkpoint!.state,
            webSearch: { ...search, sources: [...catalog.sources] },
            readSources: [...catalog.readThisTurn],
          },
        },
      };
      return number;
    },
  };
}
