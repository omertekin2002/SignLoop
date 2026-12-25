import type { DeferrableTool } from "@/lib/chat-turns/deferred";
import { pythonTool, type WorkspaceTurn } from "@/lib/python-workspace/tools";

/** SignLoop's tools that can need more time than a request has left: Python, in a turn that has a
 * workspace. */
export const deferrableTools = (workspace?: WorkspaceTurn): DeferrableTool[] =>
  workspace ? [pythonTool(workspace)] : [];
