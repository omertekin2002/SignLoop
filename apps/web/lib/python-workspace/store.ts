import { createHash, randomUUID } from "node:crypto";
import { FILES } from "./limits";
import { fakeEnabled } from "./switches";
import { signS3Request } from "./sigv4";

// Where workspace files over 64 KiB live: one private Cloudflare R2 bucket that only the server
// reaches. Keys are random and say nothing but the object's size, which lets the totals count objects
// that are still being written or wait to be deleted. Never Vercel Blob.

export type WorkspaceStore = {
  put: (key: string, data: Buffer, signal?: AbortSignal) => Promise<void>;
  /** Null when there is no such object, or it is larger than `limit`: no more than that is read. */
  get: (key: string, signal?: AbortSignal, limit?: number) => Promise<Buffer | null>;
  /** Deleting what is not there is a success. */
  delete: (key: string, signal?: AbortSignal) => Promise<void>;
};

export const objectKey = (size: number) => `ws/${randomUUID()}.${size}`;
/** SQL for the size a key names. */
export const KEY_BYTES = (column: string) =>
  `coalesce(substring(${column} from '[.]([0-9]+)$')::bigint, 0)`;

export type R2Settings = {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export function r2Settings(): R2Settings | null {
  const {
    R2_ACCOUNT_ID: account = "",
    R2_WORKSPACE_BUCKET: bucket = "",
    R2_ACCESS_KEY_ID: accessKeyId = "",
    R2_SECRET_ACCESS_KEY: secretAccessKey = "",
  } = process.env;
  if (
    !/^[0-9a-f]{32}$/.test(account) ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey
  )
    return null;
  return {
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    bucket,
    accessKeyId,
    secretAccessKey,
  };
}

const TIMEOUT_MS = 30_000;

/** A failure says only which request and which status: the service's answer can name the bucket. */
export class StoreError extends Error {
  constructor(method: string, status: number) {
    super(`Workspace store ${method} failed (${status})`);
    this.name = "StoreError";
  }
}

export function r2Store(settings: R2Settings, prefix = ""): WorkspaceStore {
  const send = async (
    method: "GET" | "PUT" | "DELETE",
    key: string,
    signal?: AbortSignal,
    body?: Buffer,
  ) => {
    const { url, headers } = signS3Request({
      method,
      endpoint: settings.endpoint,
      bucket: settings.bucket,
      key: prefix + key,
      region: "auto",
      credentials: settings,
      ...(body ? { body, headers: { "content-type": "application/octet-stream" } } : {}),
    });
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    return fetch(url, {
      method,
      headers,
      redirect: "error",
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
      ...(body ? { body: new Uint8Array(body) } : {}),
    });
  };
  return {
    async put(key, data, signal) {
      const response = await send("PUT", key, signal, data);
      await response.body?.cancel();
      if (!response.ok) throw new StoreError("PUT", response.status);
    },
    async get(key, signal, limit = FILES.fileBytes) {
      const response = await send("GET", key, signal);
      if (response.ok) return readUpTo(response, limit);
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new StoreError("GET", response.status);
    },
    async delete(key, signal) {
      const response = await send("DELETE", key, signal);
      await response.body?.cancel();
      if (!response.ok && response.status !== 404)
        throw new StoreError("DELETE", response.status);
    },
  };
}

async function readUpTo(response: Response, limit: number): Promise<Buffer | null> {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    return null;
  }
  const reader = response.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (let next = await reader?.read(); next && !next.done; next = await reader!.read()) {
    size += next.value.length;
    if (size > limit) {
      await reader!.cancel();
      return null;
    }
    parts.push(next.value);
  }
  return Buffer.concat(parts, size);
}

export function memoryStore(objects = new Map<string, Buffer>()): WorkspaceStore {
  return {
    async put(key, data) {
      objects.set(key, Buffer.from(data));
    },
    async get(key, _signal, limit = FILES.fileBytes) {
      const data = objects.get(key);
      return data && data.length <= limit ? Buffer.from(data) : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

// The fake machine's store, one for every route of a test server.
const shared = globalThis as typeof globalThis & {
  signloopFakeStore?: Map<string, Buffer>;
};
export const fakeObjects = (shared.signloopFakeStore ??= new Map());

/** Null without R2: then nothing but an owner's uploads outlives a machine. */
export function workspaceStore(): WorkspaceStore | null {
  if (fakeEnabled())
    return process.env.SIGNLOOP_SANDBOX_FAKE_STORE === "none" ? null : memoryStore(fakeObjects);
  const settings = r2Settings();
  return settings ? r2Store(settings) : null;
}

export const digestOf = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

/** An object, only if it is exactly what was saved. */
export async function readVerified(
  store: WorkspaceStore,
  key: string,
  expected: { size: number; digest: string },
  signal?: AbortSignal,
): Promise<Buffer | null> {
  const data = await store.get(key, signal, expected.size);
  return data && data.length === expected.size && digestOf(data) === expected.digest
    ? data
    : null;
}
