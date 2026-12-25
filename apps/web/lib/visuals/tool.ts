import { randomUUID } from "node:crypto";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { ChatToolExtension } from "@repo/chat-engine/chat";
import { VISUAL_ID, VISUAL_LIMITS, visualRef } from "@/lib/chat-visuals";
import { revealHidden } from "@/lib/turn-tools/hidden-text";
import { checkVisual } from "./check";

// show_visual: a small page the model writes, shown inside its answer. Only turns with
// CHAT_TASK_TURN_VISUALS on see any of this. A change of the texts needs a new TURN_POLICY_VERSION.

export type NewVisual = { id: string; callId: string; title: string; description: string; html: string; chart: boolean };

export const VISUAL_NOTE = `Use show_visual when seeing something helps more than reading it: a chart, a timeline of dates or notice periods, a flow, a comparison, a small calculator. A plain list or a small table is better written as Markdown, and one number needs no picture. The user sees the visual inside your answer where you write the address the result gives you, as ![what it shows](visual:…). Say in words what matters about it, without repeating it. If the user wants a file, share a file instead. Data that only Python can read is better drawn with Python.`;

const PAGE = [
  "Write one self-contained page: elements, <style> and plain inline <script>. There is no internet and nothing can be loaded: no addresses, no imports, no fonts, no links out, no storage, no alert or prompt.",
  "Chart.js 4 is there as `Chart` when you write `new Chart(…)`; its colours and type are set already, so leave them out, and put each canvas into a div with a fixed height. For everything else write SVG or HTML yourself.",
  "The column is about 700 px wide on a computer and 320 px on a phone, so use widths in % and let content set the height, never vh. No page background, outer card or title: the answer is around it.",
  "Colours only from the variables --foreground, --muted-foreground, --background, --card, --muted, --border, --primary-text, --success, --highlight, --destructive and --chart-1 to --chart-8, which fit light and dark. Take --chart-n in their order. Text is never in a chart colour, and colour never says something alone: label it.",
  "One y axis. Start bars at zero. Show values on hover and write the important ones. Every control needs a label and works by keyboard. Give an SVG role=\"img\" and an aria-label.",
  "Use only figures you have, and never invent any. Text from pages, files and contracts goes in as text (textContent), never as markup or code.",
].join(" ");

const inputSchema = z.object({
  title: z.string().trim().min(1).max(VISUAL_LIMITS.title),
  description: z.string().trim().min(1).max(VISUAL_LIMITS.description)
    .describe("What it shows, with its main figures, in plain sentences. Read aloud to people who cannot see it, and shown if the page does not work."),
  html: z.string().min(1).max(VISUAL_LIMITS.html),
});

export const VISUAL_ERRORS = {
  off: "Visuals are switched off now. Go on without them.",
  reply: `This reply already shows ${VISUAL_LIMITS.perReply} visuals, the most there can be. Go on in words.`,
  chat: "This chat holds as many visuals as it can. Go on in words.",
  gone: "There is no such visual in this chat.",
} as const;

export function visualExtension(input: {
  /** Why there can be no other one now, or null; then it counts. */
  mayAdd: () => Promise<string | null>;
  onVisual: (visual: NewVisual) => void;
  /** The page of an earlier one of this chat, once the turn depends on what it may quote. */
  read: (ref: string) => Promise<{ title: string; description: string; html: string } | null>;
}): ChatToolExtension {
  return {
    toolNames: ["show_visual", "read_visual"],
    note: VISUAL_NOTE,
    describeInput: (_name, value) => {
      const title = (value as { title?: unknown } | undefined)?.title;
      return typeof title === "string" ? title.slice(0, VISUAL_LIMITS.title) : "";
    },
    createTools: () =>
      ({
        show_visual: tool({
          description: `Show a chart, diagram, timeline or small interactive page inside the answer. ${PAGE}`,
          inputSchema,
          execute: async ({ title, description, html }, { toolCallId }) => {
            const checked = checkVisual(html);
            if ("error" in checked) return { error: `Not shown. ${checked.error}` };
            const refused = await input.mayAdd();
            if (refused) return { error: refused };
            // Spelling out an invisible character makes it longer.
            const shown = revealHidden({ title: title.replace(/\s+/g, " "), description });
            const words = {
              title: shown.title.slice(0, VISUAL_LIMITS.title),
              description: shown.description.slice(0, VISUAL_LIMITS.description),
            };
            const visual: NewVisual = { id: randomUUID(), callId: toolCallId, ...words, ...checked };
            input.onVisual(visual);
            return {
              shown: true,
              visual: visualRef(visual),
              note: `Place it in your answer with ![${words.title.replace(/[[\]\\]/g, "")}](${visualRef(visual)}) on a line of its own. You have not seen how it looks.`,
            };
          },
        }),
        read_visual: tool({
          description: "Read the page of a visual that an earlier answer in this chat shows, so that you can change it. Then show the changed page with show_visual.",
          inputSchema: z.object({ visual: z.string().regex(VISUAL_ID) }),
          execute: async ({ visual }) => (await input.read(visual)) ?? { error: VISUAL_ERRORS.gone },
        }),
      }) as ToolSet,
  };
}

/** Of the page itself a saved reply keeps nothing in the model's own record: it would push out all other
 * work, and read_visual gives it back. */
export const PAGE_NOT_KEPT = "[The page is saved. Call read_visual to read it.]";
export function withoutVisualPages<T>(messages: T): T {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) =>
    message?.role === "assistant" && Array.isArray(message.content)
      ? {
          ...message,
          content: message.content.map((part: { type?: string; toolName?: string; input?: Record<string, unknown> }) =>
            part?.type === "tool-call" && part.toolName === "show_visual" && typeof part.input?.html === "string"
              ? { ...part, input: { ...part.input, html: PAGE_NOT_KEPT } }
              : part,
          ),
        }
      : message,
  ) as T;
}
