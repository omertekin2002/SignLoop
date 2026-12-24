// Stands in for the Workflow service in the PostgreSQL suites: it records what was started, refuses a
// second run for a token as the service does, and runs a started turn's steps as
// workflows/chat-turn.ts does, without its sleeps. Import after test-route.ts. Tests only.
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import { HookConflictError } from "workflow/errors";
import { db } from "../chat-runs/test-database";
import type { Dispatch, WorkerIdentity } from "../chat-runs/types";

const mocks = vi.hoisted(() => ({ start: vi.fn(), getHookByToken: vi.fn() }));
vi.mock("workflow/api", () => ({ ...mocks, resumeHook: vi.fn() }));
export const workflowMocks = mocks;

import { advanceTurn, type TurnStep } from "./host-background";

const runs = new Map<string, WorkerIdentity>();

export function resetWorkflow() {
  runs.clear();
  mocks.getHookByToken.mockReset().mockRejectedValue(new Error("no hook"));
  mocks.start
    .mockReset()
    .mockImplementation(
      async (_workflow: unknown, [dispatch]: [Dispatch], options: { hook: { token: string } }) => {
        const { token } = options.hook;
        const owner = runs.get(token);
        if (owner) throw new HookConflictError(token, owner.workflowId);
        const workflowId = "wrun_" + randomUUID();
        runs.set(token, { ...dispatch, workflowId });
        return { runId: workflowId };
      },
    );
}

/** The Workflow runs started for a turn, oldest first. */
export const startedFor = (id: string) =>
  [...runs.values()].filter((run) => run.id === id);

/** Runs a started Workflow run until it ends, and returns what its steps said. */
export async function runWorkflow(worker: WorkerIdentity): Promise<TurnStep["state"][]> {
  const states: TurnStep["state"][] = [];
  for (let bind = true; ; bind = false) {
    const { state } = await advanceTurn(worker, bind);
    states.push(state);
    if (state !== "advance") return states;
  }
}

/** What a crash leaves once recovery is due: the host is gone, its lease and the grace are over. */
export const loseHost = (id: string) =>
  db().query(
    "UPDATE chat_runs SET lease_until=clock_timestamp(),recover_at=clock_timestamp(),delivery_until=NULL WHERE id=$1",
    [id],
  );
