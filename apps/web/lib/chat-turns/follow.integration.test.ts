import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, resetRoute, signIn, useModel as scriptModel } from "./test-route";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("./limits", async (original) => {
  const limits = await original<typeof import("./limits")>();
  return {
    ...limits,
    EVENT_FLUSH_MS: 20,
    TURN_LEASE: { ...limits.TURN_LEASE, watchMs: 50 },
    TURN_FOLLOW: { ...limits.TURN_FOLLOW, pollMs: 50 },
  };
});
import { POST } from "@/app/api/chat/route";
import { GET } from "@/app/api/chat/runs/[id]/events/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import { applyTurnEvent, type LiveTurn, type TurnEvent, type TurnFollowLine } from "../chat-turn-events";
import { savedTurnView, turnRows } from "../chat-turn-view";
import { admissionLimits } from "../inference-policy";
import { getChatThreadByIdForUser } from "../server-db";
import { loadLiveTurn } from "./store";
import { chatRequest, commandRequest, readLines, runOf, turnOwner } from "./test-host";
import type { TurnOwner } from "./types";

// Following a turn from another page: GET /api/chat/runs/[id]/events.

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const follow = (id: string, after: number, signal?: AbortSignal) =>
  GET(new Request(`http://localhost/api/chat/runs/${id}/events?after=${after}`, { signal }), params(id));
const followed = (response: Response) => {
  const reader = readLines(response);
  return {
    until: (match: (line: TurnFollowLine) => boolean) =>
      reader.until((line) => match(line as unknown as TurnFollowLine)),
    all: async () => (await reader.all()) as unknown as TurnFollowLine[],
    lines: reader.lines as unknown as TurnFollowLine[],
    cancel: reader.cancel,
  };
};
const plan = (text: string) => ({ name: "update_plan", input: { items: [{ text, status: "in_progress" }] } });

database("following a unified turn", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  let release = () => {};
  const heldTurn = async () => {
    const o = await turnOwner();
    owners.push(o);
    signIn(o.userId);
    const hold = new Promise<void>((resolve) => (release = resolve));
    scriptModel((_call, index) =>
      index ? { text: "The whole answer.", hold } : { text: "A note.", calls: [plan("Read")] },
    );
    const reader = readLines(await POST(chatRequest(o, "What changed?")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await reader.until((line) => line.type === "delta" && line.step === 1);
    const live = await vi.waitFor(async () => {
      const turn = (await loadLiveTurn(o.userId, id))!;
      expect(turn.answerText).toContain("answer");
      return turn;
    });
    return { o, id, reader, live };
  };
  beforeEach(resetRoute);
  afterEach(async () => {
    release();
    const left = owners.splice(0);
    await afterwards();
    for (const { userId } of left) {
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [admissionLimits(userId).principal]);
    }
  });

  it("resumes from the reader's last event, without a gap or a repeat, and ends with the turn", async () => {
    const { o, id, live } = await heldTurn();
    const start: LiveTurn = {
      ...live, lastSeq: 0, answerText: "", commentary: [], toolActivity: [], effortTrail: [], plan: null, model: "",
    };
    const fold = (turn: LiveTurn, lines: readonly TurnFollowLine[]) =>
      lines.reduce<LiveTurn>((now, line) => {
        const next = applyTurnEvent(now, line as TurnEvent);
        if (next === "resync") throw new Error("gap");
        return next;
      }, turn);

    // A page that saw only the first two events, and one that is up to date.
    const early = followed(await follow(id, 0));
    await early.until((line) => "seq" in line && line.seq === 2);
    await early.cancel();
    const seen = early.lines.filter((line) => "seq" in line && line.seq <= 2);
    const late = followed(await follow(id, 2));
    const current = followed(await follow(id, live.lastSeq));
    release();
    const [rest, news] = await Promise.all([late.all(), current.all()]);
    expect((rest[0] as TurnEvent).seq).toBe(3);
    expect((news[0] as TurnEvent).seq).toBe(live.lastSeq + 1);
    const whole = fold(fold(start, seen), rest);
    expect(whole).toMatchObject({ status: "completed", answerText: "The whole answer.", commentary: [{ text: "A note." }] });
    expect(fold(live, news)).toEqual({ ...whole, activeMs: live.activeMs });
    expect(rest.at(-1)).toMatchObject({ type: "done", status: "completed" });
    expect((await getChatThreadByIdForUser(o.userId, o.threadId))!.messages.at(-1)!.turn).toMatchObject({ runId: id });
  });

  it("leaves the turn working when its follower goes", async () => {
    const { o, id } = await heldTurn();
    const controller = new AbortController();
    const reader = followed(await follow(id, 0, controller.signal));
    await reader.until((line) => "seq" in line);
    controller.abort();
    await reader.all();
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "working" });
  });

  it("shows another page's Stop to every follower", async () => {
    const { id, live } = await heldTurn();
    const reader = followed(await follow(id, live.lastSeq));
    const stopped = performance.now();
    await command(commandRequest({ type: "stop" }), params(id));
    expect((await reader.all()).at(-1)).toMatchObject({ type: "done", status: "cancelled" });
    expect(performance.now() - stopped).toBeLessThan(3_000);
  });

  it("asks for the turn again when the log no longer goes on from the reader's place", async () => {
    const { id, live } = await heldTurn();
    await db().query("DELETE FROM chat_turn_events WHERE run_id=$1 AND seq<=3", [id]);
    expect(await followed(await follow(id, 0)).all()).toEqual([{ type: "resync" }]);
    expect(await followed(await follow(id, live.lastSeq + 50)).all()).toEqual([{ type: "resync" }]);
  });

  it("says that a lost host interrupted the turn, which no event does", async () => {
    const { o, id, live } = await heldTurn();
    const reader = followed(await follow(id, live.lastSeq));
    await db().query("UPDATE chat_runs SET lease_until=clock_timestamp() WHERE id=$1", [id]);
    await reader.until((line) => line.type === "interrupted");
    await reader.cancel();
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "waiting", waitReason: "interrupted" });
  });

  it("shows a turn only to its owner, and refuses a bad cursor", async () => {
    const { id } = await heldTurn();
    signIn((await turnOwner()).userId);
    expect((await follow(id, 0)).status).toBe(404);
    expect((await follow(randomUUID(), 0)).status).toBe(404);
    expect((await follow(id, -1)).status).toBe(400);
  });

  it("keeps why a request was not sent on the saved reply", async () => {
    const o = await turnOwner();
    owners.push(o);
    signIn(o.userId);
    const address = "https://composed.example/?total=1";
    scriptModel((_call, index) =>
      index ? { text: "I could not open it." } : { calls: [{ name: "read_url", input: { url: address } }] },
    );
    await readLines(await POST(chatRequest(o, "Look it up"))).all();
    const reply = (await getChatThreadByIdForUser(o.userId, o.threadId))!.messages.at(-1)!;
    expect(reply.toolActivity).toMatchObject([{ tool: "read_url", query: address, status: "error", step: 0, refused: "address" }]);
    expect(turnRows(savedTurnView(reply as never)!)[0]).toMatchObject({ label: "Page not opened", status: "refused" });
  });
});
