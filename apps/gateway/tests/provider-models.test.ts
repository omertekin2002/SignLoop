import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearPrimaryModelAvailabilityCache,
  discoverPrimaryModelAvailability,
} from "../src/pipeline/provider-models";

const primary = {
  baseURL: "https://primary.example.test/v1",
  apiKey: "primary-secret",
  model: "provider/configured-model",
};

afterEach(() => {
  clearPrimaryModelAvailabilityCache();
});

describe("primary model discovery", () => {
  it("reports an advertised configured model", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer primary-secret",
      );
      return new Response(
        JSON.stringify({ data: [{ id: "provider/configured-model" }] }),
        { status: 200 },
      );
    });

    await expect(
      discoverPrimaryModelAvailability(primary, { fetch: fetchMock }),
    ).resolves.toBe("available");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://primary.example.test/v1/models",
    );
  });

  it("reports definite absence only from a valid successful model list", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: "provider/other" }] }), {
        status: 200,
      }),
    );

    await expect(
      discoverPrimaryModelAvailability(primary, { fetch: fetchMock }),
    ).resolves.toBe("unavailable");
  });

  it("treats unsupported, transient, and malformed discovery as advisory", async () => {
    await expect(
      discoverPrimaryModelAvailability(primary, {
        fetch: async () => new Response("not supported", { status: 404 }),
      }),
    ).resolves.toBe("unknown");
    await expect(
      discoverPrimaryModelAvailability(primary, {
        fetch: async () => {
          throw new Error("temporary network failure");
        },
      }),
    ).resolves.toBe("unknown");
    await expect(
      discoverPrimaryModelAvailability(primary, {
        fetch: async () => new Response("{}", { status: 200 }),
      }),
    ).resolves.toBe("unknown");
  });

  it("caches successful discovery results for the configured TTL", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ id: "provider/configured-model" }] }),
        { status: 200 },
      ),
    );

    await discoverPrimaryModelAvailability(primary, {
      fetch: fetchMock,
      now: () => 1_000,
      cacheTtlMs: 500,
    });
    await discoverPrimaryModelAvailability(primary, {
      fetch: fetchMock,
      now: () => 1_499,
      cacheTtlMs: 500,
    });
    await discoverPrimaryModelAvailability(primary, {
      fetch: fetchMock,
      now: () => 1_500,
      cacheTtlMs: 500,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("briefly remembers unknown availability instead of rechecking on every request", async () => {
    const fetchMock = vi.fn(
      async () => new Response("not supported", { status: 404 }),
    );
    const discoverAt = (now: number) =>
      discoverPrimaryModelAvailability(primary, {
        fetch: fetchMock,
        now: () => now,
        unknownCacheTtlMs: 100,
      });

    await expect(discoverAt(1_000)).resolves.toBe("unknown");
    await expect(discoverAt(1_099)).resolves.toBe("unknown");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(discoverAt(1_100)).resolves.toBe("unknown");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not remember a check the caller cancelled", async () => {
    const controller = new AbortController();
    const reason = new DOMException("request cancelled", "AbortError");
    await expect(
      discoverPrimaryModelAvailability(primary, {
        signal: controller.signal,
        fetch: async () => {
          controller.abort(reason);
          throw reason;
        },
      }),
    ).rejects.toBe(reason);

    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ data: [{ id: primary.model }] }), {
          status: 200,
        }),
    );
    await expect(
      discoverPrimaryModelAvailability(primary, { fetch: fetchMock }),
    ).resolves.toBe("available");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("propagates caller cancellation", async () => {
    const controller = new AbortController();
    const reason = new DOMException("request cancelled", "AbortError");
    controller.abort(reason);

    await expect(
      discoverPrimaryModelAvailability(primary, {
        signal: controller.signal,
        fetch: vi.fn(),
      }),
    ).rejects.toBe(reason);
  });

  it("shares one /models request between models and concurrent callers of an endpoint", async () => {
    let finish!: () => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = () =>
            resolve(
              Response.json({ data: [{ id: primary.model }, { id: "image-model" }] }),
            );
        }),
    );
    const checks = [
      discoverPrimaryModelAvailability(primary, { fetch: fetchMock }),
      discoverPrimaryModelAvailability(
        { ...primary, model: "image-model" },
        { fetch: fetchMock },
      ),
      discoverPrimaryModelAvailability(
        { ...primary, model: "missing-model" },
        { fetch: fetchMock },
      ),
    ];
    finish();
    await expect(Promise.all(checks)).resolves.toEqual([
      "available",
      "available",
      "unavailable",
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();

    // Another credential for the same address is a separate list.
    const otherCredential = discoverPrimaryModelAvailability(
      { ...primary, apiKey: "other-secret" },
      { fetch: fetchMock },
    );
    finish();
    await expect(otherCredential).resolves.toBe("available");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("answers from an expired result while one background request refreshes it", async () => {
    let finish!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: [{ id: primary.model }] }))
      .mockImplementation(
        () => new Promise<Response>((resolve) => (finish = resolve)),
      );
    const discoverAt = (now: number) =>
      discoverPrimaryModelAvailability(primary, {
        fetch: fetchMock,
        now: () => now,
        cacheTtlMs: 100,
      });

    await expect(discoverAt(1_000)).resolves.toBe("available");
    // Expired: the stale answer comes back at once, and only one refresh starts.
    await expect(discoverAt(1_100)).resolves.toBe("available");
    await expect(discoverAt(1_150)).resolves.toBe("available");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    finish(Response.json({ data: [{ id: "provider/other" }] }));
    await vi.waitFor(() =>
      expect(discoverAt(1_160)).resolves.toBe("unavailable"),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a shared check running when the caller who started it cancels", async () => {
    let finish!: () => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = () => resolve(Response.json({ data: [{ id: primary.model }] }));
        }),
    );
    const controller = new AbortController();
    const reason = new DOMException("request cancelled", "AbortError");
    const cancelled = discoverPrimaryModelAvailability(primary, {
      fetch: fetchMock,
      signal: controller.signal,
    });
    const other = discoverPrimaryModelAvailability(primary, { fetch: fetchMock });
    controller.abort(reason);
    await expect(cancelled).rejects.toBe(reason);
    finish();
    await expect(other).resolves.toBe("available");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].signal
        ?.aborted,
    ).toBe(false);
  });
});
