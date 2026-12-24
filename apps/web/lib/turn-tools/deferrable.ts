import type { DeferrableTool } from "@/lib/chat-turns/deferred";

/** SignLoop's tools that can need more time than a request has left. None does yet: the Python
 * workspace of plan phase 8 is the first. */
export const deferrableTools = (): DeferrableTool[] => [];
