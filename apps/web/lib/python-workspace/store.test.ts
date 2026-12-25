import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { digestOf, KEY_BYTES, memoryStore, objectKey, r2Settings, r2Store, readVerified, StoreError, workspaceStore } from "./store";

const settings = {
  endpoint: "https://account.example.test",
  bucket: "bucket",
  accessKeyId: "id",
  secretAccessKey: "secret-value",
};
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("sends signed requests to one bucket, and says nothing of it when one fails", async () => {
  const fetched = vi.fn<typeof fetch>(async () => new Response("bucket name in an error", { status: 403 }));
  vi.stubGlobal("fetch", fetched);
  const store = r2Store(settings);
  for (const call of [() => store.put("ws/a.1", Buffer.from("x")), () => store.get("ws/a.1"), () => store.delete("ws/a.1")])
    await expect(call()).rejects.toMatchObject({ name: "StoreError", message: expect.stringMatching(/^Workspace store \w+ failed \(403\)$/) });
  expect(fetched.mock.calls.map(([url, init]) => [url, init!.method])).toEqual(
    ["PUT", "GET", "DELETE"].map((method) => ["https://account.example.test/bucket/ws/a.1", method]),
  );
  expect(JSON.stringify(fetched.mock.calls)).not.toContain("secret-value");
  fetched.mockImplementation(async () => new Response(null, { status: 404 }));
  expect(await store.get("ws/a.1")).toBeNull();
  await store.delete("ws/a.1");
  expect(new StoreError("GET", 500).message).toBe("Workspace store GET failed (500)");
});

it("gives out an object only when it is exactly what was saved", async () => {
  const store = memoryStore();
  const data = Buffer.from("right");
  const expected = { size: data.length, digest: digestOf(data) };
  await store.put("a", data);
  expect(await readVerified(store, "a", expected)).toEqual(data);
  await store.put("a", Buffer.from("wrong"));
  expect(await readVerified(store, "a", expected)).toBeNull();
  await store.put("a", Buffer.from("right and more"));
  expect(await readVerified(store, "a", expected)).toBeNull();
  expect(await readVerified(store, "b", expected)).toBeNull();
});

it("names an object by nothing but its size", () => {
  const key = objectKey(1234);
  expect(key).toMatch(/^ws\/[0-9a-f-]{36}\.1234$/);
  expect(KEY_BYTES("k")).toContain("substring(k");
});

it("is off unless every setting is there and well formed", () => {
  const good = { R2_ACCOUNT_ID: "a".repeat(32), R2_WORKSPACE_BUCKET: "one-bucket", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "secret" };
  for (const [name, value] of Object.entries(good)) vi.stubEnv(name, value);
  vi.stubEnv("SIGNLOOP_SANDBOX_FAKE", "");
  expect(r2Settings()).toMatchObject({ endpoint: `https://${"a".repeat(32)}.r2.cloudflarestorage.com`, bucket: "one-bucket" });
  for (const [name, bad] of [["R2_ACCOUNT_ID", "evil.test/"], ["R2_WORKSPACE_BUCKET", "../other"], ["R2_ACCESS_KEY_ID", ""], ["R2_SECRET_ACCESS_KEY", ""]] as const) {
    vi.stubEnv(name, bad);
    expect(workspaceStore(), name).toBeNull();
    vi.stubEnv(name, good[name]);
  }
});

// The one test that leaves this computer. It needs the bucket's own limited key in the environment:
//   SIGNLOOP_LIVE_R2=1 bunx vitest run lib/python-workspace/store.test.ts
// eslint-disable-next-line turbo/no-undeclared-env-vars -- CLI opt-in only, never part of a Turbo task.
it.runIf(process.env.SIGNLOOP_LIVE_R2 === "1")(
  "takes synthetic bytes to the real bucket and back, and leaves nothing there",
  async () => {
    const live = r2Settings();
    if (!live) throw new Error("Set the workspace bucket's four R2 variables.");
    const store = r2Store(live, `test-${randomUUID()}/`);
    const data = randomBytes(200_000);
    const key = objectKey(data.length);
    try {
      await store.put(key, data);
      expect(await readVerified(store, key, { size: data.length, digest: digestOf(data) })).toEqual(data);
      expect(await readVerified(store, key, { size: data.length, digest: "0".repeat(64) })).toBeNull();
    } finally {
      await store.delete(key);
    }
    expect(await store.get(key)).toBeNull();
    // A wrong key opens nothing.
    await expect(r2Store({ ...live, secretAccessKey: "wrong" }).get(key)).rejects.toBeInstanceOf(StoreError);
  },
  60_000,
);
