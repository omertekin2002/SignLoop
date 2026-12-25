import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { TaskAccess } from "./choice";
import {
  taskAccess,
  taskBrowserSessionsEnabled,
  taskEscalationEnabled,
  taskLongJobsEnabled,
  taskPartialDeliveryEnabled,
  turnHandoffEnabled,
  turnDownloadsEnabled,
  turnFilesEnabled,
  turnPythonEnabled,
  turnPushEnabled,
  turnReviewEnabled,
  turnHandoffOwners,
  turnVisualsEnabled,
  turnsEnabled,
} from "./policy";

const OWNER = "00000000-0000-4000-8000-0000000000f1";
const OTHER = "00000000-0000-4000-8000-0000000000f2";

// Every switch these functions read, cleared before each case so the developer's own
// environment can never turn one on.
const SWITCHES = [
  "CHAT_TASK_WORKERS",
  "CHAT_TASK_OWNER_IDS",
  "CHAT_TASK_STARTS",
  "CHAT_TASK_AUTO",
  "CHAT_TASK_FILES",
  "CHAT_TASK_COMPUTE",
  "CHAT_TASK_CONTRACTS",
  "CHAT_TASK_BROWSER",
  "CHAT_TASK_PARTIAL_DELIVERY",
  "CHAT_TASK_LONG_JOBS",
  "CHAT_TASK_ESCALATION",
  "CHAT_TASK_BROWSER_SESSIONS",
  "CHAT_TASK_TURNS",
  "CHAT_TASK_TURN_HANDOFF",
  "CHAT_TASK_TURN_PYTHON",
  "CHAT_TASK_TURN_DOWNLOADS",
  "CHAT_TASK_TURN_FILES",
  "CHAT_TASK_TURN_VISUALS",
  "CHAT_TASK_TURN_REVIEW",
  "CHAT_TASK_TURN_PUSH",
] as const;

function on(...names: string[]) {
  for (const name of names) vi.stubEnv(name, "1");
}
function enroll() {
  on("CHAT_TASK_WORKERS");
  vi.stubEnv("CHAT_TASK_OWNER_IDS", ` ${OTHER}, ${OWNER} `);
}

beforeEach(() => {
  for (const name of SWITCHES) vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// Each Phase F and unified-turn switch is its own function, needs its own variable set to exactly "1", and
// needs the whole chain of the switch it extends (`parents`, beside enrolment).
const CASES = [
  { fn: taskPartialDeliveryEnabled, own: "CHAT_TASK_PARTIAL_DELIVERY", parents: [] },
  {
    fn: taskLongJobsEnabled,
    own: "CHAT_TASK_LONG_JOBS",
    parents: ["CHAT_TASK_COMPUTE", "CHAT_TASK_FILES"],
  },
  { fn: taskEscalationEnabled, own: "CHAT_TASK_ESCALATION", parents: ["CHAT_TASK_STARTS"] },
  {
    fn: taskBrowserSessionsEnabled,
    own: "CHAT_TASK_BROWSER_SESSIONS",
    parents: ["CHAT_TASK_BROWSER"],
  },
  { fn: turnsEnabled, own: "CHAT_TASK_TURNS", parents: [] },
  // Only acts on turns, but goes on with accepted ones after CHAT_TASK_TURNS is off.
  { fn: turnHandoffEnabled, own: "CHAT_TASK_TURN_HANDOFF", parents: [] },
  { fn: turnPythonEnabled, own: "CHAT_TASK_TURN_PYTHON", parents: ["CHAT_TASK_TURNS"] },
  { fn: turnDownloadsEnabled, own: "CHAT_TASK_TURN_DOWNLOADS", parents: ["CHAT_TASK_TURNS", "CHAT_TASK_TURN_PYTHON"] },
  { fn: turnFilesEnabled, own: "CHAT_TASK_TURN_FILES", parents: ["CHAT_TASK_TURNS"] },
  { fn: turnVisualsEnabled, own: "CHAT_TASK_TURN_VISUALS", parents: ["CHAT_TASK_TURNS"] },
  { fn: turnReviewEnabled, own: "CHAT_TASK_TURN_REVIEW", parents: ["CHAT_TASK_TURNS"] },
  { fn: turnPushEnabled, own: "CHAT_TASK_TURN_PUSH", parents: ["CHAT_TASK_TURNS"] },
] as const;

describe.each(CASES)("$fn.name ($own)", ({ fn, own, parents }) => {
  it("is false by default, even with its parent switches on", () => {
    expect(fn(OWNER)).toBe(false);
    enroll();
    on(...parents);
    expect(fn(OWNER)).toBe(false);
  });

  it("is false when its parent switch is off", () => {
    on(own, ...parents);
    // Not enrolled: the workers switch is off.
    vi.stubEnv("CHAT_TASK_OWNER_IDS", OWNER);
    expect(fn(OWNER)).toBe(false);
    enroll();
    expect(fn(OWNER)).toBe(true);
    // Enrolled, but each parent switch off in turn.
    for (const parent of parents) {
      vi.stubEnv(parent, "0");
      expect(fn(OWNER), parent).toBe(false);
      vi.stubEnv(parent, "1");
    }
    // Workers on, but this owner is not on the list.
    vi.stubEnv("CHAT_TASK_OWNER_IDS", OTHER);
    expect(fn(OWNER)).toBe(false);
  });

  it("is true only with both, and only for an enrolled owner", () => {
    enroll();
    on(own, ...parents);
    expect(fn(OWNER)).toBe(true);
    expect(fn(OTHER)).toBe(true);
    expect(fn("00000000-0000-4000-8000-0000000000f3")).toBe(false);
    expect(fn("")).toBe(false);
    for (const value of ["true", "yes", "0", " 1", ""]) {
      vi.stubEnv(own, value);
      expect(fn(OWNER), JSON.stringify(value)).toBe(false);
    }
  });

  it("does not turn on any other of these switches", () => {
    enroll();
    on(own, ...parents, "CHAT_TASK_STARTS", "CHAT_TASK_FILES", "CHAT_TASK_COMPUTE", "CHAT_TASK_BROWSER");
    for (const other of CASES) {
      if (other.fn !== fn && !(parents as readonly string[]).includes(other.own)) expect(other.fn(OWNER), other.own).toBe(false);
    }
  });
});

it("lists the owners whose turns the sweep may start", () => {
  enroll();
  expect(turnHandoffOwners()).toEqual([]);
  on("CHAT_TASK_TURN_HANDOFF");
  expect(turnHandoffOwners()).toEqual([OTHER, OWNER]);
  vi.stubEnv("CHAT_TASK_WORKERS", "0");
  expect(turnHandoffOwners()).toEqual([]);
});

describe("taskAccess", () => {
  it("has no escalation key by default, so the access object is unchanged", () => {
    enroll();
    on("CHAT_TASK_STARTS");
    expect(taskAccess(OWNER)).toEqual({ automatic: false });
    expect(taskAccess(OWNER)).not.toHaveProperty("escalation");

    // Every other switch on, escalation's own left unset: the Phase E keys only.
    on(
      "CHAT_TASK_AUTO",
      "CHAT_TASK_CONTRACTS",
      "CHAT_TASK_FILES",
      "CHAT_TASK_COMPUTE",
      "CHAT_TASK_BROWSER",
      "CHAT_TASK_PARTIAL_DELIVERY",
      "CHAT_TASK_LONG_JOBS",
      "CHAT_TASK_BROWSER_SESSIONS",
    );
    expect(taskAccess(OWNER)).toEqual({
      automatic: true,
      contracts: true,
      files: true,
      compute: true,
    });
    expect(Object.keys(taskAccess(OWNER) ?? {})).not.toContain("paused");
  });

  it("adds escalation: true only when escalation is enabled", () => {
    enroll();
    on("CHAT_TASK_ESCALATION");
    // Starts closed: no access at all, as before.
    expect(taskAccess(OWNER)).toBeUndefined();

    on("CHAT_TASK_STARTS");
    expect(taskAccess(OWNER)).toEqual({ automatic: false, escalation: true });
    expect(taskAccess(OTHER)).toEqual({ automatic: false, escalation: true });
    expect(taskAccess("00000000-0000-4000-8000-0000000000f3")).toBeUndefined();

    vi.stubEnv("CHAT_TASK_ESCALATION", "0");
    expect(taskAccess(OWNER)).toEqual({ automatic: false });
  });

  it("returns a TaskAccess, whose escalation and paused fields are optional", () => {
    const access: TaskAccess | undefined = taskAccess(OWNER);
    expect(access).toBeUndefined();
    expectTypeOf<TaskAccess["escalation"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<TaskAccess["paused"]>().toEqualTypeOf<"closed" | "allowance" | undefined>();
    expectTypeOf<{ automatic: false }>().toExtend<TaskAccess>();
  });
});
