import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, routeMocks, signIn, useModel as scriptModel } from "./test-route";
import { resetWorkflow, runWorkflow, startedFor } from "./test-background";
import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("./limits", async (original) => {
  const limits = await original<typeof import("./limits")>();
  return { ...limits, NOTICE: { ...limits.NOTICE, graceMs: 60, sendMs: 500 } };
});
import { POST } from "@/app/api/chat/route";
import * as pushRoute from "@/app/api/chat/push/route";
import { POST as seenRoute } from "@/app/api/chat/threads/[id]/seen/route";
import { GET as activityRoute } from "@/app/api/chat/threads/activity/route";
import { deleteAccountForUser, getAccountExportForUser, listChatThreadsByUserId } from "../server-db";
import { recoverTurns } from "./dispatch";
import { NOTICE } from "./limits";
import { notifyOwner, sendDueNotices } from "./notices";
import { chatRequest, readLines, runOf, turnRowOf } from "./test-host";
import { analysedContract, ask, finish, inOrder, live, notesCall, ownerSuite, queue, send, threadOf } from "./test-owner";
import type { TurnOwner } from "./types";

// Notifications about a turn, and what the chat list says about it, on the real routes and engine. The
// push services are a stand-in for `fetch`; nothing leaves this computer.

/** A browser that can read what it is sent. */
function browser(host = "fcm.googleapis.com") {
  const pair = createECDH("prime256v1");
  pair.generateKeys();
  const auth = randomBytes(16);
  const endpoint = `https://${host}/push/${randomUUID()}`;
  return {
    endpoint,
    subscription: { endpoint, expirationTime: null, keys: { p256dh: pair.getPublicKey("base64url"), auth: auth.toString("base64url") } },
    read(body: Buffer) {
      const salt = body.subarray(0, 16);
      const sender = body.subarray(21, 86);
      const derive = (secret: Buffer, with_: Buffer, info: Buffer, size: number) => Buffer.from(hkdfSync("sha256", secret, with_, info, size));
      const secret = derive(pair.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pair.getPublicKey(), sender]), 32);
      const open = createDecipheriv("aes-128-gcm", derive(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
      open.setAuthTag(body.subarray(-16));
      const text = Buffer.concat([open.update(body.subarray(86, -16)), open.final()]);
      return JSON.parse(text.subarray(0, -1).toString()) as { body: string; tag: string; url: string };
    },
  };
}
type Browser = ReturnType<typeof browser>;
const pushRequest = (method: string, body: unknown) =>
  new Request("http://localhost/api/chat/push", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

database("notifications", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const { owner } = ownerSuite();
  let service: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
  beforeEach(() => {
    resetWorkflow();
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    vi.stubEnv("CHAT_TASK_TURN_PUSH", "1");
    vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    vi.stubEnv("WEB_PUSH_SUBJECT", "mailto:push@example.com");
    service = vi.fn(async () => new Response(null, { status: 201 }));
    vi.stubGlobal("fetch", service);
  });
  /** Subscribes browsers of whoever is signed in. */
  async function subscribed(...hosts: string[]) {
    const browsers = (hosts.length ? hosts : ["fcm.googleapis.com"]).map(browser);
    for (const { subscription } of browsers) expect((await pushRoute.POST(pushRequest("POST", subscription))).status).toBe(200);
    // Between the subscription and the first news.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return browsers;
  }
  const received = ({ endpoint, read }: Browser) =>
    service.mock.calls.filter(([url]) => url === endpoint).map(([, init]) => read(Buffer.from(init.body as Uint8Array)));
  /** The page shows this reply as it ended or, with `requests`, waiting for an answer to them. */
  const see = (o: TurnOwner, runId: string, requests?: string[], threadId = o.threadId) =>
    seenRoute(new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify(requests ? { runId, showing: "requests", requests } : { runId, showing: "reply" }),
    }), { params: Promise.resolve({ id: threadId }) });
  const activity = async () => ((await (await activityRoute()).json()) as { data: { threads: { id: string }[]; busy: boolean } }).data;
  const subscriptions = async (userId: string) =>
    (await db().query("SELECT endpoint FROM push_subscriptions WHERE user_id=$1 ORDER BY created_at", [userId])).rows.map(({ endpoint }) => endpoint);
  const areOn = async (userId: string) => (await getAccountExportForUser(userId)).settings?.notify;

  it("tells every browser once that a reply is ready, with no word of the chat", async () => {
    const o = await owner();
    const [phone, laptop] = await subscribed("fcm.googleapis.com", "web.push.apple.com");
    inOrder([{ text: "The secret fee is 40." }]);
    const { id, lines } = await ask(o, "What is the secret fee?");
    // The reply was complete before anything was sent about it.
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect(service).not.toHaveBeenCalled();
    await afterwards();
    const notice = { body: "Your reply is ready", tag: o.threadId, url: `/dashboard?thread=${o.threadId}&reply=${id}` };
    expect(received(phone!)).toEqual([notice]);
    expect(received(laptop!)).toEqual([notice]);
    // Sweeps that come later, or together, find nothing left to tell.
    await db().query("UPDATE chat_runs SET completed_at=completed_at-interval '1 minute' WHERE id=$1", [id]);
    await Promise.all([sendDueNotices(8, () => true), sendDueNotices(8, () => true), recoverTurns()]);
    expect(service).toHaveBeenCalledTimes(2);
  });

  it("names the chat only when its owner allowed that", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    await db().query("UPDATE user_settings SET notify_titles=true WHERE user_id=$1", [o.userId]);
    await db().query("UPDATE chat_threads SET title=$2 WHERE id=$1", [o.threadId, `Lease\u202e of\n${"x".repeat(100)}`]);
    inOrder([{ text: "Done." }]);
    await ask(o, "Hi");
    await afterwards();
    const { body } = received(phone!)[0]!;
    expect(body).toMatch(/^Your reply is ready: Lease of x+…$/);
    expect(body.length).toBeLessThan(110);
  });

  it("tells once about each new question and approval, and nothing for one that is answered", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    const { id: contractId } = await analysedContract(o.userId);
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Monthly or yearly?", options: [], blocking: true } }] },
      { calls: [notesCall(contractId)] },
      { text: "Saved." },
    ]);
    const { id } = await ask(o, "Note the billing question");
    await afterwards();
    expect(received(phone!).map(({ body }) => body)).toEqual(["SignLoop has a question for you"]);
    await db().query("UPDATE chat_runs SET frozen_at=frozen_at-interval '1 minute' WHERE id=$1", [id]);
    await sendDueNotices(8, () => true);
    expect(service).toHaveBeenCalledTimes(1);

    const { questions } = await live(o, id);
    await finish(await send(id, { type: "answer", questionId: questions[0]!.id, text: "Monthly" }));
    await afterwards();
    expect(received(phone!).map(({ body }) => body).slice(1)).toEqual(["Waiting for your approval"]);
    // Pressed later, its link opens a chat where the question is settled and cannot be answered again.
    expect(received(phone!)[0]!.url).toBe(`/dashboard?thread=${o.threadId}&reply=${id}`);
    expect((await live(o, id)).questions[0]).toMatchObject({ answer: "Monthly" });
    expect((await send(id, { type: "answer", questionId: questions[0]!.id, text: "Yearly" })).status).toBe(409);

    const { approvals } = await live(o, id);
    await finish(await send(id, { type: "approval", operationId: approvals[0]!.operationId, approved: true }));
    await afterwards();
    expect(received(phone!).map(({ body }) => body).slice(2)).toEqual(["Your reply is ready"]);
  });

  it("sends nothing about a reply or a question that a focused page shows", async () => {
    const o = await owner();
    await subscribed();
    inOrder([
      { calls: [{ name: "ask_owner", input: { question: "Which one?", options: [], blocking: true } }] },
      { text: "That one." },
    ]);
    const { id } = await ask(o, "Choose");
    const { questions } = await live(o, id);
    expect((await see(o, id, [questions[0]!.id])).status).toBe(200);
    await afterwards();
    await finish(await send(id, { type: "answer", questionId: questions[0]!.id, text: "The first" }));
    await see(o, id);
    await afterwards();
    expect(service).not.toHaveBeenCalled();
    // And not later either.
    await db().query("UPDATE chat_runs SET completed_at=completed_at-interval '1 minute' WHERE id=$1", [id]);
    await db().query("UPDATE chat_threads SET seen_at=seen_at-interval '1 minute' WHERE id=$1", [o.threadId]);
    await sendDueNotices(8, () => true);
    expect(service).not.toHaveBeenCalled();
  });

  it("is quiet about a reply its owner stopped, without the switch, the key or the setting", async () => {
    const o = await owner();
    await subscribed();
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which?", options: [], blocking: true } }] }]);
    vi.stubEnv("CHAT_TASK_TURN_PUSH", "0");
    const { id } = await ask(o, "Choose");
    await afterwards();
    vi.stubEnv("CHAT_TASK_TURN_PUSH", "1");
    await send(id, { type: "stop" });
    await afterwards();
    await db().query("UPDATE chat_runs SET completed_at=completed_at-interval '1 minute' WHERE id=$1", [id]);
    await sendDueNotices(8, () => true);
    inOrder([{ text: "One." }]);
    vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", "");
    await ask(o, "Again");
    await afterwards();
    vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
    await db().query("DELETE FROM push_subscriptions WHERE user_id=$1", [o.userId]);
    await ask(o, "And again");
    await afterwards();
    expect(service).not.toHaveBeenCalled();
  });

  it("is quiet when a reply is stopped while its host still works on it", async () => {
    const o = await owner();
    await subscribed();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    scriptModel(() => ({ text: "Half of it", hold }));
    const reader = readLines(await POST(chatRequest(o, "Go")));
    const { id } = runOf([await reader.until((line) => line.type === "turn")]);
    await send(id, { type: "stop" });
    // The host notices, and reports that the turn has ended.
    await reader.all();
    open();
    await afterwards();
    expect((await threadOf(o)).messages[1]!.turn!.status).toBe("cancelled");
    expect(service).not.toHaveBeenCalled();
  });

  it("tells about a reply that ended in the background, and sends the next message without waiting for that", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    scriptModel((_call, index) => (index === 0 ? { text: "First.", hold } : { text: `Answer ${index + 1}.` }));
    const reader = readLines(await POST(chatRequest(o, "First")));
    await reader.until((line) => line.type === "delta");
    await queue(o.threadId, { type: "queue", text: "Second" });
    // A push service that never answers holds nothing up.
    service.mockImplementation((_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("timeout")))));
    open();
    await reader.all();
    const rest = afterwards();
    const next = await vi.waitFor(async () => {
      const { rows } = await db().query<{ id: string }>("SELECT id FROM chat_runs WHERE thread_id=$1 AND completed_at IS NULL", [o.threadId]);
      expect(startedFor(rows[0]!.id)).toHaveLength(1);
      return rows[0]!.id;
    });
    service.mockImplementation(async () => new Response(null, { status: 201 }));
    await runWorkflow(startedFor(next)[0]!);
    await rest;
    expect((await threadOf(o)).messages).toHaveLength(4);
    expect(received(phone!).map(({ url }) => url.split("reply=")[1])).toContain(next);
  });

  it("makes up for a host that was lost before it could tell, for news that is not old", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    inOrder([{ text: "Done." }]);
    const { id } = await ask(o, "Hi");
    // The function ended here: what it had handed to after() never ran.
    routeMocks.after.mock.calls.splice(0);
    await db().query("UPDATE push_subscriptions SET created_at=created_at-interval '1 day' WHERE user_id=$1", [o.userId]);
    await db().query("UPDATE chat_runs SET completed_at=clock_timestamp()-$2::integer*interval '1 second' WHERE id=$1", [id, NOTICE.maxAgeSeconds + 60]);
    await recoverTurns();
    expect(service).not.toHaveBeenCalled();
    await db().query("UPDATE chat_runs SET completed_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [id]);
    await Promise.all([recoverTurns(), recoverTurns()]);
    expect(received(phone!)).toHaveLength(1);
  });

  it("tells when a wait for the owner runs out, and does not tell a browser about older news", async () => {
    const o = await owner();
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which?", options: [], blocking: true } }] }]);
    const { id } = await ask(o, "Choose");
    await afterwards();
    const [phone] = await subscribed();
    await db().query("UPDATE chat_runs SET frozen_at=frozen_at-interval '1 minute' WHERE id=$1", [id]);
    await sendDueNotices(8, () => true);
    expect(service).not.toHaveBeenCalled();
    await db().query("UPDATE chat_runs SET next_wake_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [id]);
    await recoverTurns();
    await new Promise((resolve) => setTimeout(resolve, NOTICE.graceMs * 2));
    await recoverTurns();
    expect(received(phone!).map(({ body }) => body)).toEqual(["A reply is partly done"]);

    // Of two browsers, only the one that was there when it happened.
    inOrder([{ text: "Done." }]);
    await ask(o, "Again");
    const [late] = await subscribed();
    await afterwards();
    expect(received(phone!)).toHaveLength(2);
    expect(received(late!)).toEqual([]);
  });

  it("forgets a browser whose push service says it is gone, and keeps one that only failed", async () => {
    const o = await owner();
    const [gone, down] = await subscribed("fcm.googleapis.com", "updates.push.services.mozilla.com");
    service.mockImplementation(async (url) => new Response(null, { status: url === gone!.endpoint ? 410 : 503 }));
    inOrder([{ text: "Done." }]);
    await ask(o, "Hi");
    await afterwards();
    expect(await subscriptions(o.userId)).toEqual([down!.endpoint]);
    expect(await areOn(o.userId)).toBe(true);
    // No retry: once is once.
    expect(service).toHaveBeenCalledTimes(2);
    service.mockImplementation(async () => new Response(null, { status: 404 }));
    await ask(o, "Again");
    await afterwards();
    expect(await subscriptions(o.userId)).toEqual([]);
    // The export says what is true, not what was once chosen.
    expect(await areOn(o.userId)).toBe(false);
  });

  it("stores only browsers of known services, for their last owner, up to the limit", async () => {
    const a = await owner();
    const [first] = await subscribed();
    for (const endpoint of ["https://push.example/x", "http://fcm.googleapis.com/x", "https://169.254.169.254/latest", "https://localhost/x"])
      expect((await pushRoute.POST(pushRequest("POST", { ...browser().subscription, endpoint }))).status, endpoint).toBe(400);
    expect(await areOn(a.userId)).toBe(true);
    // Subscribed again, as after new keys: still one.
    expect((await pushRoute.POST(pushRequest("POST", { ...browser().subscription, endpoint: first!.endpoint }))).status).toBe(200);
    expect(await subscriptions(a.userId)).toHaveLength(1);

    const b = await owner();
    // Another owner cannot end it, but takes it over by signing in on that browser.
    await pushRoute.DELETE(pushRequest("DELETE", { endpoint: first!.endpoint }));
    expect(await subscriptions(a.userId)).toHaveLength(1);
    await pushRoute.POST(pushRequest("POST", first!.subscription));
    expect([await subscriptions(a.userId), await subscriptions(b.userId)]).toEqual([[], [first!.endpoint]]);
    expect([await areOn(a.userId), await areOn(b.userId)]).toEqual([false, true]);
    for (let count = 0; count < NOTICE.browsers + 1; count += 1) await subscribed();
    const kept = await subscriptions(b.userId);
    expect(kept).toHaveLength(NOTICE.browsers);
    expect(kept).not.toContain(first!.endpoint);
  });

  it("ends with the subscription and with the account, and leaves no endpoint in the export", async () => {
    const o = await owner();
    const [phone, laptop] = await subscribed("fcm.googleapis.com", "web.push.apple.com");
    const exported = JSON.stringify(await getAccountExportForUser(o.userId));
    expect(exported).toContain('"notify":true');
    expect(exported).not.toContain(phone!.endpoint);
    vi.stubEnv("CHAT_TASK_TURN_PUSH", "0");
    // Turning them off works whatever the switch says; turning them on does not.
    expect((await pushRoute.DELETE(pushRequest("DELETE", { endpoint: phone!.endpoint }))).status).toBe(200);
    expect((await pushRoute.POST(pushRequest("POST", phone!.subscription))).status).toBe(404);
    expect((await pushRoute.GET()).status).toBe(404);
    expect(await subscriptions(o.userId)).toEqual([laptop!.endpoint]);
    expect(await areOn(o.userId)).toBe(true);
    await pushRoute.DELETE(pushRequest("DELETE", { endpoint: laptop!.endpoint }));
    expect(await areOn(o.userId)).toBe(false);
    vi.stubEnv("CHAT_TASK_TURN_PUSH", "1");
    expect(await (await pushRoute.GET()).json()).toEqual({ publicKey: expect.stringMatching(/^B[\w-]{86}$/) });

    await subscribed();
    await deleteAccountForUser(o.userId);
    expect(await subscriptions(o.userId)).toEqual([]);
    expect((await pushRoute.POST(pushRequest("POST", phone!.subscription))).status).toBe(401);
    signIn(null);
    for (const call of [pushRoute.GET(), pushRoute.POST(pushRequest("POST", {})), pushRoute.DELETE(pushRequest("DELETE", {})), activityRoute()])
      expect((await call).status).toBe(401);
  });

  it("shows a chat at work, then a new reply until it is seen, on the list and by itself", async () => {
    const o = await owner();
    let open = () => {};
    const hold = new Promise<void>((resolve) => (open = resolve));
    scriptModel(() => ({ text: "Done.", hold }));
    const states = async () => {
      const [row] = (await listChatThreadsByUserId(o.userId)).data;
      const now = await activity();
      expect(now.threads).toEqual(row!.activity || row!.unread ? [{ id: o.threadId, ...(row!.activity ? { activity: row!.activity } : {}), ...(row!.unread ? { unread: true } : {}) }] : []);
      return [row!.activity, row!.unread, now.busy];
    };
    expect(await states()).toEqual([undefined, undefined, false]);
    const reader = readLines(await POST(chatRequest(o, "Hi")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    expect(await states()).toEqual(["working", undefined, true]);
    // The page showed the question: nothing of the reply counts as seen yet.
    expect((await see(o, id)).status).toBe(200);
    open();
    await reader.all();
    expect(await states()).toEqual([undefined, true, false]);
    await see(o, id);
    expect(await states()).toEqual([undefined, undefined, false]);
    await afterwards();

    // A reply that ends while the page still shows the one before stays new.
    scriptModel(() => ({ error: new Error("down") }));
    const failed = await ask(o, "Again");
    await see(o, id);
    expect(await states()).toEqual(["failed", true, false]);
    // Without turns the list is as it was.
    vi.stubEnv("CHAT_TASK_TURNS", "0");
    expect(await states()).toEqual([undefined, undefined, false]);
    vi.stubEnv("CHAT_TASK_TURNS", "1");

    const other = await owner();
    expect((await see(other, failed.id, undefined, o.threadId)).status).toBe(404);
    expect((await see(other, failed.id)).status).toBe(200);
    expect(await activity()).toMatchObject({ threads: [], busy: false });
    signIn(o.userId);
    expect(await states()).toEqual(["failed", true, false]);
    expect((await see(o, failed.id)).status).toBe(200);
    expect(await states()).toEqual([undefined, undefined, false]);
  });

  it("does not count a turn that only waits as busy", async () => {
    const o = await owner();
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which?", options: [], blocking: true } }] }]);
    const { id } = await ask(o, "Choose");
    expect(await activity()).toMatchObject({ threads: [{ id: o.threadId, activity: "needs_you" }], busy: false });
    // A host that was lost long ago is not at work either, though recovery is still due.
    await db().query("UPDATE chat_runs SET status='working',frozen_at=NULL,slot_token=gen_random_uuid(),lease_until=clock_timestamp()-interval '10 minutes' WHERE id=$1", [id]);
    expect(await activity()).toMatchObject({ threads: [{ id: o.threadId, activity: "working" }], busy: false });
  });

  it("says where the chats it looked at end", async () => {
    const o = await owner();
    inOrder([{ text: "Done." }]);
    await ask(o, "Go");
    await db().query("UPDATE chat_threads SET seen_at=NULL,updated_at='2020-01-01T00:00:00.5Z' WHERE id=$1", [o.threadId]);
    const add = (n: number) => db().query("INSERT INTO chat_threads(user_id,title) SELECT $1,'Quiet' FROM generate_series(1,$2)", [o.userId, n]);
    await add(199);
    expect(await activity()).toMatchObject({ threads: [{ id: o.threadId, unread: true }], busy: false });
    await add(1);
    expect(await activity()).toMatchObject({ threads: [], busy: false, notBefore: "2020-01-01T00:00:00.500Z" });
  });

  it("keeps to the limit when two browsers subscribe at the same moment", async () => {
    const o = await owner();
    for (let count = 0; count < NOTICE.browsers; count += 1) await subscribed();
    // Hold the oldest, which each of them makes room by removing.
    const gate = await db().connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT 1 FROM push_subscriptions WHERE endpoint=$1 FOR UPDATE", [(await subscriptions(o.userId))[0]]);
      const both = Promise.all([1, 2].map(() => pushRoute.POST(pushRequest("POST", browser().subscription))));
      await vi.waitFor(async () => {
        const { rows } = await db().query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid))>0");
        expect(rows[0].n).toBe(2);
      });
      await gate.query("ROLLBACK");
      expect((await both).map(({ status }) => status)).toEqual([200, 200]);
    } finally {
      gate.release();
    }
    expect(await subscriptions(o.userId)).toHaveLength(NOTICE.browsers);
  });

  it("knows one address in every way it can be written, and whose it is", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    for (const written of [`${phone!.endpoint}#one`, `${phone!.endpoint}?`, phone!.endpoint.replace("https", "HTTPS")])
      expect((await pushRoute.POST(pushRequest("POST", { ...phone!.subscription, endpoint: written }))).status).toBe(200);
    expect(await subscriptions(o.userId)).toEqual([phone!.endpoint]);
    const own = async (endpoint: string) => (await (await pushRoute.PUT(pushRequest("PUT", { endpoint }))).json()) as { own?: boolean };
    expect(await own(`${phone!.endpoint}#two`)).toEqual({ own: true });
    expect((await pushRoute.PUT(pushRequest("PUT", { endpoint: "nonsense" }))).status).toBe(400);
    await owner();
    expect(await own(phone!.endpoint)).toEqual({ own: false });
    signIn(o.userId);
    await pushRoute.DELETE(pushRequest("DELETE", { endpoint: `${phone!.endpoint}#three` }));
    expect(await subscriptions(o.userId)).toEqual([]);
  });

  it("counts only what was on screen as seen", async () => {
    const o = await owner();
    const [phone] = await subscribed();
    const question = (text: string) => ({ calls: [{ name: "ask_owner", input: { question: text, options: [], blocking: true } }] });
    inOrder([question("First?"), question("Second?"), { text: "Answer." }]);
    const { id } = await ask(o, "Choose");
    routeMocks.after.mock.calls.splice(0);
    const [first] = (await live(o, id)).questions;
    await finish(await send(id, { type: "answer", questionId: first!.id, text: "A" }));
    // A page that still shows the first question has not seen the second.
    await see(o, id, [first!.id]);
    // Nor does one that shows some ended reply.
    await see(o, id);
    await afterwards();
    expect(received(phone!)).toHaveLength(1);
    const second = (await live(o, id)).questions.at(-1)!;
    await finish(await send(id, { type: "answer", questionId: second.id, text: "B" }));
    expect(await (await see(o, id, [first!.id, second.id])).json()).toEqual({ data: { unread: true } });
    expect((await activity()).threads).toEqual([{ id: o.threadId, unread: true }]);
    expect(await (await see(o, id)).json()).toEqual({ data: {} });
    // A page that cannot say what it showed is not believed.
    expect((await seenRoute(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ runId: id }) }), { params: Promise.resolve({ id: o.threadId }) })).status).toBe(400);
  });

  it("gives each piece of news its own time to be seen", async () => {
    const o = await owner();
    await subscribed();
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which?", options: [], blocking: true } }] }, { text: "Answer." }]);
    const { id } = await ask(o, "Choose");
    const { questions } = await live(o, id);
    routeMocks.after.mock.calls.splice(0);
    // Long enough for the answer to be given and written before the question's wait is over.
    const limits = NOTICE as { graceMs: number };
    limits.graceMs = 1_000;
    const earlier = notifyOwner({ id, ...o }, "asked").finally(() => (limits.graceMs = 60));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const { lines } = await finish(await send(id, { type: "answer", questionId: questions[0]!.id, text: "First" }));
    expect(lines.at(-1)).toMatchObject({ type: "done" });
    await earlier;
    expect(service).not.toHaveBeenCalled();
    await afterwards();
    expect(service).toHaveBeenCalledOnce();
    expect((await turnRowOf(id)).work_json).toMatchObject({ notice: "end" });
  });

  it("finds a waiting chat however old it is, and says when any chat last changed", async () => {
    const o = await owner();
    inOrder([{ calls: [{ name: "ask_owner", input: { question: "Which?", options: [], blocking: true } }] }]);
    await ask(o, "Choose");
    await db().query("UPDATE chat_threads SET updated_at='2020-01-01T00:00:00Z' WHERE id=$1", [o.threadId]);
    await db().query("INSERT INTO chat_threads(user_id,title,updated_at) SELECT $1,'Quiet','2021-01-01'::timestamptz+n*interval '1 minute' FROM generate_series(1,200) n", [o.userId]);
    const { data } = await listChatThreadsByUserId(o.userId);
    expect(await activity()).toEqual({
      threads: [{ id: o.threadId, activity: "needs_you" }],
      busy: false,
      latest: new Date(data[0]!.updatedAt).toISOString(),
      notBefore: "2020-01-01T00:00:00.000Z",
    });
  });
});
