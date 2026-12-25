import type { DeferrableTool } from "@/lib/chat-turns/deferred";
import { downloadTool, type DownloadTurn } from "@/lib/python-workspace/downloads";
import { pythonTool, type WorkspaceTurn } from "@/lib/python-workspace/tools";
import { shareTool, type SharingTurn } from "@/lib/turn-files/share";

/** SignLoop's tools that can need more time than a request has left: Python, in a turn that has a
 * workspace, sharing its files, which waits for the code that writes them, and fetching files into it. */
export const deferrableTools = (workspace?: WorkspaceTurn, sharing?: SharingTurn, downloads?: DownloadTurn): DeferrableTool[] => [
  ...(workspace ? [pythonTool(workspace)] : []),
  ...(workspace && sharing ? [shareTool(sharing)] : []),
  ...(workspace && downloads ? [downloadTool(downloads)] : []),
];
