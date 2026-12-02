function progressDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
import { describe, expect, it, vi } from "vitest";
import { operationProgressResponse } from "./operation-progress-response";
import {
  postOperation,
  readOperationResponse,
  OperationRequestError,
} from "./operation-progress-client";
import {
  PROGRESS_ACTIVITY_PARAMETER,
  PROGRESS_MEDIA_TYPE,
  isUploadResult,
  isAnalysisOperationResult,
} from "./operation-progress";
import type { ReportAnalysisActivity } from "./analysis-activity";

const deferred = <T>() => progressDeferred<T>();
const req = (accept = PROGRESS_MEDIA_TYPE) =>
  new Request("http://localhost/operation", {
    method: "POST",
    headers: { Accept: accept },
  });
const stage = (stage: string) => ({ type: "stage", stage });
const result = (body: unknown, status = 200, headers = {}) => ({
  type: "result",
  status,
  headers,
  body,
});
const response = (events: unknown[]) =>
  new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
    headers: { "Content-Type": PROGRESS_MEDIA_TYPE },
  });
const success = [
  stage("uploading"),
  stage("extracting"),
  stage("saving"),
  result({ success: true, warning: "Partial text" }),
];

describe("operation progress lifecycle", () => {
  it("retains JSON identity, request identity and headers without opt in (including q=0)", async () => {
    for (const accept of ["application/json", `${PROGRESS_MEDIA_TYPE};q=0`]) {
      const original = req(accept);
      const json = Response.json(
        { error: "quota", quota: { remaining: 0 } },
        { status: 429, headers: { "Retry-After": "20" } },
      );
      const execute = vi.fn(async () => json);
      expect(await operationProgressResponse(original, execute)).toBe(json);
      expect(execute).toHaveBeenCalledWith(original);
    }
  });
  // Next.js passes route handlers a Proxy (proxyNextRequest) that reads each property with the
  // target as receiver and binds methods to it. Node 24's undici cannot use it as a Request input.
  const nextRouteRequest = (request: Request) =>
    new Proxy(request, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  it("accepts the Proxy Next.js wraps route requests in, keeping url, method, headers and body", async () => {
    const form = new FormData();
    form.append("file", new File(["contract text"], "contract.txt", { type: "text/plain" }));
    form.append("title", "Lease");
    const original = new Request("http://localhost/operation?force=true", {
      method: "POST",
      headers: { Accept: PROGRESS_MEDIA_TYPE },
      body: form,
    });
    let received: unknown;
    const response = await operationProgressResponse(
      nextRouteRequest(original),
      async (request, report) => {
        report?.("uploading");
        const body = await request.formData();
        const file = body.get("file");
        received = {
          url: request.url,
          method: request.method,
          accept: request.headers.get("accept"),
          title: body.get("title"),
          file: file instanceof File ? [file.name, await file.text()] : null,
          aborted: request.signal.aborted,
        };
        report?.("extracting");
        report?.("saving");
        return Response.json({ success: true });
      },
    );
    expect(response.headers.get("content-type")).toBe(PROGRESS_MEDIA_TYPE);
    await expect(
      readOperationResponse(response, { validate: isUploadResult }),
    ).resolves.toEqual({ success: true });
    expect(received).toEqual({
      url: "http://localhost/operation?force=true",
      method: "POST",
      accept: PROGRESS_MEDIA_TYPE,
      title: "Lease",
      file: ["contract.txt", "contract text"],
      aborted: false,
    });
  });
  it("aborts the operation's request when the client disconnects", async () => {
    const client = new AbortController();
    const started = deferred<AbortSignal>();
    const original = new Request("http://localhost/operation", {
      method: "POST",
      headers: { Accept: PROGRESS_MEDIA_TYPE },
      signal: client.signal,
    });
    const response = await operationProgressResponse(
      nextRouteRequest(original),
      async (request, report) => {
        report?.("preparing");
        started.resolve(request.signal);
        await new Promise((resolve) =>
          request.signal.addEventListener("abort", resolve, { once: true }),
        );
        return Response.json({ analysisId: "id" });
      },
    );
    expect(response.headers.get("content-type")).toBe(PROGRESS_MEDIA_TYPE);
    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    client.abort();
    expect(signal.aborted).toBe(true);
    await response.text();
  });
  it("returns untouched preflight errors even when opted in", async () => {
    const json = Response.json({ error: "Unauthorized" }, { status: 401 });
    expect(await operationProgressResponse(req(), async () => json)).toBe(json);
  });
  it("delivers stages during pending work and waits for persistence AND release before success", async () => {
    const extract = deferred<void>();
    const persist = deferred<void>();
    const release = deferred<void>();
    const response = await operationProgressResponse(
      req(),
      async (_, report) => {
        report?.("uploading");
        report?.("extracting");
        await extract.promise;
        report?.("saving");
        await persist.promise;
        await release.promise;
        return Response.json({ success: true, warning: "Partial text" });
      },
    );
    const onStage = vi.fn();
    const finished = vi.fn();
    const reading = readOperationResponse(response, {
      onStage,
      validate: isUploadResult,
    }).then(finished);
    await vi.waitFor(() =>
      expect(onStage.mock.calls.flat()).toEqual(["uploading", "extracting"]),
    );
    expect(finished).not.toHaveBeenCalled();
    extract.resolve();
    await vi.waitFor(() => expect(onStage).toHaveBeenLastCalledWith("saving"));
    persist.resolve();
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    release.resolve();
    await reading;
    expect(finished).toHaveBeenCalledWith({
      success: true,
      warning: "Partial text",
    });
  });
  it("cancels underlying work but keeps its cleanup alive until settled, exactly once", async () => {
    const pending = deferred<void>();
    const released = deferred<void>();
    const cleanup = vi.fn();
    let signal!: AbortSignal;
    const response = await operationProgressResponse(
      req(),
      async (request, report) => {
        signal = request.signal;
        try {
          report?.("preparing");
          await pending.promise;
          signal.throwIfAborted();
          return Response.json({ analysisId: "id" });
        } finally {
          cleanup();
          released.resolve();
        }
      },
    );
    const reader = response.body!.getReader();
    await reader.read();
    const canceling = reader.cancel();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(cleanup).not.toHaveBeenCalled();
    pending.resolve();
    await released.promise;
    await canceling;
    expect(cleanup).toHaveBeenCalledOnce();
  });
  it("bounds duplicate stage emissions and emits one terminal error on unexpected failure", async () => {
    const response = await operationProgressResponse(
      req(),
      async (_, report) => {
        for (let i = 0; i < 1000; i++) report?.("uploading");
        throw new Error("private db details");
      },
    );
    const events = (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: "result", status: 500 });
    expect(JSON.stringify(events)).not.toContain("private");
  });
});

describe("operation progress reader", () => {
  it("validates the persisted result and preserves warnings", async () => {
    const onStage = vi.fn();
    expect(
      await readOperationResponse(response(success), {
        onStage,
        validate: isUploadResult,
      }),
    ).toEqual({ success: true, warning: "Partial text" });
    expect(onStage.mock.calls.flat()).toEqual([
      "uploading",
      "extracting",
      "saving",
    ]);
  });
  it.each([400, 401, 404, 409, 422, 429, 500, 503])(
    "reconstructs late %i status, payload and headers",
    async (status) => {
      const body = {
        error: "Useful error",
        reason: "hourly",
        quota: { remaining: 0 },
      };
      await expect(
        readOperationResponse(
          response([
            stage("preparing"),
            result(body, status, { "retry-after": "30" }),
          ]),
          { validate: isAnalysisOperationResult },
        ),
      ).rejects.toMatchObject({
        response: { status, data: body, headers: { "retry-after": "30" } },
      });
    },
  );
  it("retains JSON reused results and preflight errors", async () => {
    expect(
      await readOperationResponse(
        Response.json({
          analysisId: "saved",
          message: "Analysis already exists",
        }),
        { validate: isAnalysisOperationResult },
      ),
    ).toMatchObject({ analysisId: "saved" });
    await expect(
      readOperationResponse(
        Response.json({ error: "Owner missing" }, { status: 404 }),
        { validate: isUploadResult },
      ),
    ).rejects.toMatchObject({ response: { status: 404 } });
  });
  it.each([
    [],
    [stage("uploading")],
    [stage("saving")],
    [stage("uploading"), stage("uploading")],
    [stage("uploading"), stage("analyzing")],
    [{ type: "stage", stage: "made-up" }],
    [result({ success: true })],
    [stage("uploading"), result({ success: true })],
    [...success.slice(0, 3), result({ success: false })],
    [...success.slice(0, 3), result({ success: true }, 200, { bad: 1 })],
    [...success, stage("saving")],
    [{ type: "unknown" }],
  ])(
    "rejects malformed, reordered or unfinished streams %j",
    async (...events) => {
      await expect(
        readOperationResponse(response(events), { validate: isUploadResult }),
      ).rejects.toBeInstanceOf(OperationRequestError);
    },
  );
  it("handles split UTF8 and records without requiring EOF after terminal", async () => {
    const encoded = new TextEncoder().encode(
      success.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    let index = 0;
    const canceled = vi.fn();
    const stream = new ReadableStream({
      pull(controller) {
        if (index < encoded.length)
          controller.enqueue(encoded.slice(index, ++index));
      },
      cancel: canceled,
    });
    expect(
      await readOperationResponse(
        new Response(stream, {
          headers: { "Content-Type": PROGRESS_MEDIA_TYPE },
        }),
        { validate: isUploadResult },
      ),
    ).toMatchObject({ success: true });
    expect(canceled).toHaveBeenCalledOnce();
  });
  it.each([
    "{no json}\n",
    "x".repeat(65_537),
    '{"type":"stage","stage":"uploading"}',
  ])("rejects invalid/oversize/truncated input", async (body) => {
    await expect(
      readOperationResponse(
        new Response(body, {
          headers: { "Content-Type": PROGRESS_MEDIA_TYPE },
        }),
        { validate: isUploadResult },
      ),
    ).rejects.toMatchObject({ response: { status: 502 } });
  });
  it("aborts a pending read without later stage callbacks and cancels its reader once", async () => {
    const abort = new AbortController();
    const canceled = vi.fn();
    const onStage = vi.fn();
    const response = new Response(new ReadableStream({ cancel: canceled }), {
      headers: { "Content-Type": PROGRESS_MEDIA_TYPE },
    });
    const reading = readOperationResponse(response, {
      signal: abort.signal,
      onStage,
      validate: isUploadResult,
    });
    abort.abort(new DOMException("Stopped", "AbortError"));
    await expect(reading).rejects.toMatchObject({ name: "AbortError" });
    expect(canceled).toHaveBeenCalledOnce();
    expect(onStage).not.toHaveBeenCalled();
  });
});

it("stops within a buffered chunk if a stage callback aborts the operation", async () => {
  const abort = new AbortController();
  const onStage = vi.fn(() =>
    abort.abort(new DOMException("Stopped", "AbortError")),
  );
  await expect(
    readOperationResponse(response(success), {
      signal: abort.signal,
      onStage,
      validate: isUploadResult,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(onStage).toHaveBeenCalledExactlyOnceWith("uploading");
});

describe("analysis activity on the progress stream", () => {
  const call = {
    kind: "call",
    id: "contract",
    label: "Reading the contract",
    status: "running",
    model: "gpt-6.2-sol",
    attempt: 1,
  } as const;
  const reasoning = { kind: "reasoning", id: "contract", text: "**Reading fees**" } as const;
  const activityEvent = (activity: unknown) => ({ type: "activity", activity });
  const lines = async (response: Response) =>
    (await response.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; activity?: unknown });

  it("passes activity only to a client that asked for it, and sends it only between the first stage and the result", async () => {
    for (const [accept, wanted] of [
      [PROGRESS_MEDIA_TYPE, false],
      [`${PROGRESS_MEDIA_TYPE}; ${PROGRESS_ACTIVITY_PARAMETER}`, true],
      [`application/json, ${PROGRESS_MEDIA_TYPE};activity=1;q=0.9`, true],
    ] as const) {
      let late: ReportAnalysisActivity | undefined;
      const response = await operationProgressResponse(
        req(accept),
        async (_, report, activity) => {
          late = activity;
          activity?.(call); // Before the first stage: dropped.
          report?.("preparing");
          report?.("analyzing");
          activity?.(call);
          activity?.(reasoning);
          report?.("saving");
          return Response.json({ analysisId: "a1" });
        },
      );
      const events = await lines(response);
      expect(Boolean(late)).toBe(wanted);
      expect(events.map((event) => event.type)).toEqual(
        wanted
          ? ["stage", "stage", "activity", "activity", "stage", "result"]
          : ["stage", "stage", "stage", "result"],
      );
      if (wanted) expect(events.filter((event) => event.activity).map((event) => event.activity)).toEqual([call, reasoning]);
      // After the result the stream is closed: a late report is dropped, not thrown.
      expect(() => late?.(reasoning)).not.toThrow();
    }
  });

  it("hands activity to onActivity in order and still validates the result", async () => {
    const events = [
      stage("preparing"),
      stage("analyzing"),
      activityEvent(call),
      activityEvent(reasoning),
      stage("saving"),
      result({ analysisId: "a1" }),
    ];
    const onActivity = vi.fn();
    expect(
      await readOperationResponse(response(events), {
        onActivity,
        validate: isAnalysisOperationResult,
      }),
    ).toEqual({ analysisId: "a1" });
    expect(onActivity.mock.calls.flat()).toEqual([call, reasoning]);
  });

  it.each([
    ["without onActivity", [stage("preparing"), activityEvent(call)], true],
    ["before the first stage", [activityEvent(call), stage("preparing")], false],
    ["when malformed", [stage("preparing"), activityEvent({ ...call, status: "thinking" })], false],
  ])("treats activity %s as an invalid response", async (_name, events, plain) => {
    await expect(
      readOperationResponse(
        response([...events, stage("analyzing"), stage("saving"), result({ analysisId: "a1" })]),
        {
          ...(plain ? {} : { onActivity: vi.fn() }),
          validate: isAnalysisOperationResult,
        },
      ),
    ).rejects.toMatchObject({ response: { status: 502 } });
  });

  it("reads an activity stream larger than a plain response may be", async () => {
    const text = "x".repeat(10_000);
    const events = [
      stage("preparing"),
      stage("analyzing"),
      activityEvent(call),
      ...Array.from({ length: 20 }, () => activityEvent({ ...reasoning, text })),
      stage("saving"),
      result({ analysisId: "a1" }),
    ];
    const onActivity = vi.fn();
    await expect(
      readOperationResponse(response(events), { onActivity, validate: isAnalysisOperationResult }),
    ).resolves.toEqual({ analysisId: "a1" });
    expect(onActivity).toHaveBeenCalledTimes(21);
  });

  it("asks the server for activity only when the caller follows it", async () => {
    const fetchMock = vi.fn(async () =>
      response([stage("preparing"), stage("analyzing"), stage("saving"), result({ analysisId: "a1" })]),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await postOperation("/contracts/c1/analyze", { validate: isAnalysisOperationResult });
      await postOperation("/contracts/c1/analyze", {
        onActivity: vi.fn(),
        validate: isAnalysisOperationResult,
      });
      expect(
        fetchMock.mock.calls.map(
          (call) => new Headers((call as unknown as [string, RequestInit])[1].headers).get("accept"),
        ),
      ).toEqual([PROGRESS_MEDIA_TYPE, `${PROGRESS_MEDIA_TYPE}; ${PROGRESS_ACTIVITY_PARAMETER}`]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
