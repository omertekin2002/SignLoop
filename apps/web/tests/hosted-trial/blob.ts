/**
 * The existing private Blob store, confined to the trial prefix (WP6 §3.3, F3, F7). The store
 * token comes from a mode-600 file; `list`, `head` and `del` refuse any path outside
 * `/<prefix>/` (`guards.blobPathAllowed`) before a request is made.
 */
import { BlobNotFoundError, del, head, list } from "@vercel/blob";
import { checkBlobPath, type Refusal } from "@/evals/hosted/guards";
import type { SecretStore } from "./secrets";

export class BlobRefused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.message);
  }
}

export class TrialBlob {
  constructor(
    private readonly secrets: SecretStore,
    readonly prefix: string,
  ) {}

  /** The driver's gate for every Blob path (the message of WP6 §6.6). */
  guard(pathOrUrl: string): Refusal | null {
    return checkBlobPath(pathOrUrl, this.prefix);
  }

  private allow(pathOrUrl: string) {
    const refusal = this.guard(pathOrUrl);
    if (refusal) throw new BlobRefused(refusal);
  }

  private get token() {
    return this.secrets.read("blob-token");
  }

  /** Every object under `<prefix>/`. */
  async listAll(): Promise<{ url: string; pathname: string; size: number }[]> {
    this.allow(this.prefix);
    const found: { url: string; pathname: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: `${this.prefix}/`, cursor, limit: 1000, token: this.token });
      for (const blob of page.blobs) {
        // Defence in depth: the service filtered by prefix; refuse anything else it returned.
        this.allow(blob.pathname);
        found.push({ url: blob.url, pathname: blob.pathname, size: blob.size });
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return found;
  }

  /** `head` with the token: the object's size, or null when it does not exist. */
  async head(url: string): Promise<{ size: number } | null> {
    this.allow(url);
    try {
      const found = await head(url, { token: this.token });
      return { size: found.size };
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }

  async delete(urls: readonly string[]) {
    for (const url of urls) this.allow(url);
    if (urls.length) await del([...urls], { token: this.token });
  }

  /** An unauthenticated GET of a private object: anything but 2xx passes (F7). */
  async anonymousStatus(url: string): Promise<number> {
    this.allow(url);
    const response = await fetch(url, { redirect: "manual" });
    await response.arrayBuffer().catch(() => undefined);
    return response.status;
  }
}
