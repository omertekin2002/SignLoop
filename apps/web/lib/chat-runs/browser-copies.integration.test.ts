import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { task } from "./test-worker";
import { readSources, saveCapture } from "./artifacts";
import { DailySandboxLimit } from "./compute/cleanup";
import { claimOperation, surrenderAttempt } from "./operations";
import { digest, runTransaction } from "./store";
import type { Lease } from "./types";
import { deleteChatThreadForUser } from "../server-db";
import { admissionLimits } from "../inference-policy";
import { screenshotPng } from "./browser/fixtures";
import {
  SESSIONS_IN_FLIGHT,
  copiesFor,
  freezeCopies,
  knownResources,
  reserveSessionLaunch,
} from "./browser/copies";
import type { FrozenDocument, FrozenResource } from "./browser/session-types";

// Migration 043, the frozen-copy store and session capture persistence (WP4 §2.5, §3.4, §3.5).
// The session tools that call these land later; here a lease is claimed for a session action
// inserted directly, as the worker would claim it. `task()` enrols only its newest owner, so each
// lease is used before the next task is created.

const PAGE = "https://pricing.example/plans";
const png = screenshotPng();
const signal = () => new AbortController().signal;

const documentCopy = (
  url: string,
  body: string,
  extra: Partial<FrozenDocument> = {},
): FrozenDocument => ({
  url,
  kind: "document",
  mediaType: "text/html",
  body: Buffer.from(body),
  redirects: [],
  resources: [],
  ...extra,
});
const fileCopy = (
  url: string,
  body: string,
  kind: FrozenResource["kind"] = "script",
): FrozenResource => ({
  url,
  kind,
  mediaType:
    kind === "script"
      ? "text/javascript"
      : kind === "stylesheet"
        ? "text/css"
        : kind === "data"
          ? "application/json"
          : "image/png",
  body: Buffer.from(body),
});

// Leases hold task slots, of which the test database allows only a few at once.
const held: Lease[] = [];
/** A run whose worker holds a lease on an executing `tool` read, as `claimOperation` grants it. */
async function sessionLease(tool = "browser_open") {
  const t = await task("Use the browser to open " + PAGE + ".", () => "Done.");
  const run = await t.load();
  const { rows } = await db().query<{ id: string }>(
    `INSERT INTO chat_run_actions(run_id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state)
      VALUES($1,$2,1,0,'call-1',$3,$4,'d','read','pending') RETURNING id`,
    [run.id, run.goalVersion, tool, JSON.stringify({ url: PAGE })],
  );
  const lease = await claimOperation(run, {
    kind: "read",
    actionId: rows[0]!.id,
    amount: { pageReads: 1 },
  });
  held.push(lease);
  return { t, lease, actionId: rows[0]!.id };
}
const copyRows = async (runId: string) =>
  (
    await db().query<{ url: string; kind: string; resources: string[] | null }>(
      "SELECT url,kind,resources FROM chat_browser_copies WHERE run_id=$1 ORDER BY url",
      [runId],
    )
  ).rows;

database("WP4 frozen copies, migration 043 and session captures", () => {
  setupTaskDatabase();
  beforeEach(async () => {
    vi.stubEnv("CHAT_TASK_BROWSER", "1");
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "1");
    await db().query("DELETE FROM chat_request_budgets WHERE bucket='sandbox'");
  });
  afterEach(async () => {
    for (const lease of held.splice(0))
      await surrenderAttempt(lease).catch(() => {});
  });

  it("saves and reads a session capture's session, address and steps, and only then adds the keys", async () => {
    const { t, lease, actionId } = await sessionLease();
    const session = {
      id: randomUUID(),
      url: PAGE,
      title: "Plans",
      status: 200,
      passage: "USD 9 per user, paid monthly.",
      browserState: "Monthly billing selected",
      screenshot: png,
      browserSession: actionId,
      browserLocation: PAGE + "?billing=monthly",
      browserSteps: [
        { label: "Opened the page", url: PAGE },
        { label: "Selected “Monthly”" },
      ],
    };
    const phaseD = {
      id: randomUUID(),
      url: "https://pricing.example/team",
      title: "Team",
      status: 200,
      passage: "USD 12 per user.",
      browserState: "Public page as opened",
      screenshot: png,
    };
    // 043 widens 033's capture rule to http pages.
    const plainHttp = {
      id: randomUUID(),
      url: "http://legacy.example/prices",
      title: "Prices",
      status: 200,
      passage: "USD 5.",
      browserState: "Public page as opened",
      screenshot: png,
    };
    const read = {
      id: randomUUID(),
      url: "https://docs.example/faq",
      title: "FAQ",
      status: 200,
      passage: "Answers.",
    };
    await runTransaction(async (client) => {
      const run = await t.load();
      for (const source of [session, phaseD, plainHttp, read])
        await saveCapture(client, run, lease.actionId!, source);
    });
    const sources = await readSources(t);
    const byId = new Map(sources.map((s) => [s.id, s]));
    expect(byId.get(session.id)).toEqual({
      id: session.id,
      actionId,
      url: PAGE,
      title: "Plans",
      status: 200,
      passage: session.passage,
      digest: digest(session.passage),
      browserState: "Monthly billing selected",
      screenshotDigest: digest(png),
      browserSession: actionId,
      browserLocation: session.browserLocation,
      browserSteps: session.browserSteps,
    });
    // Captures without a session read exactly as before 043: no new keys, not even undefined.
    expect(Object.keys(byId.get(phaseD.id)!).sort()).toEqual(
      [
        "id",
        "actionId",
        "url",
        "title",
        "status",
        "passage",
        "digest",
        "browserState",
        "screenshotDigest",
      ].sort(),
    );
    expect(byId.get(plainHttp.id)).toMatchObject({ url: plainHttp.url });
    expect(Object.keys(byId.get(read.id)!).sort()).toEqual(
      ["id", "actionId", "url", "title", "status", "passage", "digest"].sort(),
    );
    const stored = await db().query(
      `SELECT browser_session,browser_location,browser_steps FROM chat_run_sources
        WHERE run_id=$1 AND id=ANY($2::uuid[]) ORDER BY browser_session NULLS LAST`,
      [t.id, [session.id, phaseD.id]],
    );
    expect(stored.rows).toEqual([
      {
        browser_session: actionId,
        browser_location: session.browserLocation,
        browser_steps: session.browserSteps,
      },
      { browser_session: null, browser_location: null, browser_steps: null },
    ]);
  });

  it("rejects incomplete, oversized or foreign session captures (043's checks)", async () => {
    const { t, lease, actionId } = await sessionLease();
    const other = await sessionLease();
    const insert = (columns: Record<string, unknown>) =>
      db().query(
        `INSERT INTO chat_run_sources(run_id,action_id,id,source_url,title,passage,status,digest,browser_state,screenshot,
          browser_session,browser_location,browser_steps)
          VALUES($1,$2,$3,$4,'T','Text',200,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          t.id,
          lease.actionId,
          randomUUID(),
          columns.url ?? PAGE,
          digest("Text"),
          "browser_state" in columns
            ? columns.browser_state
            : "Public page as opened",
          "screenshot" in columns ? columns.screenshot : png,
          "session" in columns ? columns.session : actionId,
          "location" in columns ? columns.location : PAGE,
          "steps" in columns
            ? columns.steps
            : JSON.stringify([{ label: "Opened the page", url: PAGE }]),
        ],
      );
    await expect(insert({})).resolves.toBeDefined();
    for (const bad of [
      { location: null },
      { steps: null },
      { session: null },
      { location: "ftp://pricing.example/plans" },
      { location: "https://pricing.example/" + "a".repeat(2048) },
      { steps: JSON.stringify({ label: "Opened the page" }) },
      { steps: JSON.stringify([]) },
      {
        steps: JSON.stringify(
          Array.from({ length: 10 }, () => ({ label: "Scrolled down" })),
        ),
      },
      {
        steps: JSON.stringify([
          { label: "Opened the page", url: PAGE + "?" + "a".repeat(16_400) },
        ]),
      },
      { browser_state: null, screenshot: null },
      // The session must be an action of the same run.
      { session: other.actionId },
      { session: randomUUID() },
      { url: "ftp://pricing.example/plans" },
    ])
      await expect(
        insert(bad),
        JSON.stringify(bad).slice(0, 80),
      ).rejects.toThrow();
    expect(
      (
        await db().query("SELECT 1 FROM chat_run_sources WHERE run_id=$1", [
          t.id,
        ])
      ).rowCount,
    ).toBe(1);
    // A later call's capture belongs to its own action and names the session's: deleting the
    // session's action removes it too.
    const act = await db().query<{ id: string }>(
      `INSERT INTO chat_run_actions(run_id,goal_version,batch,ordinal,call_id,tool,input_json,digest,effect,state)
        VALUES($1,1,2,0,'call-2','browser_act','{}','d','read','succeeded') RETURNING id`,
      [t.id],
    );
    await db().query(
      `INSERT INTO chat_run_sources(run_id,action_id,id,source_url,title,passage,status,digest,browser_state,screenshot,
        browser_session,browser_location,browser_steps)
        VALUES($1,$2,$3,$4,'T','Text',200,$5,'Public page as opened',$6,$7,$4,$8::jsonb)`,
      [
        t.id,
        act.rows[0]!.id,
        randomUUID(),
        PAGE,
        digest("Text"),
        png,
        actionId,
        JSON.stringify([{ label: "Opened the page", url: PAGE }]),
      ],
    );
    const captures = async () =>
      (
        await db().query<{ action: string }>(
          "SELECT action_id AS action FROM chat_run_sources WHERE run_id=$1",
          [t.id],
        )
      ).rows.map((r) => r.action);
    expect(await captures()).toEqual(
      expect.arrayContaining([actionId, act.rows[0]!.id]),
    );
    await db().query("DELETE FROM chat_run_actions WHERE run_id=$1 AND id=$2", [
      t.id,
      actionId,
    ]);
    expect(await captures()).toEqual([]);
  });

  it("freezes each address once per run, attaches files in order and reads them back owner-scoped", async () => {
    const { t, lease } = await sessionLease();
    const requested = "http://pricing.example/plans";
    const first = await freezeCopies(
      lease,
      [
        documentCopy(PAGE, "<p>Plans</p>", {
          redirects: [requested, "https://www.pricing.example/plans"],
          resources: [
            "https://cdn.example/app.js",
            "https://unknown.example/x.js",
          ],
        }),
        fileCopy("https://cdn.example/app.js", "app()"),
        fileCopy(
          "https://pricing.example/api/prices.json",
          '{"usd":9}',
          "data",
        ),
      ],
      [],
      signal(),
    );
    // Only frozen files of this run are attached; the unknown one is not.
    expect(first).toEqual([
      { document: PAGE, resources: ["https://cdn.example/app.js"] },
    ]);
    expect(await copyRows(t.id)).toEqual([
      { url: "https://cdn.example/app.js", kind: "script", resources: null },
      {
        url: "https://pricing.example/api/prices.json",
        kind: "data",
        resources: null,
      },
      {
        url: PAGE,
        kind: "document",
        resources: ["https://cdn.example/app.js"],
      },
    ]);

    // A fill: a new file and one already frozen, attached after the existing entry, once each.
    const fill = await freezeCopies(
      lease,
      [
        fileCopy("https://cdn.example/app.js", "changed()"),
        fileCopy("https://pricing.example/style.css", "p{}", "stylesheet"),
      ],
      [
        {
          document: PAGE,
          resources: [
            "https://pricing.example/style.css",
            "https://pricing.example/api/prices.json",
            "https://cdn.example/app.js",
            "https://pricing.example/style.css",
          ],
        },
      ],
      signal(),
    );
    expect(fill).toEqual([
      {
        document: PAGE,
        resources: [
          "https://cdn.example/app.js",
          "https://pricing.example/style.css",
          "https://pricing.example/api/prices.json",
        ],
      },
    ]);
    // Files alone touch no document.
    expect(
      await freezeCopies(
        lease,
        [fileCopy("https://cdn.example/later.js", "l()")],
        [],
        signal(),
      ),
    ).toEqual([]);
    const { documents, resources } = await copiesFor(t, [requested]);
    expect(documents).toEqual([
      {
        url: PAGE,
        kind: "document",
        mediaType: "text/html",
        body: Buffer.from("<p>Plans</p>"),
        redirects: [requested, "https://www.pricing.example/plans"],
        resources: [
          "https://cdn.example/app.js",
          "https://pricing.example/style.css",
          "https://pricing.example/api/prices.json",
        ],
        digest: digest(Buffer.from("<p>Plans</p>")),
        fetchedAt: expect.any(Number),
      },
    ]);
    expect(Number.isInteger(documents[0]!.fetchedAt)).toBe(true);
    expect(Math.abs(documents[0]!.fetchedAt! - Date.now())).toBeLessThan(
      60_000,
    );
    // The first frozen body stays: a copy is never replaced.
    expect(
      resources.map((r) => [r.url, r.kind, r.mediaType, r.body.toString()]),
    ).toEqual([
      ["https://cdn.example/app.js", "script", "text/javascript", "app()"],
      ["https://pricing.example/style.css", "stylesheet", "text/css", "p{}"],
      [
        "https://pricing.example/api/prices.json",
        "data",
        "application/json",
        '{"usd":9}',
      ],
    ]);
    expect(resources[0]!.digest).toBe(digest(Buffer.from("app()")));
    expect((await copiesFor(t, [PAGE, requested])).documents).toHaveLength(1);
    expect(await copiesFor(t, ["https://elsewhere.example/"])).toEqual({
      documents: [],
      resources: [],
    });
    expect(
      (
        await knownResources(t, ["https://pricing.example/style.css", PAGE])
      ).map((r) => r.url),
    ).toEqual(["https://pricing.example/style.css"]);

    // Another owner, or the right owner through another thread, reads nothing.
    const other = await taskOwner();
    expect(await copiesFor({ ...t, userId: other.userId }, [PAGE])).toEqual({
      documents: [],
      resources: [],
    });
    expect(await copiesFor({ ...t, threadId: other.threadId }, [PAGE])).toEqual(
      {
        documents: [],
        resources: [],
      },
    );
    expect(
      await knownResources({ ...t, userId: other.userId }, [
        "https://cdn.example/app.js",
      ]),
    ).toEqual([]);
  });

  it("refuses a list over 64 files, copies over 24 MiB and a document frozen as a file, saving nothing", async () => {
    const { t, lease } = await sessionLease();
    const files = Array.from({ length: 65 }, (_, i) =>
      fileCopy(`https://cdn.example/f${i}.js`, "f()"),
    );
    await expect(
      freezeCopies(
        lease,
        [documentCopy(PAGE, "<p>Plans</p>"), ...files],
        [{ document: PAGE, resources: files.map((f) => f.url) }],
        signal(),
      ),
    ).rejects.toMatchObject({ name: "SessionUnavailable", reason: "large" });
    expect(await copyRows(t.id)).toEqual([]);

    // 24 MiB already frozen: one more byte is refused and nothing of the call is saved.
    await db().query(
      `INSERT INTO chat_browser_copies(run_id,url,kind,media_type,body,resources,redirects)
        SELECT $1,'https://big.example/'||n,'document','text/html',
          convert_to(repeat('a',1048576),'UTF8'),'{}','{}'
        FROM generate_series(1,24) AS n`,
      [t.id],
    );
    await expect(
      freezeCopies(
        lease,
        [fileCopy("https://cdn.example/one.js", "1")],
        [],
        signal(),
      ),
    ).rejects.toMatchObject({ reason: "large" });
    expect(
      (
        await db().query(
          "SELECT count(*)::integer AS n FROM chat_browser_copies WHERE run_id=$1",
          [t.id],
        )
      ).rows[0].n,
    ).toBe(24);
    await db().query("DELETE FROM chat_browser_copies WHERE run_id=$1", [t.id]);

    // Over a kind's size, before any write.
    await expect(
      freezeCopies(
        lease,
        [
          fileCopy(
            "https://cdn.example/big.png",
            "x".repeat(256 * 1024 + 1),
            "image",
          ),
        ],
        [],
        signal(),
      ),
    ).rejects.toMatchObject({ reason: "large" });

    await freezeCopies(
      lease,
      [fileCopy(PAGE + "/data", "{}", "data")],
      [],
      signal(),
    );
    await expect(
      freezeCopies(
        lease,
        [documentCopy(PAGE + "/data", "<p>x</p>")],
        [],
        signal(),
      ),
    ).rejects.toMatchObject({ reason: "unavailable" });
    expect((await copyRows(t.id)).map((r) => r.kind)).toEqual(["data"]);
  });

  it("writes nothing for an attempt that may no longer use the browser", async () => {
    const write = (lease: Lease) =>
      freezeCopies(lease, [documentCopy(PAGE, "<p>x</p>")], [], signal());
    const launch = (lease: Lease) =>
      reserveSessionLaunch(
        lease,
        "Opening a public page in an isolated browser",
        signal(),
      );

    // Each case gives its task slot back before the next claims one.
    const off = await sessionLease();
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "0");
    await expect(write(off.lease)).rejects.toMatchObject({ code: "stale" });
    await expect(launch(off.lease)).rejects.toMatchObject({ code: "stale" });
    vi.stubEnv("CHAT_TASK_BROWSER_SESSIONS", "1");
    await surrenderAttempt(off.lease);

    const phaseD = await sessionLease("browse_page");
    await expect(write(phaseD.lease)).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(phaseD.lease);

    const act = await sessionLease("browser_act");
    await write(act.lease);
    expect(await copyRows(act.t.id)).toHaveLength(1);
    await surrenderAttempt(act.lease);

    // A stopping run, an action no longer executing, or a lost lease.
    const stopping = await sessionLease();
    await db().query("UPDATE chat_runs SET status='stopping' WHERE id=$1", [
      stopping.t.id,
    ]);
    await expect(write(stopping.lease)).rejects.toMatchObject({
      code: "stale",
    });
    await surrenderAttempt(stopping.lease);
    const done = await sessionLease();
    await db().query(
      "UPDATE chat_run_actions SET state='succeeded' WHERE run_id=$1",
      [done.t.id],
    );
    await expect(write(done.lease)).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(done.lease);
    const lost = await sessionLease();
    await surrenderAttempt(lost.lease);
    await expect(write(lost.lease)).rejects.toMatchObject({ code: "stale" });
    for (const t of [off.t, phaseD.t, stopping.t, done.t, lost.t])
      expect(await copyRows(t.id)).toEqual([]);
    expect(
      (
        await db().query("SELECT 1 FROM chat_sandbox_cleanup WHERE run_id=$1", [
          off.t.id,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("records a launch after the copies, and a refused daily cap keeps the copies but not the intent", async () => {
    const { t, lease } = await sessionLease();
    await freezeCopies(
      lease,
      [documentCopy(PAGE, "<p>Plans</p>")],
      [],
      signal(),
    );
    const before = (await t.load()).lastSeq;
    const name = await reserveSessionLaunch(
      lease,
      "Opening a public page in an isolated browser",
      signal(),
    );
    expect(name).toMatch(/^sl-c-[0-9a-f-]{36}$/);
    expect(
      (
        await db().query(
          "SELECT run_id FROM chat_sandbox_cleanup WHERE name=$1",
          [name],
        )
      ).rows,
    ).toEqual([{ run_id: t.id }]);
    const run = await t.load();
    expect(run.message).toBe("Opening a public page in an isolated browser");
    expect(run.lastSeq).toBe(before + 1);
    await expect(
      reserveSessionLaunch(lease, " ", signal()),
    ).rejects.toMatchObject({
      code: "invalid",
    });

    // The owner's own daily cap is used up.
    await db().query(
      "UPDATE chat_request_budgets SET requests=1000 WHERE bucket=$1",
      ["sandbox:" + admissionLimits(t.userId).principal],
    );
    await expect(
      reserveSessionLaunch(
        lease,
        "Continuing an isolated browser session",
        signal(),
      ),
    ).rejects.toBeInstanceOf(DailySandboxLimit);
    expect(
      (
        await db().query(
          "SELECT name FROM chat_sandbox_cleanup WHERE run_id=$1",
          [t.id],
        )
      ).rows,
    ).toEqual([{ name }]);
    expect((await t.load()).message).toBe(
      "Opening a public page in an isolated browser",
    );
    expect(await copyRows(t.id)).toHaveLength(1);
  });

  it("drops a run's copies when it finishes or its thread is deleted, and drains in-flight sessions", async () => {
    // Each run is frozen while its owner is the enrolled one.
    const frozen = async () => {
      const held = await sessionLease();
      await freezeCopies(
        held.lease,
        [
          documentCopy(PAGE, "<p>Plans</p>"),
          fileCopy("https://cdn.example/a.js", "a()"),
        ],
        [{ document: PAGE, resources: ["https://cdn.example/a.js"] }],
        signal(),
      );
      return held;
    };
    const first = await frozen();
    const second = await frozen();
    const inFlight = async () =>
      (await db().query<{ id: string }>(SESSIONS_IN_FLIGHT)).rows.map(
        (r) => r.id,
      );
    expect(await inFlight()).toEqual(
      expect.arrayContaining([first.t.id, second.t.id]),
    );

    // Other status changes keep them.
    await db().query("UPDATE chat_runs SET status='waiting' WHERE id=$1", [
      first.t.id,
    ]);
    expect(await copyRows(first.t.id)).toHaveLength(2);
    await db().query(
      `UPDATE chat_runs SET status='cancelled',completed_at=clock_timestamp(),
        user_message_id=gen_random_uuid(),assistant_message_id=gen_random_uuid() WHERE id=$1`,
      [first.t.id],
    );
    expect(await copyRows(first.t.id)).toEqual([]);
    expect(await inFlight()).not.toContain(first.t.id);
    expect(await copyRows(second.t.id)).toHaveLength(2);

    expect(
      await deleteChatThreadForUser({
        userId: second.t.userId,
        threadId: second.t.threadId,
      }),
    ).toBe(true);
    expect(await copyRows(second.t.id)).toEqual([]);
    expect(await inFlight()).not.toContain(second.t.id);
  });
});
