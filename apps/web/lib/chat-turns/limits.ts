import { TURN_ACCOUNT_CONCURRENCY } from "@/lib/inference-policy";
import { localMs } from "@/lib/local-timing";

// Ceilings of a unified turn: runaway protection, never a choice the owner makes. limits.test.ts
// checks every value against the table in docs/agent-loop-capacity.md; change them together.

export const TURN_LIMITS = {
  /** Wall time less the time the turn waited (chat_runs.frozen_at). */
  activeMs: 60 * 60_000,
  steps: 240,
  /** Provider steps started, counting ones whose result was lost. */
  modelCalls: 300,
  inputTokens: 6_000_000,
  outputTokens: 400_000,
  searches: 40,
  pageReads: 120,
  httpFetches: 80,
  images: 10,
  /** Steps in a row that add no evidence, file or plan change before the model is told. */
  flatSteps: 12,
  /** Further flat steps before the turn must answer. */
  flatStepsAfterNote: 4,
  /** The same call of one of SignLoop's own tools; the next one is refused. */
  identicalCalls: 3,
  segments: 40,
  /** Messages the owner may add to one reply. */
  steers: 12,
  /** How long a request or question waits for the owner before the turn ends with what it has. */
  ownerWaitMs: 24 * 60 * 60_000,
  /** Times an answer that claims something SignLoop did not do is sent back. */
  repairs: 2,
  /** Hosts lost and steps abandoned before the turn ends with what it has. */
  faults: 3,
  /** How long "Keep working" stays on a reply that stopped at a limit. */
  continuationMs: 7 * 24 * 60 * 60_000,
} as const;

/** Of the active time, the share after which the model is asked to finish. */
export const WRAP_UP_AT = 0.8;

/** With "ask before long work" on, what a reply may do before its plan must be started: this many
 * searches, page reads, requests, images and files. A plan this long is shown at once. */
export const LONG_WORK = { freeCalls: 3, planItems: 3 } as const;

/** Messages waiting in one chat. chat_thread_queue holds at most this many. */
export const MAX_QUEUED = 5;
/** When a queued message that found no room, or turns closed, is tried again. */
export const QUEUE_RETRY_SECONDS = 120;

/** The replay a resumed segment may send, in place of the short excerpts of earlier turns. */
export const TURN_REPLAY = { messages: 240, characters: 400_000 } as const;

export const TURN_ADMISSION = {
  /** Turns not yet finished, waiting ones included. */
  accountTurns: 3,
  serviceTurns: 32,
  /** Turns being worked on, shared with replies, analyses and tasks. */
  accountSlots: TURN_ACCOUNT_CONCURRENCY,
  backgroundSlots: 2,
} as const;

/** The request host: pause at the next step after `softMs`, abort whatever runs at `hardMs`. Vercel
 * ends the function at 300 seconds. */
export const INLINE_HOST = {
  softMs: 150_000,
  hardMs: 270_000,
  /** With no reader left, a segment hands over at the next step once it has run this long. */
  detachedMs: 30_000,
  /** Longer than any request, so a slot never needs renewing. */
  slotSeconds: 330,
} as const;

/** The background host counts back from the end of its function, because one invocation can run
 * several Workflow steps: a fresh one pauses after 200 seconds and aborts at 270. */
export const BACKGROUND_HOST = {
  functionMs: 300_000,
  softReserveMs: 100_000,
  hardReserveMs: 30_000,
  slotSeconds: 330,
} as const;

/** With less time than this left, a host leaves an approved request to the next one, before the approval is
 * used: the engine's limit for the request, and some to save the result. */
export const APPROVED_SEND = { requestMs: 40_000, imageMs: 165_000 } as const;

/** The longest a tool may need, its margins included, and still be handed to a fresh host. */
export const MAX_DEFERRED_MS = 240_000;

/** Starting background work, and trying again when nothing confirms it. */
export const TURN_DISPATCH = {
  /** One dispatcher at a time may try to start a turn. */
  deliverySeconds: 30,
  /** A started or continuing Workflow run has this long to take its turn. */
  claimSeconds: 60,
  /** Failed starts are retried after 30, 60, 90… seconds, at most this. */
  maxBackoffSeconds: 300,
  /** A turn waiting for a slot is woken when one is freed; this covers a missed wake. */
  capacitySeconds: 120,
  /** Turns claimed per query of the sweep. */
  batch: 8,
} as const;

/** How long a finished turn's event log stays for readers that are behind. */
export const EVENT_RETENTION_SECONDS = 3_600;

/** Lease renewals, and how often a host checks that it still holds its turn. */
export const TURN_LEASE = {
  seconds: 120,
  renewMs: 30_000,
  watchMs: 2_000,
  /** Recovery is due this long after a lease runs out. */
  graceSeconds: 15,
} as const;

/** Notifications about a turn (notices.ts). */
export const NOTICE = {
  /** A page that shows the chat has this long to say so before anything is sent. */
  graceMs: 5_000,
  /** One request to a push service. */
  sendMs: 5_000,
  /** Older news is not sent any more: only a sweep can find it this late. */
  maxAgeSeconds: 7_200,
  /** How long a push service keeps a message for a device that is off. */
  ttlSeconds: 86_400,
  /** Turns whose notification one sweep makes up for. */
  batch: 8,
  /** Browsers of one account. One more replaces the oldest. */
  browsers: 10,
} as const;
/** The chat list's states (GET /api/chat/threads/activity). */
export const ACTIVITY = {
  /** The newest chats that are looked at. */
  threads: 200,
  /** A turn counts as being worked on until its host has been gone for this long. */
  busySeconds: 180,
} as const;

export const EVENT_FLUSH_MS = 400;
export const HEARTBEAT_MS = 15_000;

/** A viewer's stream (GET /api/chat/runs/[id]/events). It ends before the route's 300 seconds. */
export const TURN_FOLLOW = {
  pollMs: 1_000,
  /** A waiting turn is asked about less and less often. */
  waitingPollMs: 5_000,
  maxWaitingPollMs: 30_000,
  /** Then the stream ends, and the page asks again later and later (use-chat-turn.ts), because every
   * read keeps the database awake. Not while it waits for a slot, which other work is about to free. */
  waitingStreamMs: 60_000,
  streamMs: 270_000,
  batch: 500,
} as const;

// What a local test server may shorten (lib/local-timing.ts). Unset, or on Vercel, these are the
// constants above.

/** INLINE_HOST.detachedMs. */
export const inlineDetachedMs = () =>
  localMs(
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- a local test server's option, not a build input
    process.env.CHAT_TURN_DETACHED_MS,
    INLINE_HOST.detachedMs,
    250,
  );

/** TURN_FOLLOW.pollMs. */
export const turnFollowPollMs = () =>
  localMs(
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- a local test server's option, not a build input
    process.env.CHAT_TURN_FOLLOW_POLL_MS,
    TURN_FOLLOW.pollMs,
    50,
  );

/** TURN_FOLLOW.waitingPollMs. */
export const turnFollowWaitingPollMs = () =>
  localMs(
    // eslint-disable-next-line turbo/no-undeclared-env-vars -- a local test server's option, not a build input
    process.env.CHAT_TURN_FOLLOW_WAITING_POLL_MS,
    TURN_FOLLOW.waitingPollMs,
    100,
  );
