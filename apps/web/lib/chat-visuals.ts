import { isRecord } from "@/lib/utils";

// Visuals of a reply: small pages the model wrote, shown inside the answer in a sealed frame
// (components/chat-visual.tsx). Browser-safe. The page itself is read from the chat, never from here.

export type TurnVisual = {
  id: string;
  callId: string;
  title: string;
  url: string;
};

/** What an answer writes to place one: `![…](visual:3fa85f64)`. */
export const VISUAL_ID = /^visual:[0-9a-f]{8}$/;
export const visualRef = ({ id }: Pick<TurnVisual, "id">) => `visual:${id.slice(0, 8)}`;

/** The body of GET /api/chat/threads/<id>/visuals/<visualId>. */
export type VisualPage = { title: string; description: string; html: string; chart: boolean };

export const VISUAL_LIMITS = {
  /** Characters of one page. */
  html: 100_000,
  title: 120,
  /** What it shows, in words: read aloud, and shown when the page does not work. */
  description: 2_000,
  perReply: 6,
  perChat: 100,
} as const;

const URL = /^\/api\/chat\/threads\/[\da-f-]{36}\/visuals\/[\da-f-]{36}$/;
export function parseTurnVisuals(value: unknown): TurnVisual[] {
  return (Array.isArray(value) ? value : []).flatMap((item): TurnVisual[] =>
    isRecord(item) &&
    typeof item.id === "string" &&
    typeof item.callId === "string" &&
    typeof item.title === "string" &&
    typeof item.url === "string" &&
    URL.test(item.url)
      ? [{ id: item.id, callId: item.callId, title: item.title, url: item.url }]
      : [],
  );
}
