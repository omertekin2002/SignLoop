# Background task capacity

How background tasks stay inside Vercel's Hobby allowances, chiefly through the daily Workflow allowance that keeps Workflow events under Hobby's 50,000 a month. The numbers come from the code (section 6 names each constant and its file) and from Vercel's pages fetched on 16 December 2026 (sources at the end). Measured values from the hosted trials go in section 7.

The plan decision, the providers and the owner's checklist are in [provider-data-and-plan.md](provider-data-and-plan.md); stopping starts and retiring deployments are in [agent-loop-runbook.md](agent-loop-runbook.md).

## 1. Why tasks need a Workflow allowance

Each background task is scheduled by a Workflow run ([chat-task.ts](../apps/web/workflows/chat-task.ts)), and Vercel bills every Workflow event: 3 for a run (created, started, ended), 3 for each step, at least 1 more for each step retry, 2 for each `sleep()` and at least 2 for each hook. Hobby includes 50,000 events a month. A Hobby team that exceeds a usage limit is paused, which pauses all of its deployments, production included, and most features stay unusable until 30 days have passed.

The daily operation caps (`DAILY_OPERATIONS`) count only operations a worker claims, and many steps claim nothing: owner waits, waits for a background slot, read retry waits, starts and wakes. A 24-hour owner wait rechecked every 15 minutes, as before this change, was 96 steps, about 480 events, with no operation claimed.

## 2. The daily Workflow allowance

[workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) gives each database 250 units per UTC day (`DAILY_WORKFLOW_UNITS`), counted in the `workflow` bucket of `chat_request_budgets` with one atomic upsert per unit (no migration). It applies only on Vercel (`VERCEL=1`), the only place Workflow events are billed; local runs, CI and the test suites reserve nothing and behave as before.

**What takes a unit.** One unit is reserved before each action that creates events ([dispatch.ts](../apps/web/lib/chat-runs/dispatch.ts)):

- each scheduler step, in `advanceOnce`, before the worker runs (3 events, plus 2 when it sleeps);
- each start, in `launch`, before `start()` for a claim that still has work (the run created, started and ended, and its start Hook created and released: 5);
- each wake, in `wakeTask`, before `resumeHook` delivers an owner command.

Each unit therefore pays for at most 5 events (`EVENTS_PER_UNIT`). Three things are not charged: `handoffStep` (3 events once per 250 steps of one run; the start it makes takes a unit), the settlement of a stopped or expired run (it runs in the dispatcher's own process with no Workflow events), and the one step of each running task that finds the allowance used up (3 events, after which that Workflow run ends).

**Bound.** 250 × 5 = 1,250 events a day per database. Any 30-day window spans at most 31 UTC days, so at most 38,750 events (77.5 % of 50,000), which leaves 11,250 events for the uncharged items above.

**One database at a time.** The allowance is per database: production and each preview branch's database count separately. So at most one database has task switches on at a time. Production's task switches stay off while the hosted trials run on a preview; turning them on in production is an owner step.

**Preview override.** `CHAT_TASK_WORKFLOW_UNITS` sets a preview's units. It is honoured only when `VERCEL_ENV` is `preview` and it is an integer from 1 to 2,000 (`MAX_PREVIEW_WORKFLOW_UNITS`); anything else, and every production deployment, uses 250. The hosted trials set 2,000 for this branch's Preview only, at most 10,000 events a day, inside the trial's own cap of 10,000 Workflow events ([hosted-trials.md](hosted-trials.md)). A value below 20 refuses every new start (section 3).

**Owner waits recheck hourly.** The longest sleep between two steps, `TASK_SLEEP_CAP_MS`, is 60 minutes (it was 15), so a 24-hour owner wait costs 24 units instead of 96. Every other sleep is at most 90 seconds. An owner command wakes the run at once through its start Hook. A lost wake is recovered by the hourly sweep, because a command makes the run due for recovery within 90 seconds, so its worst-case delay stays one hour, the bound recovery already has.

## 3. When the allowance is used up

- **A running task.** Its next step only settles or parks it (`exhaustTask` in [worker.ts](../apps/web/lib/chat-runs/worker.ts)), and its Workflow run ends:
  - a stopped or expired task settles at once, as recovery would settle it;
  - a task whose time ends before it could restart (the next 00:00 UTC, plus up to 15 minutes of spread, `ALLOWANCE_JITTER_MS`) finishes now: a verified result is published, and anything else ends with "Background tasks reached today's allowance before this task could finish." and "To finish, start the task again after 00:00 UTC.";
  - any other task is parked: its status reads "Paused until 00:00 UTC. Background tasks reached today's allowance.", its scheduler is released and recovery is due at the restart time. A paused task, or one waiting for an answer, keeps its status, and recovery still settles it when its 24 hours end.
- **A start.** `launch` starts nothing and settles or parks the claimed run the same way.
- **A wake.** `wakeTask` delivers nothing and returns `pending`; the command stays in PostgreSQL for the run's next step or for recovery. Stop always works, because a stopping run settles in the dispatcher's process.
- **After 00:00 UTC.** The hourly recovery sweep restarts parked runs. Nothing new is scheduled, and nothing sweeps more often than hourly.
- **New tasks.** Accepting a task and queueing a follow-up are refused while fewer than 20 units are left today (`START_RESERVE_UNITS`), so running tasks keep room to finish. The refusal is HTTP 429 `{ "error": "Background tasks have used today's allowance. Choose a quick reply, or try again after 00:00 UTC.", "code": "exhausted" }`, and nothing is charged. `/api/usage` reports `tasks.paused: "allowance"`, and the composer shows "Background tasks have used today’s allowance. Quick replies still work." in place of the reply-mode menu. Closed starts ([agent-loop-runbook.md](agent-loop-runbook.md)) take precedence and show their own caption.

## 4. Typical use per database day

| Work | Units |
|---|---|
| The eight-vendor comparison C1 | about 20 |
| A 60-minute task | about 40 |
| A day-long owner wait | 24 |
| A 240-second long job, with `CHAT_TASK_LONG_JOBS` on (submit, about 10 probes, collect, the decision after it) | about 14 |
| An hour of waiting for a background slot | about 40 |

250 units allow roughly 6 to 12 tasks a day, the staff pilot's scale. `DAILY_OPERATIONS` (720 per owner, 7,200 for the service) stays as the claim and runaway bound: on Vercel the allowance is always reached first, because every claim happens inside a step.

## 5. Hobby allowances and the bounds in code

| Resource | Hobby allowance | Bound in code | Typical | Finding |
|---|---|---|---|---|
| Workflow events | 50,000 a month; exceeding it pauses the team for 30 days | at most 1,250 a day per database; at most 38,750 in any 31 days | section 4 | Binding; enforced in code |
| Workflow data written | 1 GB a month | opaque IDs and small enums per step; payloads deleted when a run ends (`experimental_retention: 0`) | negligible | Fits |
| Sandbox Active CPU | 5 hours a month | 12 machines a day × 45 s = 9 minutes a day, at most 4.65 hours in 31 days at full CPU | jobs about 10 s | Fits, barely; long jobs (`CHAT_TASK_LONG_JOBS`) count by lifetime, and their idle wait uses no CPU |
| Sandbox creations, concurrency, session | 5,000 a month; 10 at once; 45 minutes | at most 12 a day; at most 4 task slots; 45 s per machine (long jobs: at most 270 s plus at most 5 idle minutes) | — | Fits |
| Sandbox provisioned memory | 420 GB-hours a month | 12 a day × 2 GB × 1 billed minute = 0.4 GB-hours a day; with long jobs at most 9.5 minutes each, 3.8 GB-hours a day, 118 GB-hours a month | far less | Fits |
| Functions | 4 CPU-hours Active CPU, 360 GB-hours, 1,000,000 invocations a month | at most 250 worker steps a day per database, plus routes | — | Invocations fit; CPU and memory are measured in the hosted trials |
| Blob | 1 GB storage, 2,000 advanced and 10,000 simple operations, 10 GB transfer a month | drafts over 128 KiB are uploaded; at most 16 MiB stored per run | stored inline | Fits; the hosted trials measure it under a trial prefix |
| PostgreSQL (Neon Free) | 100 CU-hours a month; storage per plan | each hourly sweep wakes it about 5 minutes (about 15 % of compute); a running task keeps it awake | about 30 KB per run | Storage and compute confirmed in the hosted trials |
| Model tokens | owner: cost is no concern | 1,500,000 input and 240,000 output tokens per run | C1 about 16,600 / 5,400 | Runaway bounds |
| Readers | Firecrawl: at most about 100 credits of production's key in trials (owner decision); Jina preferred for bulk reads | 24 page reads, 16 fetches and 8 searches per run | — | Provider dashboards |
| Requests | — | 30 an hour per account, 1,000 a day for the service | one charge per task | Fits |

## 6. Constants

Each value below is the code's, and [workflow-allowance.test.ts](../apps/web/lib/chat-runs/workflow-allowance.test.ts) checks every row against it.

| Constant | Value | Source | Meaning |
|---|---|---|---|
| `DAILY_WORKFLOW_UNITS` | 250 | [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) | units per UTC day per database |
| `MAX_PREVIEW_WORKFLOW_UNITS` | 2,000 | [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) | the highest preview override |
| `START_RESERVE_UNITS` | 20 | [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) | units kept for running tasks; below it new starts are refused |
| `EVENTS_PER_UNIT` | 5 | [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) | the most events one unit pays for |
| `ALLOWANCE_JITTER_MS` | 900,000 | [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts) | parked runs restart within 15 minutes after 00:00 UTC |
| `TASK_SLEEP_CAP_MS` | 3,600,000 | [schedule-policy.ts](../apps/web/lib/chat-runs/schedule-policy.ts) | the longest sleep between steps (60 minutes) |
| `STEP_FAILURE_DELAYS_MS` | 5,000 / 30,000 / 120,000 | [schedule-policy.ts](../apps/web/lib/chat-runs/schedule-policy.ts) | waits after failed steps; each retry is a step and takes a unit |
| `TASK_MAX_ITERATIONS` | 250 | [chat-task.ts](../apps/web/workflows/chat-task.ts) | steps before a Workflow run hands its task to a fresh run |
| `TASK_MAX_HANDOFFS` | 6 | [chat-task.ts](../apps/web/workflows/chat-task.ts) | handoffs before recovery takes over |
| `OPERATION_MS` | 90,000 | [operations.ts](../apps/web/lib/chat-runs/operations.ts) | one operation's deadline |
| `DAILY_OPERATIONS.owner` | 720 | [admission.ts](../apps/web/lib/chat-runs/admission.ts) | claimed operations per owner per UTC day |
| `DAILY_OPERATIONS.service` | 7,200 | [admission.ts](../apps/web/lib/chat-runs/admission.ts) | claimed operations for the service per UTC day |
| `DAILY_SANDBOXES.owner` | 10 | [admission.ts](../apps/web/lib/chat-runs/admission.ts) | sandboxes per owner per UTC day |
| `DAILY_SANDBOXES.service` | 12 | [admission.ts](../apps/web/lib/chat-runs/admission.ts) | sandboxes for the service per UTC day |
| `SANDBOX_SECONDS` | 45 | [sandbox.ts](../apps/web/lib/chat-runs/compute/sandbox.ts) | one machine's lifetime |
| `TASK_LIMITS.sandboxSeconds` | 600 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | sandbox seconds per run |
| `TASK_LIMITS.storedBytes` | 16,777,216 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | bytes stored per run (16 MiB) |
| `TASK_LIMITS.inputTokens` | 1,500,000 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | model input tokens per run |
| `TASK_LIMITS.outputTokens` | 240,000 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | model output tokens per run |
| `TASK_LIMITS.pageReads` | 24 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | page reads per run |
| `TASK_LIMITS.httpFetches` | 16 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | HTTP fetches per run |
| `TASK_LIMITS.searches` | 8 | [budget.ts](../apps/web/lib/chat-runs/budget.ts) | web searches per run |
| `INLINE_CHAT_BYTES` | 131,072 | [chat-file-storage.ts](../apps/web/lib/chat-file-storage.ts) | larger drafts and files go to Blob (128 KiB) |
| `INFERENCE_POLICY.account.limit` | 30 | [inference-policy.ts](../apps/web/lib/inference-policy.ts) | requests per account per clock hour |
| `INFERENCE_POLICY.global.dailyLimit` | 1,000 | [inference-policy.ts](../apps/web/lib/inference-policy.ts) | requests for the service per UTC day |

## 7. Measured values

Recorded from Phase F hosted trial `62f8ac87` (16–17 December 2026) on Vercel previews of `feat/persistent-agent` (`CHAT_TASK_WORKFLOW_UNITS=2000` preview override, private Blob prefix `trial-62f8ac87/`, production task switches off). Heavy multi-hour blocks (`H3` W30/W60, `H4`, `H8`, `H10`, `L1`–`L4`) were deferred after primary provider usage-limit cooldowns and free-tier prompt-size rejections, so sustained-load deltas remain unmeasured; see [agent-loop-validation.md](agent-loop-validation.md#phase-f-hosted-trials) for full scenario details.

### Workflow units and events per run

| Run | Profile | Steps | Workflow units | Workflow events | Events / unit | Notes |
|---|---|---|---|---|---|---|
| `H1-3` (`spec`, 9 reads, blocked on model rejection) | `s-fc` | 16 | 17 | 38 | 2.24 | Well inside the 5-event/unit bound (§2) |
| `H2a-1` (`spec`, 16 reads, 1 takeover + steer, blocked on model limit) | `s` | 67 | 72 | 150 | 2.08 | Mechanism recovery latency 5,376 ms (`continued`) |
| `H1-1` (`spec`, 24 reads, 92× `read_source` loop, blocked) | `s-fc` | 152 | 153 | 309 | 2.02 | Worst-case observed loop; ~2.0 events/unit |

Across the first hosted batch, the preview database's daily allowance counter moved from 2,000 units remaining to 1,751 remaining (249 units consumed). Observed ratio across all recorded runs was 2.02–2.24 Workflow events per unit, confirming substantial headroom under the `EVENTS_PER_UNIT = 5` worst-case bound. All 13 ended Workflow runs confirmed `<data expired>` under `experimental_retention: 0`.

### Sandbox use (live Vercel Sandboxes)

| Scenario | Sandboxes | Measured `sandboxSeconds` | Cleanup | Outcome |
|---|---|---|---|---|
| `S1` (local reclaim) | 1 | 49.31 s wait; 0.881 s sweep | Removed and confirmed absent (`clearedAbsent: 1`, `keptFresh: 1`) | Passed |
| `H7a` (2-page WP4 browser navigation + screenshots) | ≤ 3 | 38 s | `cleanup_left: 0`; absent in `vercel sandbox list --all` | Passed (`completed`) |
| `H7b` (`/sample` capture before model rejection) | ≤ 2 | 20 s | `cleanup_left: 0`; absent in `vercel sandbox list --all` | Capture passed; follow-up blocked |
| `H6L` (long-job gate, 240 s overdue timeout) | 1 | 0 s on submit (0.78 s); 248 s charged once on collect | `cleanup_left: 0`; absent in `vercel sandbox list --all` | Failed live gate (`CHAT_TASK_LONG_JOBS` stays off); 0 model decisions during 4-min probe wait |

### Readers and Blob

- **Firecrawl credits:** 43 credits spent in total across reader conformance (`RC`, 18 credits across 2 passes) and `H1` (`H1-1` `mixed: 17 of 24 via Firecrawl`; `H1-3` `mixed: 8 of 9 via Firecrawl`), leaving 884 of 1,000 monthly credits (inside the 100-credit trial hard stop). Five of eight concurrent Firecrawl scrapes returned 429 in `RC` (F14).
- **Jina Reader:** `H2a-1` completed 16 of 16 reads via Jina at 0 Firecrawl credits.
- **Private Blob (`H5`):** 24-section notes staged under `trial-62f8ac87/chat-workspace/`, authenticated `head` 200, anonymous `GET` non-2xx, export ZIP verified, and thread deletion + cron flush removed all objects (`0` left).

### Team Hobby baseline snapshot and unmeasured items

- **Baseline snapshot (17 December 2026, before heavy blocks):** Workflow events 100 / 50,000; Functions 4,578 invocations / 1,000,000, 0.2 CPU-hours / 4, 1.8 GB-hours / 360; Sandboxes 20 creations / 5,000, 10 CPU-minutes / 300; Neon 0 CU-hours / 100.
- **Deferred (not yet measured on hosted infrastructure):** per-task function Active CPU and GB-hours delta during 30/60-minute workloads (`H3` W30/W60), Neon compute under sustained multi-task concurrency, and `H4` P-vs-S read-phase latency ratio.

## 8. Plan and other notes

- **No commercial use** is planned (owner, 16 December 2026), so the Hobby terms are met and the plan does not change ([provider-data-and-plan.md](provider-data-and-plan.md)).
- **The synthetic Workflow probe** ([runtime-probe.ts](../apps/web/workflows/runtime-probe.ts)) is off in production. Each probe run is started by an operator on a preview and is outside the allowance.
- **Exceeding any Hobby allowance** pauses the team: every deployment stops, production included, for up to 30 days. That is why the allowance is enforced in code rather than watched on a dashboard.

## 9. Unified turns

Ceilings of a unified turn (`CHAT_TASK_TURNS`), all in [limits.ts](../apps/web/lib/chat-turns/limits.ts) and checked row by row by [limits.test.ts](../apps/web/lib/chat-turns/limits.test.ts). They stop a runaway turn; owners never choose them. A turn at a ceiling gets one last step without tools, ends **partial** and offers **Keep working**. A turn that ends in its request uses no Workflow units.

**Background turns** (`CHAT_TASK_TURN_HANDOFF`) use the same daily allowance as tasks: one unit for each Workflow start and one for each step, and a step is one segment. A turn that ends in its first background segment costs 2 units. A 60-minute turn costs about 14 to 19: one start, then a segment each 200 to 270 seconds after the first 150 seconds in the request. A lost host, or a wait for a slot after the run had started, adds one start. Waiting costs nothing, because no Workflow run stays open. A step makes at most 3 events, or 5 with the sleep after a failed one, so `EVENTS_PER_UNIT` holds. With 250 units a day about 13 such hours of work fit, shared with tasks. When the units are used up, a turn waits until 00:00 UTC plus up to 15 minutes, its reader is told so, and whatever looks first after that goes on with it: an open page, the alarm or the hourly sweep.

**The alarm** ([apps/turn-alarm](../apps/turn-alarm/README.md)) costs one Worker request when a turn is accepted, continued or handed over, then about one call every two minutes while it works and one an hour after it ends. Cloudflare's free allowance is 100,000 requests and rows written a day.

**A waiting turn's viewer** asks after 5, 10, 20 and 30 seconds, its stream ends after a minute, and the page asks again after 1, 2, 4, 8 and then every 15 minutes, or when the turn goes on, so the database can go to sleep.

| Value | Constant | Meaning |
|---|---|---|
| 3,600,000 | `TURN_LIMITS.activeMs` | a turn works for 60 minutes; waiting does not count |
| 240 | `TURN_LIMITS.steps` | engine steps per turn |
| 300 | `TURN_LIMITS.modelCalls` | model steps started, lost ones included |
| 6,000,000 | `TURN_LIMITS.inputTokens` | model input tokens per turn |
| 400,000 | `TURN_LIMITS.outputTokens` | model output tokens per turn |
| 40 | `TURN_LIMITS.searches` | web searches per turn |
| 120 | `TURN_LIMITS.pageReads` | page reads per turn |
| 80 | `TURN_LIMITS.httpFetches` | HTTP fetches per turn |
| 10 | `TURN_LIMITS.images` | generated images per turn |
| 12 | `TURN_LIMITS.flatSteps` | steps without anything new before the model is told |
| 4 | `TURN_LIMITS.flatStepsAfterNote` | further such steps before it must answer |
| 3 | `TURN_LIMITS.identicalCalls` | the same call of one of SignLoop's own tools; the next is refused |
| 40 | `TURN_LIMITS.segments` | requests and Workflow steps that may work on one turn |
| 12 | `TURN_LIMITS.steers` | messages the owner may add to one reply |
| 86,400,000 | `TURN_LIMITS.ownerWaitMs` | a request or question waits a day for the owner; then the turn ends with what it has |
| 2 | `TURN_LIMITS.repairs` | times an answer that claims something SignLoop did not do is sent back |
| 3 | `LONG_WORK.freeCalls` | with **Ask before long work** on: searches, reads, requests, images and files before a plan must be started |
| 3 | `LONG_WORK.planItems` | with it on: a plan this long is shown to the owner at once |
| 5 | `MAX_QUEUED` | messages waiting in one chat |
| 120 | `QUEUE_RETRY_SECONDS` | a queued message that found no room, or turns closed, is tried again |
| 3 | `TURN_LIMITS.faults` | lost hosts and abandoned steps in a row before the turn ends with what it has |
| 604,800,000 | `TURN_LIMITS.continuationMs` | **Keep working** stays usable for 7 days |
| 240 | `TURN_REPLAY.messages` | messages a resumed segment replays |
| 400,000 | `TURN_REPLAY.characters` | serialized size of that replay |
| 3 | `TURN_ADMISSION.accountTurns` | unfinished turns per account; one per chat |
| 32 | `TURN_ADMISSION.serviceTurns` | unfinished turns for the service |
| 4 | `TURN_ADMISSION.accountSlots` | replies, analyses, task attempts and turns at work at once, for an owner of turns; everyone else keeps 2 |
| 2 | `TURN_ADMISSION.backgroundSlots` | of those, background segments; a third turn waits |
| 150,000 | `INLINE_HOST.softMs` | a turn in its request pauses at the next step after this |
| 270,000 | `INLINE_HOST.hardMs` | whatever still runs is aborted |
| 30,000 | `INLINE_HOST.detachedMs` | with no reader left, a segment this old hands over at its next step |
| 330 | `INLINE_HOST.slotSeconds` | a slot outlives the 300-second function |
| 300,000 | `BACKGROUND_HOST.functionMs` | a step's time where the platform names no deadline |
| 100,000 | `BACKGROUND_HOST.softReserveMs` | this long before the deadline a segment pauses at its next step |
| 30,000 | `BACKGROUND_HOST.hardReserveMs` | this long before the deadline whatever still runs is aborted |
| 330 | `BACKGROUND_HOST.slotSeconds` | as in the request |
| 40,000 | `APPROVED_SEND.requestMs` | with less time left, a host leaves an approved search or address to the next one, before the approval is used |
| 165,000 | `APPROVED_SEND.imageMs` | the same for an approved image |
| 240,000 | `MAX_DEFERRED_MS` | the longest a tool call may need and still be put off to a fresh host |
| 30 | `TURN_DISPATCH.deliverySeconds` | one dispatcher at a time may try to start a turn |
| 60 | `TURN_DISPATCH.claimSeconds` | a started or continuing Workflow run has this long to take its turn |
| 300 | `TURN_DISPATCH.maxBackoffSeconds` | the longest pause between failed starts |
| 120 | `TURN_DISPATCH.capacitySeconds` | a turn waiting for a slot looks again, if nothing woke it before |
| 8 | `TURN_DISPATCH.batch` | turns claimed per query of the sweep |
| 120 | `TURN_LEASE.seconds` | a lease without renewal |
| 30,000 | `TURN_LEASE.renewMs` | between renewals; each checkpoint also renews |
| 2,000 | `TURN_LEASE.watchMs` | between checks that the host still holds its turn |
| 15 | `TURN_LEASE.graceSeconds` | recovery is due this long after a lease ends |
| 0.8 | `WRAP_UP_AT` | share of the active time after which the model is asked to finish |
| 5,000 | `NOTICE.graceMs` | a focused page has this long to say it shows the chat before a notification is sent |
| 5,000 | `NOTICE.sendMs` | one request to a push service |
| 7,200 | `NOTICE.maxAgeSeconds` | older news is not sent any more |
| 86,400 | `NOTICE.ttlSeconds` | how long a push service keeps a message for a device that is off |
| 8 | `NOTICE.batch` | notifications one sweep makes up for |
| 10 | `NOTICE.browsers` | browsers of one account that get them; one more replaces the oldest |
| 200 | `ACTIVITY.threads` | newest chats whose state the chat list asks for |
| 180 | `ACTIVITY.busySeconds` | how long after its host's lease a turn still counts as being worked on |
| 400 | `EVENT_FLUSH_MS` | streamed text is saved at least this often |
| 15,000 | `HEARTBEAT_MS` | between keep-alive lines on a quiet stream |
| 3,600 | `EVENT_RETENTION_SECONDS` | a finished turn's event log is deleted after an hour |
| 1,000 | `TURN_FOLLOW.pollMs` | a viewer's reads while the turn works |
| 5,000 | `TURN_FOLLOW.waitingPollMs` | the first pause while it waits, doubled each time |
| 30,000 | `TURN_FOLLOW.maxWaitingPollMs` | up to this |
| 60,000 | `TURN_FOLLOW.waitingStreamMs` | then the stream ends, except for a turn that waits for a slot |
| 270,000 | `TURN_FOLLOW.streamMs` | the longest viewer stream |
| 500 | `TURN_FOLLOW.batch` | events per read |

**Pages left open.** Each read wakes Neon, which then stays awake for about five minutes, so a page's repeated reads decide how much of the 100 compute hours a month they use (about 400 hours awake at 0.25 CU). The chat list asks every 10 seconds while a turn is being worked on, when the database is awake anyway. Otherwise it asks 1, 3, 7 and 15 minutes after the last news and then every 15 minutes, but only while there was input, focus or news in the last 20 minutes (`AWAY_MS` in [presence.ts](../apps/web/lib/presence.ts)). A hidden tab does not ask.

| A visible page that nobody is at | Database awake because of it |
| --- | --- |
| Until phase 10's review: every 15 minutes, for ever | about 20 minutes an hour, 240 hours a month for one window |
| Now: 5 reads in the first 15 minutes, then none | about 17 minutes once |

A page that shows a waiting reply keeps to the same rule, with one more read at the time the reply said it goes on. The hourly allowance (`/api/usage`) is read once more after everyone left. The first input, focus or return to the tab asks at once. A page someone uses all day still asks every 15 minutes.

## 10. The Python workspace

Limits of `CHAT_TASK_TURN_PYTHON`, all in [limits.ts](../apps/web/lib/python-workspace/limits.ts) and checked row by row by [limits.test.ts](../apps/web/lib/python-workspace/limits.test.ts). Times are in milliseconds and sizes in bytes unless the name says otherwise.

A machine is counted before it is created: one creation, five minutes of 4 GB, and each cell's own time limit on both processors as processor time. The receipt of a cell settles the difference with what it used, also when another host reads it; without a receipt the charge stays. Removing a machine gives back the time it had left. Machines of saved tasks and browser pages use the same allowances and are counted from their daily budget. At 420 GB-hours, about 105 hours of one machine fit in a month. The count begins again on the first of a month (UTC). Vercel counts 30 days from the first use, so its own limit can come sooner.

| Value | Constant | What it limits |
| ---: | --- | --- |
| 2 | `WORKSPACE.vcpus` | Processors of a machine |
| 4,096 | `WORKSPACE.memoryMb` | Its memory, in MB |
| 300,000 | `WORKSPACE.idleMs` | How long a machine stays after its last cell |
| 2,400,000 | `WORKSPACE.recycleMs` | Age past which no further cell starts on it. The platform ends it at 45 minutes |
| 25,000 | `WORKSPACE.setupMs` | Reserved to create, check and prepare a machine |
| 15,000 | `WORKSPACE.finishMs` | Reserved to end a cell, read its receipt and save its files |
| 180,000 | `WORKSPACE.launchGraceMs` | When clean-up of a launch that never confirmed is due |
| 60,000 | `WORKSPACE.cleanupSlackMs` | When clean-up is due after a machine should have ended |
| 60 | `CELLS.defaultSeconds` | Time limit of a cell |
| 200 | `CELLS.maxSeconds` | The longest one it may ask for |
| 65,536 | `CELLS.codeBytes` | Code of one cell |
| 60 | `CELLS.perTurn` | Cells of one reply |
| 2,700 | `CELLS.turnSeconds` | Machine time of one reply |
| 3 | `CELLS.sameFailure` | Equal failures in a row before the same code is refused |
| 2,000 | `CELLS.perOwnerDay` | Cells of one owner in a UTC day |
| 12,288 | `CELLS.modelHeadBytes` | Output the model reads: from the start |
| 4,096 | `CELLS.modelTailBytes` | … and from the end |
| 4,096 | `CELLS.outputEventBytes` | One live output event |
| 65,536 | `CELLS.outputBytes` | Live output of a cell in all |
| 10 | `CELLS.viewedImages` | Pictures the model may look at in one reply |
| 2,000 | `CELLS.imagePixels` | Longest side of a chart or a viewed picture |
| 3,145,728 | `CELLS.imageBytes` | Size of a viewed picture |
| 4 | `WORKSPACES.livePerOwner` | Machines of one owner at once |
| 8 | `WORKSPACES.liveService` | Machines of the service at once |
| 100 | `WORKSPACES.createdPerOwnerDay` | New machines of one owner in a UTC day |
| 65,536 | `FILES.inlineBytes` | Kept in PostgreSQL. Larger files go to R2 |
| 67,108,864 | `FILES.fileBytes` | One file |
| 209,715,200 | `FILES.threadBytes` | All versions of all files of a chat, its attachments and what is still being saved |
| 5,368,709,120 | `FILES.totalBytes` | Everything in R2, objects waiting to be deleted included |
| 5,000 | `FILES.perThread` | Files of a chat |
| 2,000 | `FILES.stagedPerCell` | Files brought to a machine before one cell |
| 64 | `FILES.savedPerCell` | Files saved after one cell |
| 33,554,432 | `FILES.uploadBytes` | One attachment for the workspace |
| 4,194,304 | `FILES.uploadPartBytes` | One request of an attachment |
| 1,548,288,000 | `MONTHLY.vm_mb_seconds` | Memory time a month: 420 GB-hours |
| 18,000,000 | `MONTHLY.vm_cpu_ms` | Processor time a month: 5 hours |
| 5,000 | `MONTHLY.vm_creations` | New machines a month |
| 0.8 | `MONTHLY_WARN` | Share of any of the three at which owners are told |
| 0.95 | `MONTHLY_STOP` | … and at which no new machine starts |

## 11. Shared files

Limits of `CHAT_TASK_TURN_FILES` and `CHAT_TASK_TURN_REVIEW`, all in [limits.ts](../apps/web/lib/turn-files/limits.ts) and checked row by row by [reading.test.ts](../apps/web/lib/turn-files/reading.test.ts). Times are in milliseconds and sizes in bytes unless the name says otherwise.

A shared file and the workspace version it was made from are one object in R2, so sharing takes no more room there. Without R2, shared files over 64 KiB go to Vercel Blob, normally one upload each: another host uses an object that is there, and otherwise makes its own attempt, which counts too. Room is taken before each. A PDF preview starts a machine of its own for some seconds and counts towards the allowances of section 10, one creation each, with the processor time of both its cores; at most three run at once.

| Value | Constant | What it limits |
| ---: | --- | --- |
| 10 | `SHARING.perReply` | Files a reply shares from the workspace. `create_file` adds at most two |
| 500 | `SHARING.perThread` | Versions of reply files in a chat |
| 4 | `SHARING.refs` | Versions one message may name |
| 60,000 | `SHARING.callMs` | One call that shares files |
| 1,000 | `SHARING.blobUploadsPerMonth` | Uploads to Blob in a calendar month (UTC), without R2 |
| 734,003,200 | `SHARING.blobBytes` | Everything known to be in Blob, contracts included, past which no shared file goes there |
| 20 | `PREVIEWS.sheets` | Sheets of a workbook in its preview |
| 500 | `PREVIEWS.rows` | Rows of each |
| 50 | `PREVIEWS.columns` | Columns of each |
| 200 | `PREVIEWS.cellCharacters` | Characters of a cell |
| 200,000 | `PREVIEWS.textCharacters` | Characters of a text or XML file |
| 8,388,608 | `PREVIEWS.scanBytes` | Bytes of a CSV read to show its first rows |
| 2,000 | `PREVIEWS.outlineLines` | Lines of a document's or presentation's outline |
| 3,145,728 | `PREVIEWS.bytes` | One stored preview |
| 20 | `PREVIEWS.pages` | Pages of a PDF that are drawn |
| 524,288 | `PREVIEWS.pageBytes` | One drawn page |
| 1,400 | `PREVIEWS.pagePixels` | Its longest side |
| 60 | `PREVIEWS.renderSeconds` | Drawing one PDF |
| 100 | `PREVIEWS.rendersPerOwnerDay` | Machines one owner's previews start in a UTC day |
| 30 | `PREVIEWS.keepDays` | Days a preview is kept |
| 12 | `CHECKS.figures` | Figures a reply lists as found in program output |
| 3 | `CHECKS.reviewPlanItems` | Steps of a plan from which the second reader checks a reply |
| 90,000 | `CHECKS.reviewMs` | Its one model call |
| 4,096 | `CHECKS.reviewOutputTokens` | What it may write |
| 20,000 | `CHECKS.reviewFileCharacters` | What it reads of one file |
| 80,000 | `CHECKS.reviewCharacters` | … and of all files |

## 12. Files fetched into the workspace

Limits of `CHAT_TASK_TURN_DOWNLOADS`, all in [download-limits.ts](../apps/web/lib/python-workspace/download-limits.ts) and checked row by row by [downloads.test.ts](../apps/web/lib/python-workspace/downloads.test.ts). Times are in milliseconds and sizes in bytes.

The server holds a file in memory while it looks at it, one at a time in a reply. The file then counts towards the storage of section 10, and without R2 only files up to `FILES.inlineBytes` can be kept.

| Value | Constant | What it limits |
| ---: | --- | --- |
| 20 | `DOWNLOADS.perTurn` | Files of one reply. Each is also one of its `TURN_LIMITS.pageReads` |
| 67,108,864 | `DOWNLOADS.fileBytes` | One file, as its server declares it and as it arrives, after decompression |
| 5 | `DOWNLOADS.redirects` | Redirects followed, each to an address that is checked first |
| 60,000 | `DOWNLOADS.fetchMs` | From the first request to the last byte |
| 40,000 | `DOWNLOADS.saveMs` | Looking at the bytes and saving them |
| 5,000 | `DOWNLOADS.leastMs` | With less time left than this, nothing is requested |
| 1,024 | `DOWNLOADS.previewBytes` | What the model is shown of a text file |

## 13. Visuals

Limits of `CHAT_TASK_TURN_VISUALS`, all in [chat-visuals.ts](../apps/web/lib/chat-visuals.ts) and checked row by row by [check.test.ts](../apps/web/lib/visuals/check.test.ts). A page lies in PostgreSQL as text, at most about 600 KB after it is written out again, and usually a few.

| Value | Constant | Bounds |
| ---: | --- | --- |
| 100,000 | `VISUAL_LIMITS.html` | Characters of one page |
| 120 | `VISUAL_LIMITS.title` | Characters of its title |
| 2,000 | `VISUAL_LIMITS.description` | Characters of what it says in words |
| 6 | `VISUAL_LIMITS.perReply` | Visuals of one reply |
| 100 | `VISUAL_LIMITS.perChat` | Visuals of one chat |

## Sources

Fetched on 16 December 2026: [Workflow pricing and limits](https://vercel.com/docs/workflows/pricing) (updated 16 September 2026); [Hobby plan](https://vercel.com/docs/plans/hobby) (updated 12 November 2026); [Sandbox pricing and quotas](https://vercel.com/docs/sandbox/pricing) (updated 10 September 2026). Blob, Functions and Neon figures as recorded in [provider-data-and-plan.md](provider-data-and-plan.md) on the same day.
