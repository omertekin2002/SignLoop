import { isRecord } from "../utils";
import { readBoundedJson } from "@repo/chat-engine/bounded-response";

export const PRIMARY_MODEL_DISCOVERY_TIMEOUT_MS = 7_500;
export const PRIMARY_MODEL_DISCOVERY_CACHE_TTL_MS = 5 * 60_000;
// Unknown still attempts primary, so remembering it changes no routing. It only stops a slow or
// unsupported /models endpoint from delaying every request, while recovering quickly.
export const PRIMARY_MODEL_DISCOVERY_UNKNOWN_CACHE_TTL_MS = 60_000;

export type PrimaryModelAvailability = "available" | "unavailable" | "unknown";

export type PrimaryModelDiscoveryConfig = Readonly<{
  baseURL: string;
  apiKey?: string;
  model: string;
}>;

export type ModelDiscoveryFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type PrimaryModelDiscoveryOptions = Readonly<{
  fetch?: ModelDiscoveryFetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  cacheTtlMs?: number;
  unknownCacheTtlMs?: number;
  now?: () => number;
}>;

/** One endpoint's advertised model ids, or null when its list could not be read. */
type ModelList = ReadonlySet<string> | null;

type CachedModelList = {
  // Absent until the first check of this endpoint finishes.
  result?: { models: ModelList; expiresAt: number };
  // The check in flight, shared by every caller (and every configured model) that needs it.
  pending?: Promise<void>;
};

// Keyed by endpoint and credential, not model: the text and image models (and concurrent
// requests) read one /models list instead of each fetching it.
const modelListCache = new Map<string, CachedModelList>();

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("The operation was aborted", "AbortError")
  );
}

function modelIds(payload: unknown): string[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return null;

  const ids: string[] = [];
  for (const item of payload.data) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (id) ids.push(id);
  }
  return ids;
}

function availabilityIn(
  models: ModelList,
  model: string,
): PrimaryModelAvailability {
  if (!models) return "unknown";
  return models.has(model) ? "available" : "unavailable";
}

/** Settle with `promise`, or reject as soon as the caller's signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Fetch an endpoint's model list into the cache. The request has its own deadline and is not tied
 * to the caller who started it, so a cancelled request never cancels the check others await.
 * A failure seen after that caller cancelled is not remembered.
 */
async function refreshModelList(
  key: string,
  entry: CachedModelList,
  config: PrimaryModelDiscoveryConfig,
  options: PrimaryModelDiscoveryOptions,
  fetchImplementation: ModelDiscoveryFetch,
  now: number,
): Promise<void> {
  const remember = (models: ModelList) => {
    entry.result = {
      models,
      expiresAt:
        now +
        (models
          ? (options.cacheTtlMs ?? PRIMARY_MODEL_DISCOVERY_CACHE_TTL_MS)
          : (options.unknownCacheTtlMs ??
            PRIMARY_MODEL_DISCOVERY_UNKNOWN_CACHE_TTL_MS)),
    };
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(
      new DOMException("Model discovery timed out", "TimeoutError"),
    );
  }, options.timeoutMs ?? PRIMARY_MODEL_DISCOVERY_TIMEOUT_MS);

  try {
    const response = await fetchImplementation(
      `${config.baseURL.replace(/\/+$/u, "")}/models`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(config.apiKey?.trim()
            ? { Authorization: `Bearer ${config.apiKey.trim()}` }
            : {}),
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      // Release the connection; only the status mattered. Not awaited, so a slow cancel cannot
      // hold the shared check open.
      void response.body?.cancel().catch(() => {});
      remember(null);
      return;
    }
    const ids = modelIds(await readBoundedJson(response, controller.signal));
    remember(ids ? new Set(ids) : null);
  } catch {
    if (!options.signal?.aborted) remember(null);
  } finally {
    clearTimeout(timeout);
    entry.pending = undefined;
    if (!entry.result && modelListCache.get(key) === entry)
      modelListCache.delete(key);
  }
}

/**
 * Advisory OpenAI-compatible /models check. Only a valid successful model list can skip primary;
 * unsupported endpoints, malformed responses, and transient failures all return unknown.
 * Caller cancellation is never cached.
 *
 * Checks of one endpoint share a single request. Once a result expires, callers get it straight
 * away while one background request refreshes it, so a slow /models endpoint delays only the
 * first request that ever needs it.
 */
export async function discoverPrimaryModelAvailability(
  config: PrimaryModelDiscoveryConfig,
  options: PrimaryModelDiscoveryOptions = {},
): Promise<PrimaryModelAvailability> {
  const now = options.now?.() ?? Date.now();
  const key = `${config.baseURL}\u0000${config.apiKey?.trim() ?? ""}`;
  const entry = modelListCache.get(key);
  const cached = entry?.result;
  if (cached && cached.expiresAt > now)
    return availabilityIn(cached.models, config.model);

  if (options.signal?.aborted) throw abortReason(options.signal);
  const fetchImplementation = options.fetch ?? globalThis.fetch;
  if (typeof fetchImplementation !== "function") return "unknown";

  const current = entry ?? {};
  if (!entry) modelListCache.set(key, current);
  current.pending ??= refreshModelList(
    key,
    current,
    config,
    options,
    fetchImplementation,
    now,
  );
  // Stale while revalidating: routing never waits on a refresh of a known result.
  if (cached) return availabilityIn(cached.models, config.model);

  await untilAborted(current.pending, options.signal);
  return availabilityIn(current.result?.models ?? null, config.model);
}

/** Test-only cache reset; production discovery results expire through the normal TTL. */
export function clearPrimaryModelAvailabilityCache(): void {
  modelListCache.clear();
}
