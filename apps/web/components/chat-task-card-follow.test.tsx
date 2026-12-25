import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskEffect } from "@/lib/chat-approval";
import type { RunSnapshot } from "@/lib/chat-runs/types";

// The card follows its task through the real useChatTask hook and task client. Only the server
// is stubbed: the snapshot route, the progress event stream and the command route.
vi.mock("@assistant-ui/react", () => ({ useMessage: () => undefined }));

import { ChatTaskCard } from "@/components/chat-task-card";

const threadId = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
const runId = "2f6c8a1e-5b3d-4c7e-9a2f-1d4b6e8c0a35";
const path = `/api/chat/runs/${runId}`;
const sendingMessage =
  "Sending the approved invitation. SignLoop checks Google Calendar before anything else.";
const unsettled =
  "An invitation is being sent or checked. Wait for its result, check Google Calendar, or stop the task.";
const stale = "The task changed. Review the latest progress and try again.";
const busy = "Your calendar was no longer free. The invitation was not sent.";
// A change of direction can retitle the invitation; its slot and guests are fixed for the task.
const retitle = "Call it the contract kickoff instead";

const send = (
  state: TaskEffect["state"],
  summary: string,
): TaskEffect => ({
  operationId: "5c7e9a1b-3d5f-4a7c-9e1b-4d6f8a0c2e5b",
  tool: "send_invitation",
  state,
  summary,
});
/** The task once the owner approved its invitation, before the worker claims the send. */
const approved: RunSnapshot = {
  id: runId,
  threadId,
  turnId: "5b3d4c7e-9a2f-4d4b-8e8c-0a352f6c8a1e",
  version: 4,
  goalVersion: 1,
  lastSeq: 4,
  status: "working",
  message: "Decisions saved. Continuing your task.",
  input: {
    // The message only describes the meeting; the slot and guests came from the composer's fields.
    text: "Contract review call.",
    files: [],
    budgetMinutes: 30,
    calendar: {
      account: {
        id: "2b4d6f8a-0c2e-4b5d-8f1a-3c5e7a9b1d4f",
        email: "owner@studio.test",
        send: true,
      },
      mode: "invite",
      window: {
        start: "2026-12-18T14:00:00+03:00",
        end: "2026-12-18T14:30:00+03:00",
        timeZone: "Europe/Istanbul",
      },
      guests: ["client@example.test"],
    },
  },
  amendments: [],
  requirements: [],
  assumptions: [],
  files: [],
  sources: [],
  queued: null,
  remainingMs: 25 * 60_000,
  asOf: "2026-12-15T10:00:00.000Z",
  expiresAt: null,
};
/** The claim: the same version, a new message and the send in flight. */
const claimed: RunSnapshot = {
  ...approved,
  lastSeq: 5,
  message: sendingMessage,
  effects: [
    send(
      "executing",
      "Calendar invitation — sending now. SignLoop checks Google Calendar before doing anything else.",
    ),
  ],
};

const onEnd = async () => true;
const onQuotaChange = () => {};
const encoder = new TextEncoder();
/** What the server holds now, and the open progress stream, if any. */
let snapshot: RunSnapshot;
let events: ReadableStreamDefaultController<Uint8Array> | undefined;
let commands: unknown[];
let answer: () => Response;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  snapshot = approved;
  events = undefined;
  commands = [];
  answer = () => json({ error: "No command expected." }, 500);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === path && method === "GET") return json({ data: snapshot });
      if (url.startsWith(`${path}/events?after=`) && method === "GET") {
        let own!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            own = controller;
            events = controller;
          },
          cancel() {
            if (events === own) events = undefined;
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "application/x-ndjson; charset=utf-8" },
        });
      }
      if (url === `${path}/commands` && method === "POST") {
        commands.push(JSON.parse(String(init?.body)));
        return answer();
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }),
  );
});

afterEach(() => {
  // Unmount first, so the task's subscription ends before the server stub goes.
  cleanup();
  vi.unstubAllGlobals();
});

/** The server's next snapshot, announced by the progress event milestone() writes for it. */
async function publish(next: RunSnapshot) {
  await waitFor(() => expect(events).toBeDefined());
  snapshot = next;
  events!.enqueue(
    encoder.encode(
      JSON.stringify({
        seq: next.lastSeq,
        version: next.version,
        status: next.status,
        message: next.message,
        createdAt: next.asOf,
      }) + "\n",
    ),
  );
}

async function showCard() {
  render(
    <ChatTaskCard
      threadId={threadId}
      id={runId}
      onEnd={onEnd}
      onQuotaChange={onQuotaChange}
      canQueue
    />,
  );
  await screen.findByText(approved.message);
  expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
  expect(
    screen.getByRole("button", { name: "Change direction" }),
  ).toBeEnabled();
}

describe("a task card following a calendar send", () => {
  it("re-reads the task on the claim's progress event and again when the outcome becomes unknown", async () => {
    await showCard();

    await publish(claimed);
    expect(
      await screen.findByText("Sending · checking the result"),
    ).toBeInTheDocument();
    expect(screen.getByText(sendingMessage)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Pause$|Change direction/ }),
    ).not.toBeInTheDocument();

    await publish({
      ...claimed,
      lastSeq: 6,
      effects: [
        send(
          "unknown",
          "Outcome unknown. Check Google Calendar before trying again.",
        ),
      ],
    });
    expect(
      await screen.findByText("Outcome unknown · check it before trying again"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: /^Pause$|Change direction|Check Google Calendar/,
      }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(commands).toEqual([]);
  });

  it("tells the owner why a Pause that raced the claim was refused, then withdraws Pause", async () => {
    answer = () => json({ error: unsettled, code: "unsettled" }, 409);
    await showCard();
    // The claim commits before the owner presses Pause, ahead of its progress event.
    snapshot = claimed;

    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Pause" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(unsettled);
    // The refusal re-reads the task, which now shows the send.
    expect(await screen.findByText(sendingMessage)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Pause$|Change direction/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(commands).toEqual([
      {
        commandId: expect.any(String),
        expectedVersion: 4,
        action: { type: "pause" },
      },
    ]);
  });

  it("tells the owner why a change of direction that raced the claim was refused, and closes the update", async () => {
    answer = () => json({ error: unsettled, code: "unsettled" }, 409);
    await showCard();
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    await userEvent.setup({ delay: null }).type(
      screen.getByRole("textbox", { name: "Update the current task" }),
      retitle,
    );
    snapshot = claimed;

    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Apply change/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(unsettled);
    await waitFor(() =>
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument(),
    );
    // Focus the update held moves to progress, which now says the invitation is being sent.
    expect(screen.getByText(sendingMessage)).toHaveFocus();
    expect(commands).toEqual([
      {
        commandId: expect.any(String),
        expectedVersion: 4,
        action: { type: "steer", text: retitle },
      },
    ]);
  });

  it("withdraws Change direction for good, but not Pause, once the progress event shows the invitation sent", async () => {
    await showCard();
    await publish(claimed);
    await screen.findByText("Sending · checking the result");

    const confirmed =
      "Google Calendar confirmed the event and was asked to notify the approved guests.";
    await publish({
      ...claimed,
      version: 5,
      lastSeq: 6,
      status: "verifying",
      message: confirmed,
      effects: [send("succeeded", confirmed)],
    });
    expect(
      await screen.findByText(
        "The invitation was sent, so this task can’t take a new direction. Start a new task for a different invitation.",
      ),
    ).toBeInTheDocument();
    // The server accepts Pause again, but never a new direction for this task.
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /Change direction|Answer question/ }),
    ).not.toBeInTheDocument();
    expect(commands).toEqual([]);
  });

  it("closes an update that raced a refused send, and says why no new direction is possible", async () => {
    // The refusal was saved as a step, so the update carries an older version than the server's.
    answer = () => json({ error: stale, code: "stale" }, 409);
    await showCard();
    await userEvent.setup({ delay: null }).click(
      screen.getByRole("button", { name: "Change direction" }),
    );
    await userEvent.setup({ delay: null }).type(
      screen.getByRole("textbox", { name: "Update the current task" }),
      retitle,
    );
    // The send's recheck found the calendar busy, ahead of its progress event.
    snapshot = {
      ...approved,
      version: 5,
      lastSeq: 5,
      message: busy,
      effects: [send("failed", busy)],
    };

    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: /Apply change/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(stale);
    await waitFor(() =>
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument(),
    );
    // Focus the update held moves to progress, and the card says why it won't come back.
    expect(screen.getByText(busy)).toHaveFocus();
    expect(
      screen.getByText(
        "The invitation couldn’t be sent, so this task can’t take a new direction. Start a new task for a different invitation.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Change direction|Answer question/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
    expect(commands).toEqual([
      {
        commandId: expect.any(String),
        expectedVersion: 4,
        action: { type: "steer", text: retitle },
      },
    ]);
  });
});
