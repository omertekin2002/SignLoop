import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { del, put, rm, mkdir, writeFile } = vi.hoisted(() => ({
  del: vi.fn(),
  put: vi.fn(),
  rm: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock("@vercel/blob", () => ({ del, put }));
vi.mock("node:fs/promises", () => ({ default: { rm, mkdir, writeFile } }));

import {
  deleteObject,
  getUploadCleanupKey,
  isDirectUploadAvailable,
  uploadObject,
} from "@/lib/object-storage";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("LOCAL_STORAGE_PATH", "/test-uploads");
  del.mockResolvedValue(undefined);
  rm.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

describe("object deletion cancellation", () => {
  it.each([
    ["blob:pending/file.pdf", "pending/file.pdf"],
    [
      "https://store.public.blob.vercel-storage.com/file.pdf",
      "https://store.public.blob.vercel-storage.com/file.pdf",
    ],
  ])(
    "propagates cancellation to an in-flight Blob delete: %s",
    async (key, blobKey) => {
      const controller = new AbortController();
      del.mockImplementation(
        (_key: string, { abortSignal }: { abortSignal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => reject(abortSignal.reason),
              { once: true },
            );
          }),
      );
      const result = deleteObject(key, controller.signal);
      const rejection = expect(result).rejects.toThrow("deadline reached");
      setTimeout(() => controller.abort(new Error("deadline reached")), 100);
      await vi.advanceTimersByTimeAsync(100);
      await rejection;
      expect(del).toHaveBeenCalledWith(blobKey, {
        abortSignal: expect.any(AbortSignal),
      });
      expect(rm).not.toHaveBeenCalled();
    },
  );

  it("retains the per-object timeout without a caller signal", async () => {
    // Node's native AbortSignal.timeout does not use Vitest's fake timer clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("timed out", "TimeoutError")),
        ms,
      );
      return controller.signal;
    });
    del.mockImplementation(
      (_key: string, { abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal.addEventListener(
            "abort",
            () => reject(abortSignal.reason),
            { once: true },
          );
        }),
    );
    const result = deleteObject("blob:pending/file.pdf");
    const rejection = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(del.mock.calls[0]![1].abortSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
  });

  it.each(["blob:pending/file.pdf", "local/file.pdf"])(
    "does not dispatch already cancelled deletes: %s",
    async (key) => {
      await expect(deleteObject(key, AbortSignal.abort())).rejects.toThrow();
      expect(del).not.toHaveBeenCalled();
      expect(rm).not.toHaveBeenCalled();
    },
  );

  it("removes both the local object and its metadata normally", async () => {
    await deleteObject("local/file.pdf");
    expect(rm.mock.calls).toEqual([
      ["/test-uploads/local/file.pdf", { force: true }],
      ["/test-uploads/local/file.pdf.meta.json", { force: true }],
    ]);
    expect(del).not.toHaveBeenCalled();
  });

  it("does not start a metadata deletion after cancellation during local removal", async () => {
    const controller = new AbortController();
    rm.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 100)),
    );
    const result = deleteObject("local/file.pdf", controller.signal);
    const rejection = expect(result).rejects.toThrow();
    setTimeout(() => controller.abort(), 50);
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(rm).toHaveBeenCalledTimes(1);
  });
});

describe("trial Blob key prefix", () => {
  const PREFIX = "trial-0123abcd";
  const REFUSAL = "BLOB_KEY_PREFIX is not allowed here.";
  const STORE = "https://store.private.blob.vercel-storage.com";
  const bytes = Buffer.from("trial bytes");
  const blobConfigs = [
    ["read-write token", { BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test" }],
    ["store ID", { BLOB_STORE_ID: "store_test" }],
  ] as const;

  /** Everything the module reads, set explicitly so a developer's .env.local cannot leak in. */
  function stubStorageEnv(env: Record<string, string | undefined>) {
    for (const name of [
      "BLOB_READ_WRITE_TOKEN",
      "BLOB_STORE_ID",
      "BLOB_ACCESS",
      "BLOB_KEY_PREFIX",
      "VERCEL_ENV",
    ]) {
      vi.stubEnv(name, env[name]);
    }
  }

  beforeEach(() => {
    put.mockImplementation(async (pathname: string) => ({
      url: `${STORE}/${pathname}`,
    }));
    mkdir.mockResolvedValue(undefined);
    writeFile.mockResolvedValue(undefined);
  });

  describe.each(blobConfigs)("with Blob through a %s", (_name, blob) => {
    it.each(["preview", "development", undefined])(
      "writes new objects and their cleanup keys under the prefix (VERCEL_ENV=%s)",
      async (vercelEnv) => {
        stubStorageEnv({ ...blob, BLOB_KEY_PREFIX: PREFIX, VERCEL_ENV: vercelEnv });

        for (const key of ["uploads/abc", "chat-workspace/def"]) {
          expect(getUploadCleanupKey(`/${key}`)).toBe(`blob:${PREFIX}/${key}`);
          await expect(
            uploadObject(`/${key}`, bytes, "application/pdf"),
          ).resolves.toBe(`${STORE}/${PREFIX}/${key}`);
        }
        expect(put.mock.calls.map(([pathname]) => pathname)).toEqual([
          `${PREFIX}/uploads/abc`,
          `${PREFIX}/chat-workspace/def`,
        ]);
        expect(writeFile).not.toHaveBeenCalled();

        // The recorded cleanup key already names the prefixed pathname, so the outbox deletes it.
        await deleteObject(getUploadCleanupKey("uploads/abc"));
        expect(del).toHaveBeenCalledWith(`${PREFIX}/uploads/abc`, {
          abortSignal: expect.any(AbortSignal),
        });
      },
    );

    it("refuses Blob writes with a prefix in production", async () => {
      stubStorageEnv({ ...blob, BLOB_KEY_PREFIX: PREFIX, VERCEL_ENV: "production" });

      expect(() => getUploadCleanupKey("uploads/abc")).toThrow(REFUSAL);
      await expect(
        uploadObject("uploads/abc", bytes, "application/pdf"),
      ).rejects.toThrow(REFUSAL);
      expect(put).not.toHaveBeenCalled();
    });

    it.each([
      "trial-0123ABCD",
      "trial-0123abc",
      "trial-0123abcde",
      "trial-0123abcg",
      "trial_0123abcd",
      "0123abcd",
      "uploads",
      " ",
      " trial-0123abcd",
      "trial-0123abcd\n",
      "trial-0123abcd/",
      "../trial-0123abcd",
      "trial-0123abcd/../x",
    ])("refuses Blob writes with an invalid prefix: %j", async (prefix) => {
      stubStorageEnv({ ...blob, BLOB_KEY_PREFIX: prefix, VERCEL_ENV: "preview" });

      expect(() => getUploadCleanupKey("uploads/abc")).toThrow(REFUSAL);
      await expect(
        uploadObject("uploads/abc", bytes, "application/pdf"),
      ).rejects.toThrow(REFUSAL);
      expect(put).not.toHaveBeenCalled();
    });

    it.each([undefined, ""])(
      "keeps today's keys and upload call while the prefix is unset (%j)",
      async (prefix) => {
        // Production too: only a set prefix is refused there.
        for (const vercelEnv of ["production", "preview", undefined]) {
          stubStorageEnv({ ...blob, BLOB_KEY_PREFIX: prefix, VERCEL_ENV: vercelEnv });
          expect(getUploadCleanupKey("/uploads//abc")).toBe("blob:uploads/abc");
          await expect(
            uploadObject("/uploads//abc", bytes, "application/pdf"),
          ).resolves.toBe(`${STORE}/uploads/abc`);
        }
        expect(put).toHaveBeenCalledTimes(3);
        for (const call of put.mock.calls) {
          expect(call).toEqual([
            "uploads/abc",
            bytes,
            {
              access: "private",
              addRandomSuffix: false,
              allowOverwrite: false,
              contentType: "application/pdf",
              abortSignal: expect.any(AbortSignal),
            },
          ]);
        }
      },
    );
  });

  it("turns direct uploads off while any prefix is set", () => {
    stubStorageEnv({ BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test" });
    expect(isDirectUploadAvailable()).toBe(true);
    vi.stubEnv("BLOB_KEY_PREFIX", "");
    expect(isDirectUploadAvailable()).toBe(true);

    for (const [prefix, vercelEnv] of [
      [PREFIX, "preview"],
      [PREFIX, undefined],
      // Never throws: a refused prefix still keeps the browser off unprefixed pathnames.
      [PREFIX, "production"],
      ["not-a-trial", "preview"],
    ] as const) {
      stubStorageEnv({
        BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test",
        BLOB_KEY_PREFIX: prefix,
        VERCEL_ENV: vercelEnv,
      });
      expect(isDirectUploadAvailable()).toBe(false);
    }

    stubStorageEnv({ BLOB_STORE_ID: "store_test", BLOB_KEY_PREFIX: PREFIX });
    expect(isDirectUploadAvailable()).toBe(false);
  });

  it.each([
    [PREFIX, "preview"],
    [PREFIX, "production"],
    ["not-a-trial", "preview"],
  ])(
    "leaves local storage unchanged whatever the prefix: %s on %s",
    async (prefix, vercelEnv) => {
      stubStorageEnv({ BLOB_KEY_PREFIX: prefix, VERCEL_ENV: vercelEnv });

      expect(getUploadCleanupKey("/uploads//abc")).toBe("uploads/abc");
      await expect(
        uploadObject("/uploads//abc", bytes, "application/pdf"),
      ).resolves.toBe("uploads/abc");
      expect(mkdir).toHaveBeenCalledWith("/test-uploads/uploads", {
        recursive: true,
      });
      expect(writeFile).toHaveBeenCalledWith(
        "/test-uploads/uploads/abc",
        bytes,
        { flag: "wx", signal: undefined },
      );
      expect(put).not.toHaveBeenCalled();
      expect(isDirectUploadAvailable()).toBe(false);
    },
  );
});
