/**
 * HTTP for the hosted trials (WP6 §3.4, §7.4): a fetch scoped to one trial deployment origin that
 * adds the automation bypass and the owner's session cookie, an NDJSON reader, a run-event follower
 * with a cursor, and the app routes the scenarios call.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { ACCOUNT_DELETION_CONFIRMATION } from "@/lib/account-deletion";
import type { RunEvent, RunSnapshot } from "@/lib/chat-runs/types";
import type { Profile } from "./config";

export class OriginRefused extends Error {}

const StorageState = z.object({
  cookies: z.array(
    z.object({ name: z.string(), value: z.string(), domain: z.string(), path: z.string(), expires: z.number() }).loose(),
  ),
});

/** The Cookie header for `origin` from a Playwright storage state file. */
export function cookieHeader(stateFile: string, origin: string): string | null {
  if (!existsSync(stateFile)) return null;
  const host = new URL(origin).hostname;
  const now = Date.now() / 1000;
  const state = StorageState.parse(JSON.parse(readFileSync(stateFile, "utf8")));
  const cookies = state.cookies.filter((cookie) => {
    const domain = cookie.domain.replace(/^\./, "");
    const matches = cookie.domain.startsWith(".") ? host === domain || host.endsWith(`.${domain}`) : host === domain;
    return matches && (cookie.expires <= 0 || cookie.expires > now);
  });
  return cookies.length ? cookies.map((c) => `${c.name}=${c.value}`).join("; ") : null;
}

export type ScopedFetch = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * A fetch that refuses every origin but `origin` (a trial deployment), adding the automation
 * bypass and, when given, the owner's cookies. Redirects are not followed, so neither header can
 * leave the origin.
 */
export function scopedFetch(origin: string, options: { bypass: string | null; cookies: string | null }): ScopedFetch {
  const base = new URL(origin);
  if (base.protocol !== "https:" || !/\.vercel\.app$/.test(base.hostname) || base.pathname !== "/")
    throw new OriginRefused(`Refusing: ${origin} is not a deployment origin.`);
  return async (path, init = {}) => {
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new OriginRefused(`Refusing: ${url.origin} is not the trial deployment.`);
    const headers = new Headers(init.headers);
    if (options.bypass) headers.set("x-vercel-protection-bypass", options.bypass);
    if (options.cookies) headers.set("cookie", options.cookies);
    return fetch(url, { ...init, headers, redirect: "manual" });
  };
}

/** Reads an NDJSON body line by line (comment lines starting with ':' are skipped). */
export async function* ndjson(response: Response, signal?: AbortSignal): AsyncGenerator<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line && !line.startsWith(":")) yield JSON.parse(line);
      }
    }
    const rest = (buffer + decoder.decode()).trim();
    if (rest && !rest.startsWith(":")) yield JSON.parse(rest);
  } finally {
    reader.releaseLock();
  }
}

export type TaskChoice = 30 | 60 | "short" | "auto";
export type Submission = {
  threadId: string;
  turnId: string;
  text: string;
  task?: TaskChoice;
  taskCompute?: true;
  focusContractId?: string;
  fileIds?: readonly string[];
};

export type SubmitResult = {
  status: number;
  retryAfter: number | null;
  reason: string | null;
  /** The task receipt (`{type: "task"}`), when the turn became a task. */
  run: { id: string; threadId: string; turnId: string; status: string } | null;
  /** Milliseconds from sending to the first event with assistant text (TTFO, client side). */
  firstTextMs: number | null;
  /** The finished short reply's text, when the turn was answered inline. */
  reply: string | null;
  toolNames: string[];
  error: string | null;
};

const Receipt = z.object({ id: z.uuid(), threadId: z.uuid(), turnId: z.string(), status: z.string() });

const Uuid = z.uuid();
const uuidOrNull = (value: unknown) => (Uuid.safeParse(value).success ? (value as string).toLowerCase() : null);

/**
 * The new file's ID from a `POST /api/chat/files` body. The route answers `{ file: ChatFileInfo }`
 * (`app/api/chat/files/route.ts`), as the app's own client reads it (`lib/chat-files-client.ts`);
 * the other shapes are fallbacks only. Anything but a UUID is no ID.
 */
export function uploadedFileId(body: unknown): string | null {
  if (body === null || typeof body !== "object") return null;
  const record = body as { file?: { id?: unknown }; data?: { id?: unknown }; id?: unknown };
  return uuidOrNull(record.file?.id) ?? uuidOrNull(record.data?.id) ?? uuidOrNull(record.id);
}

/** A file a saved message carries (`toPublicChatMessage`: the files settlement published). */
export type PublishedFile = { id: string; name: string; mediaType?: string; size?: number };

/**
 * The answer of one turn and the files it published. A task's settlement saves the user message
 * with the turn's ID and its reply at the next position (`settlement.ts`; only the user message
 * carries `turnId`, `server-db.ts` `appendChatTurnInTransaction`), so the reply is the assistant
 * message right after the user message of the turn. Only a completed run publishes files; drafts
 * stay in the run (`snapshot.files`) and are not downloadable through the thread.
 */
export function turnReply(
  messages: readonly PublicMessage[],
  turnId: string,
): { found: boolean; answer: string; files: PublishedFile[]; reply: PublicMessage | null; replies: number } {
  const ordered = [...messages].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const at = ordered.findIndex((m) => m.role === "user" && m.turnId === turnId);
  // The turn's replies: the assistant messages after its user message, up to the next one.
  const next = at < 0 ? -1 : ordered.findIndex((m, i) => i > at && m.role === "user");
  const following = at < 0 ? [] : ordered.slice(at + 1, next < 0 ? undefined : next);
  const replies = following.filter((m) => m.role === "assistant");
  const reply = following[0]?.role === "assistant" ? following[0] : null;
  const files = (reply?.files ?? []).filter((f): f is PublishedFile => uuidOrNull(f?.id) !== null && typeof f.name === "string");
  return { found: reply !== null, answer: reply?.content ?? "", files, reply, replies: replies.length };
}

/** One owner's view of one trial deployment. */
export class AppClient {
  readonly device = randomUUID();
  constructor(
    readonly origin: string,
    private readonly request: ScopedFetch,
    /** The profile whose deployment this client talks to (P1 for `old`). */
    readonly profile: Profile,
  ) {}

  fetch(path: string, init?: RequestInit) {
    return this.request(path, init);
  }

  async json<T = unknown>(path: string, init?: RequestInit): Promise<{ status: number; body: T | null; headers: Headers }> {
    const response = await this.request(path, init);
    const text = await response.text();
    let body: T | null = null;
    try {
      body = text ? (JSON.parse(text) as T) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body, headers: response.headers };
  }

  usage() {
    return this.json<{ account?: { used: number; resetAt: string }; tasks?: import("@/lib/chat-runs/choice").TaskAccess }>(
      "/api/usage",
      { headers: { "cache-control": "no-store" } },
    );
  }

  async createThread(title = "Trial chat"): Promise<string> {
    const created = await this.json<{ data?: { id?: string }; id?: string }>("/api/chat/threads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    const id = created.body?.data?.id ?? created.body?.id;
    if (created.status >= 300 || !id) throw new Error(`Creating a chat thread answered ${created.status}`);
    return id;
  }

  /** Sends one turn as the composer does (`components/chat-panel.tsx`) and reads its stream. */
  async submit(input: Submission): Promise<SubmitResult> {
    const started = performance.now();
    const response = await this.request("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: input.threadId,
        turnId: input.turnId,
        ...(input.task !== undefined ? { task: input.task } : {}),
        ...(input.taskCompute ? { taskCompute: true } : {}),
        ...(input.focusContractId ? { focusContractId: input.focusContractId } : {}),
        messages: [{ role: "user", content: input.text, ...(input.fileIds?.length ? { fileIds: [...input.fileIds] } : {}) }],
        temporary: false,
        stream: true,
      }),
    });
    const result: SubmitResult = {
      status: response.status,
      retryAfter: Number(response.headers.get("retry-after")) || null,
      reason: null,
      run: null,
      firstTextMs: null,
      reply: null,
      toolNames: [],
      error: null,
    };
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: string; reason?: string } | null;
      result.reason = body?.reason ?? null;
      result.error = body?.error ?? null;
      return result;
    }
    let text = "";
    for await (const raw of ndjson(response)) {
      const event = raw as { type?: string; text?: string; run?: unknown; message?: string; error?: string; toolActivity?: unknown };
      if ((event.type === "delta" || event.type === "revision") && event.text && result.firstTextMs === null)
        result.firstTextMs = performance.now() - started;
      if (event.type === "delta" && event.text) text += event.text;
      if (event.type === "revision" && event.text) text = event.text;
      if (event.type === "task") result.run = Receipt.parse(event.run);
      if (event.type === "error") result.error = event.error ?? "error";
      if (event.type === "done") {
        if (typeof event.message === "string") {
          text = event.message;
          if (result.firstTextMs === null && text) result.firstTextMs = performance.now() - started;
        }
        result.toolNames = toolNames(event.toolActivity);
      }
    }
    result.reply = result.run ? null : text;
    return result;
  }

  snapshot(runId: string) {
    return this.json<{ data?: RunSnapshot } & Partial<RunSnapshot>>(`/api/chat/runs/${runId}`);
  }

  async run(runId: string): Promise<RunSnapshot | null> {
    const { status, body } = await this.snapshot(runId);
    if (status !== 200 || !body) return null;
    return (body.data ?? body) as RunSnapshot;
  }

  /** One events request (the route answers for at most 25 s); `null` for a 404. */
  async eventsOnce(runId: string, after: number, signal?: AbortSignal): Promise<{ events: RunEvent[]; resync: boolean } | null> {
    let response: Response;
    try {
      response = await this.request(`/api/chat/runs/${runId}/events?after=${after}`, { signal });
    } catch (error) {
      if (signal?.aborted) return { events: [], resync: false };
      throw error;
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Run events answered ${response.status}`);
    const events: RunEvent[] = [];
    let resync = false;
    try {
      for await (const raw of ndjson(response, signal)) {
        const event = raw as Partial<RunEvent> & { type?: string };
        if (event.type === "resync") resync = true;
        else if (typeof event.seq === "number") events.push(event as RunEvent);
      }
    } catch (error) {
      // A follower's own time limit ends the read; the events read so far are complete lines.
      if (!signal?.aborted) throw error;
    }
    return { events, resync };
  }

  command(runId: string, expectedVersion: number, action: Record<string, unknown>) {
    return this.json<{ data?: RunSnapshot; error?: string }>(`/api/chat/runs/${runId}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commandId: randomUUID(), expectedVersion, action }),
    });
  }

  thread(threadId: string) {
    return this.json<{ data?: { messages?: PublicMessage[] } }>(`/api/chat/threads/${threadId}`);
  }

  deleteThread(threadId: string) {
    return this.json(`/api/chat/threads/${threadId}`, { method: "DELETE" });
  }

  async download(threadId: string, fileId: string): Promise<{ status: number; bytes: Uint8Array }> {
    const response = await this.request(`/api/chat/threads/${threadId}/files/${fileId}`);
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  async uploadChatFile(
    threadId: string,
    name: string,
    bytes: Uint8Array,
    type = "text/plain",
  ): Promise<{ status: number; id: string | null; body: unknown }> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type }), name);
    const response = await this.request(`/api/chat/files?threadId=${threadId}`, { method: "POST", body: form });
    const body: unknown = await response.json().catch(() => null);
    return { status: response.status, id: response.status === 200 ? uploadedFileId(body) : null, body };
  }

  async exportZip(): Promise<{ status: number; bytes: Uint8Array }> {
    const response = await this.request("/api/account/export");
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  }

  deleteAccount() {
    return this.json("/api/account", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: ACCOUNT_DELETION_CONFIRMATION }),
    });
  }

  async createContract(title: string): Promise<string> {
    const created = await this.json<{ id?: string }>("/api/contracts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title }),
    });
    if (created.status !== 201 || !created.body?.id) throw new Error(`Creating a contract answered ${created.status}`);
    return created.body.id;
  }

  async uploadContract(id: string, name: string, bytes: Uint8Array): Promise<number> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: "text/plain" }), name);
    const response = await this.request(`/api/contracts/${id}/upload`, { method: "POST", body: form });
    await response.arrayBuffer();
    return response.status;
  }

  async analyze(id: string): Promise<number> {
    const response = await this.request(`/api/contracts/${id}/analyze`, { method: "POST" });
    await response.arrayBuffer();
    return response.status;
  }

  contract(id: string) {
    return this.json<Record<string, unknown>>(`/api/contracts/${id}`);
  }

  async screenshot(runId: string, sourceId: string): Promise<{ status: number; bytes: number }> {
    const response = await this.request(`/api/chat/runs/${runId}/sources/${sourceId}/screenshot`);
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
  }
}

export type PublicMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  turnId?: string;
  position?: number;
  toolActivity?: unknown;
  files?: { id?: unknown; name?: unknown; mediaType?: string; size?: number }[];
};

/** Tool names in a saved message's or a reply's tool activity, whatever its exact shape. */
export function toolNames(activity: unknown): string[] {
  const names = new Set<string>();
  const visit = (node: unknown, depth: number) => {
    if (depth > 6 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((item) => visit(item, depth + 1));
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if ((key === "toolName" || key === "tool" || key === "name") && typeof value === "string") names.add(value);
      else visit(value, depth + 1);
    }
  };
  visit(activity, 0);
  return [...names].sort();
}

/** Bearer-authenticated internal routes, with the secret read from a private file at call time. */
export async function internalPost(request: ScopedFetch, path: string, bearer: string, body?: unknown) {
  const response = await request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}

export async function internalGet(request: ScopedFetch, path: string, bearer: string) {
  const response = await request(path, {
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(300_000),
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}
