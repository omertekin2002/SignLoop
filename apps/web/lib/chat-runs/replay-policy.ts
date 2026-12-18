/** A paused reply can move to the background only when every tool it used is one of these: public
 * reads, reads of the question's own files, and the plan. Anything else (contract tools, writes,
 * image generation, file creation) keeps the reply in the quick-reply loop. */
export const ESCALATION_TOOLS: readonly string[] = [
  "search_web",
  "read_url",
  "http_get",
  "read_file",
  "update_plan",
  "find_tools",
];

/** The saved chat cannot resolve a temporary file. */
export const isPromotableTool = (name: unknown) =>
  typeof name === "string" &&
  name !== "read_file" &&
  ESCALATION_TOOLS.includes(name);

export const TEMPORARY_MEDIA =
  /(?:data:(?:(?:image|audio|video)\/|application\/pdf\b)|\]\(\s*blob:)/i;
export const CITATION_MARKER = /\[(\d+)\](?!\()/g;
