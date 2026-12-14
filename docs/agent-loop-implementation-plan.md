# Implementation plan for persistent SignLoop chat

**Proposed for the web app · 14 December 2026 · [Baseline `00cbf1a`](https://github.com/omertekin2002/SignLoop/tree/00cbf1adbcee17efd2c4b8c0a208860e52eb46b6) · [Research and tool inventory](agent-loop-research.md)**

**The user should be able to lock their phone, change one requirement later and come back to a checked result.** A saved task keeps working while it has a useful, authorized next step and enough remaining budget. Only the server can mark it complete. The model can propose a result, explain a problem or request help.

The first release covers general research and two files in signed-in, saved chats. Build tool selection, persistence, verification and recovery together before expanding what the agent can do. Keep short requests fast, the existing contract workflow available and the public gateway compatible.

[First release](#first-release) · [Completion rule](#completion-rule) · [Build order](#build-order) · [Runtime and storage](#runtime-and-storage) · [Controls and limits](#controls-and-limits) · [Release tests](#release-tests)

## First release

Use the existing composer. In a saved chat, ask the following.

> Compare these eight scheduling products for 12 people. Check the monthly prices against the vendors’ websites. Give me a comparison table and a one-page PDF with your recommendation. Mark unavailable prices as unknown.

1. Show the interpreted requirements and the available time in one expandable card. Begin with eight controlled vendor pages, one inaccessible. Use a Markdown table saved as TXT and a PDF so the first experiment needs no spreadsheet runtime.
2. Close the phone after three sources. Kill the worker after a fourth read and before the next model call. Recover from the last committed result, preserving usage and source IDs.
3. From another device add “Only recommend products with a confirmed free trial.” Keep all eight rows. Invalidate the eligibility check, recommendation and dependent files. Reuse still-valid prices.
4. Script the first candidate to omit the PDF and confuse annual and monthly billing in one row. The server must reject both defects, direct the next attempt to that row and the missing file, and rerun affected checks.
5. Reopen both files as the owner. Verify eight unique rows, 12-seat calculations, evidence per price, one documented unknown, the trial condition and a one-page recommendation that agrees with the table. Publish one final reply with both links and the limitation.

Repeat without permission to leave a price unknown. The same inaccessible source must prevent a verified finish if other permitted sources cannot resolve it. Repeat with a fully correct first attempt. That run must finish immediately after checking, with no extra work to fill the time.

## Completion rule

### Represent what the user asked for

Persist the original request and authenticated amendments verbatim. Compile a small, versioned list of requirements. Each has a stable ID, a link to the instruction that introduced it, acceptance criteria, required evidence, dependencies and any **user-permitted** exception. Keep assumptions and optional improvements separate. The model can change its working checklist through `update_plan`. Only an authenticated user change can relax an explicit obligation.

Before starting the work, check coverage against the actual request, including counts, exclusions, output formats, recipients and words such as “draft” or “only.” Repeat that comparison before publishing. This catches an incomplete plan that would otherwise pass all its own checks. Ask about material ambiguity when independent work runs out. Show assumptions for small, reversible choices.

| Example requirement | Proof the application checks | Failure sent back to the worker |
|---|---|---|
| Compare eight products | Eight distinct requested IDs, one row each, required columns present in the exported file | “Vendor F is missing. G occurs twice.” |
| Quote a monthly price for 12 | Source ID, captured passage, plan, currency, billing period, seat rules and independently recomputed cost | “Row 6 uses an annual commitment. Find the monthly option or document why unavailable.” |
| Recommend only a trial product | Trial evidence associated with the selected plan and current goal version | “The selected plan offers a demo. A free trial is unconfirmed.” |
| Deliver a one-page brief | Reopened PDF bytes, correct page count, readable text, matching figures and an authorized download | “The brief is two pages. Shorten it and export again.” |
| Perform an approved change | Exact approved operation, target revision, receipt and authoritative read-back when available | “No receipt. Reconcile the pending operation before continuing.” |

A check records the requirement, goal version, input and output versions, verifier version, result, evidence references and corrective feedback. A changed dependency makes downstream checks stale. Keep reusable evidence, then issue fresh verdicts for the new goal. Each required item must have a current pass or a documented exception that satisfies the user’s wording.

### Decide whether to continue

Use deterministic checks first. Give a separate, read-only reviewer the current request, rubric, actual candidate and relevant evidence for questions of meaning or writing quality. Require specific reasons for a failed item. The reviewer cannot edit requirements, call write tools or override failed mechanical checks. For subjective work, say which criteria were reviewed. A claim about an unobservable outcome, such as whether a recipient liked a proposal, remains unconfirmed.

| Result | Next action |
|---|---|
| All obligations satisfied | Recheck the goal, commands, file versions, authorization and receipts under lock. Commit the answer, checked file references, final event and terminal status together. |
| Evidence missing, output broken or answer premature | Select the smallest unresolved item. Load relevant tools, perform a different useful action, save progress and check again automatically. |
| Verifier unavailable or inconclusive | Retry a transient failure within budget. Try another independent check. Keep the item unverified if neither succeeds. |
| Waiting on a job or service | Save its handle and next wake time. Release the slot. Wake on completion, a bounded timer or user input. |
| Waiting on the owner | Finish independent work first. Ask one concrete question or show the exact approval. Sleep until a decision, Stop or expiry. |
| An item is impossible, denied or unsafe | Continue unaffected work. Identify what would unblock the remaining item. |
| No viable next step or no remaining budget | Return verified portions as **Partial**, or **Blocked** if nothing useful can be delivered. Preserve a checkpoint and name the unmet requirements. |
| Cancelled or unrecoverable system failure | Stop dispatch. Reconcile already-started operations and show their actual outcome. Finish as **Cancelled** or **Failed**. |

A normal model stop, a completed checklist, a passing exit code and an empty work queue each trigger a check. None can authorize success alone. In particular, reject an empty requirement set, stale checks, a missing requested file, an unresolved effect or an approval still needed for the goal. A rejected attempt never becomes the final answer.

## Build order

Treat each numbered change as a reviewable unit. Start on a new branch from current main. Each phase ends with a demo and recorded validation results. Keep new capabilities off by default until their own tests pass.

| Phase | Changes | What becomes usable |
|---|---|---|
| A. Select tools and measure | 1–2 | General chat gets relevant tools. A test can catch false success. |
| B. Run and verify in the background | 3–6 | One saved task survives a disconnect, corrects its work and delivers verified files. |
| C. Expand the workspace | 7–8 | Editable files, sandboxed Python and JavaScript, spreadsheets and tests. |
| D. Interact with the outside world | 9–11 | Isolated browsing, recoverable approvals and a first connected app. |
| E. Delegate selectively | 12 | Read-only specialists can contribute evidence to one coordinated result. |

### A. Select tools and measure

**1. Baseline and acceptance fixtures.** Extend the [agent evals](../apps/web/evals/agent/agent.test.ts) and [outcome scorer](../apps/web/evals/agent/score.ts). Add frozen sources, expected files, a scripted early stop, a mixed read and approval request interrupted before dispatch, one ambiguous request, a prose-only task and an independent grader that reads actual outputs. Capture model calls, tool selection, retries, elapsed time, resource use and false success. Run the same cases against today’s chat. Preserve the existing approval, injection and quotation cases.

**2. Dynamic tool discovery.** Build a web registry alongside the [chat binding](../apps/web/lib/chat.ts). Describe each tool’s purpose, data scope, effect, approval policy, cost and result shape. Use the engine’s existing [step preparation](../packages/chat-engine/src/chat.ts) with an opt-in selection hook and the SDK’s [`activeTools` option](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling). Filter definitions, instructions and executable implementations together. Limit discovery to authorized tools, with a small `find_tools` fallback if an allowed capability was missed. Revalidate each dispatch, including calls restored from history. Keep the existing quote repair restriction and the last-step rule on the short path.

**Pass when** “write a haiku” exposes no contract tools and needs no additional planning call. A later explicit agreement request finds the right tools. A malicious page cannot widen scope. Preserve protection of previously seen private text even when its source tool is now hidden.

### B. Run and verify in the background

**3. Prove runtime compatibility.** In the web workspace, prototype a read-only Workflow with synthetic data. Wrap the existing [Next config](../apps/web/next.config.js) with `withWorkflow` and exclude only `/.well-known/workflow/` from the [WorkOS proxy](../apps/web/proxy.ts) as the [Next.js integration guide](https://workflow-sdk.dev/docs/getting-started/next) requires. Test unauthorized requests to application routes separately. Check a local build, preview deployment, delayed wake, process loss, repeated start and a provider fallback. Inspect recorded workflow inputs, outputs and errors for private data.

**4. Persist the task and admit it once.** Implement the [run records](#store-recoverable-state), including an action ledger for reads and a transactional dispatch outbox. Add worker claims and a safe final-message transaction beside [saved turn persistence](../apps/web/lib/server-db.ts). Test duplicate submission, lease expiry, deletion and quota races in PostgreSQL before enabling model work. Include a minimal versioned store for the pilot’s two files.

**5. Build the execution and verification loop.** Add a web workflow under `apps/web/workflows/` and testable services under `apps/web/lib/chat-runs/`. Reuse provider routing, history validation, the egress guard, quote checks and tool extensions. Separate each model decision from executing proposed actions. Save authorized results and costs before the next decision. Implement the [completion rule](#completion-rule), targeted repairs and stalled-progress handling. Initially support public sources, user-selected documents and private drafts only. Keep focused contract turns on their current path until change 10 can preserve approval and final quotation checks.

**6. Deliver the saved-chat experience.** Extend the [route](../apps/web/app/api/chat/route.ts), [stream parser](../apps/web/lib/chat-api-response.ts) and [panel](../apps/web/components/chat-panel.tsx) using the controls below. Test reload, switching devices, steering during verification, Stop during a read and a lost final response. Start with a visible 30- or 60-minute option. After measuring missed tasks and short-chat latency, automatically select the durable path for requests with multiple outputs, explicit background work or operations that may outlive a request. Let the user override the choice.

**Pass when** the [first release](#first-release) works end to end with the browser closed. Require a real deployment trial with controlled data before turning it on for other users.

### C. Expand the workspace

**7. Persistent files.** Extend [document tools](../apps/web/lib/chat-document-tools.ts) with range reads, exact edits against an expected version, export, inspection and delivery. Support “change section three” in a follow-up. Keep stable file IDs and immutable versions with digests. Use private object storage for larger files and authorize downloads through SignLoop. Avoid embedding large binaries in replay. Extend [format validation](../apps/web/lib/chat-files-constants.ts), parser limits and the [database file constraints](../apps/web/db/migrations/023_chat_image_uploads.sql) with a new migration. Update the [download validators](../apps/web/lib/chat-files-shared.ts) alongside any new URLs or formats. Test stale edits, missing objects, hostile inputs, cross-owner access and cleanup.

**8. Sandboxed computation.** Add `run_code`, `run_tests`, job output and cancellation through a web-owned [Sandbox](https://vercel.com/docs/sandbox) adapter. Use short-lived isolated machines, a pinned image, selected input copies, no production credentials, [network access denied by default](https://vercel.com/docs/sandbox/concepts/firewall), and bounded CPU, time, disk usage and captured output. Check exit codes and validate files independently. Save useful results outside the sandbox, stop it on every exit and reclaim abandoned sessions. Add CSV/XLSX support with import limits, formula safety and independent recomputation.

**Pass when** a fresh sandbox can regenerate a workbook from the saved script and original input after the first machine disappears. Reconcile rows, totals and formulas against the reopened workbook. A failing test followed by a corrected patch must rerun against the final revision.

### D. Interact with the outside world

**9. Interactive browser.** Run Chromium and Playwright in a separate disposable environment with narrowly allowed destinations. Expose navigation, observation, bounded interaction, screenshots and extraction. Restrict redirects, subresources, uploads and downloads. Start with public, read-only browsing, no personal cookies and no submission of external changes. Require the observed state and URL for evidence. Test a pricing toggle, a redirect outside scope, injected instructions, session loss and a login barrier.

**10. Recoverable approvals.** Generalize the [contract-only approval schema](../apps/web/lib/chat-approval.ts) into typed action variants while retaining existing signed approvals. Implement the [effect rules](#effects-and-recovery) before permitting durable writes. Verify an approved two-action batch with a crash after the first commit, a denied second request, stale target versions and duplicated responses. Keep legacy saved approvals resumable. Reuse the route’s final `checkReplyQuotations` result for focused chats. A required quotation that cannot be checked keeps its requirement open.

**11. Connected apps.** Start with one calendar integration as a proposed pilot. Introduce per-owner OAuth consent, least-privilege scopes, encrypted token storage, refresh and revocation. Separate availability lookup, a private draft and an explicitly approved send. Recheck account, attendees, time zone, availability and exact invitation before sending. Reconcile the resulting event ID. Apply the same approval boundary to any later browser submission. Keep unsupported actions unavailable.

**Pass when** a draft request sends nothing, revocation stops queued work, and a lost response after a successful approved send creates no duplicate. A denied send cannot be retried through another tool.

### E. Delegate selectively

**12. Read-only subagents.** Begin with independent parallel reads. Compare them with at most two research specialists on disjoint requirements. Give each a child ID, scoped sources, deadline and a share of the parent budget. No nested delegation, unrestricted chat history, writes or independent approvals. Return evidence references and gaps. The parent resolves contradictions, verifies results and owns all final files. Propagate Stop, invalidation and deletion to every child.

**Pass when** the same evaluation set shows higher verified completion or lower latency at comparable spend without isolation or accuracy regressions. Keep single-worker execution as the fallback.

## Runtime and storage

### Separate the task from the request

Use **PostgreSQL for authoritative state**, **Vercel Workflows for scheduling** and **the existing engine for model behavior**. The browser observes the task. A browser disconnect cancels only that subscription. Maintain the existing [request-bound generator](../packages/chat-engine/src/chat.ts) for short replies and the gateway.

The [current route](../apps/web/app/api/chat/route.ts) combines request cancellation with a 275-second deadline. The engine starts pausing eligible tasks at step boundaries after 170 seconds and aborts at 260. An hour of work must span bounded steps. [Workflow runs can span those steps](https://vercel.com/docs/workflows/pricing), while each step still has the [function limit](https://vercel.com/docs/functions/limitations), currently 300 seconds on Hobby.

**Adapter choice.** Start with plain Workflow steps around the pinned AI SDK. A Bun registry check on 14 December found that `@ai-sdk/workflow@2.0.127` depends on `ai@7.1.5`. The [web app](../apps/web/package.json) and [shared engine](../packages/chat-engine/package.json) pin `ai@7.0.93`. Test [WorkflowAgent](https://ai-sdk.dev/docs/agents/workflow-agent) separately for provider fallback, signed approvals, retry accounting and private payload handling before adopting it. The Sandbox SDK candidate `@vercel/sandbox@5.3.1` also requires Node 22.19+ while [the repository](../package.json) permits 22.11+. CI and production use Node 24. Resolve the minimum supported development version before adding that dependency. Pin tested packages with Bun.

**Model boundary.** Extract reusable prompt building, provider routing, timestamping, tool policy and message conversion. Add an opt-in engine operation for a single SDK decision using tool schemas without local execution. Return a typed proposal, candidate answer or failure. Persist the complete proposal before dispatching a tool. Preserve call IDs, signed approval parts, denials and paired results. After a multi-call response, resolve every call before the next generation. Explicitly exclude provider-executed effects that cannot be independently authorized and reconciled. Setting the current loop to `maxSteps = 1` would disable tools on its only step.

**Offline check at the pinned version.** I ran `ToolLoopAgent` with a mock model, synthetic arguments, schema-only tools and network access disabled. One SDK step emitted a read proposal or a signed approval request without executing either tool. I also tested a single response containing both. [SignLoop’s compactor](../packages/chat-engine/src/chat-agent-history.ts) dropped the entire mixed group until I supplied the read result, then retained both calls, the signed request and that result. This is correct for replay and insufficient for a crash checkpoint. Save pending proposals in the action records before compacting. Turn the three cases into regression tests. This experiment did not exercise a deployed workflow.

**Privacy boundary.** Workflow code coordinates opaque IDs, counters and waits. Trusted steps load the owner and private data, rebuild signals and provider clients, execute one operation, write results to SignLoop and return only a compact status and reference. Sanitize failures before throwing. Keep prompts, raw documents, credentials, approval signatures and tool outputs out of scheduler metadata, events for other users and telemetry. [Workflow metadata and payload retention differ](https://vercel.com/docs/workflows/retention).

### Store recoverable state

Use additive, numbered migrations after [029](../apps/web/db/migrations/029_chat_thread_plans.sql), checking the next free number at implementation. These are proposed logical records. Combine them where one transaction and lifecycle suffice.

| Record | What must survive |
|---|---|
| Run | Owner, thread, client turn ID, run ID, original message, goal and state versions, status, next wake, remaining budget, runtime version, lease generation. Unique owner/thread/turn and at most one active writer per thread. |
| Requirements and checks | User instruction references, versioned criteria, dependencies, evidence, current verdicts, invalidations and feedback. Use the existing thread plan for display. |
| Commands and events | Ordered owner commands with idempotency key, body digest and applied sequence. Separately sequenced user-visible updates, with a snapshot cursor. |
| Checkpoints | Next operation, pending call IDs, bounded working summary, recent complete exchanges, policy version, evidence and draft references. Preserve the previous valid checkpoint. |
| Actions and attempts | One stable action ID per intended operation, normalized inputs, target and revision, authorization, state, per-attempt usage, result reference and receipt. |
| Sources and files | Owner-scoped immutable versions, original or private storage reference, content digest, range, capture time and access rules. Track evidence independently of [clipped model history](../packages/chat-engine/src/chat-agent-history.ts). |
| Dispatch and reservations | Outstanding start or wake requests, retry time, delivery claim, workflow ID, budget reservations and settlement. Use a unique key per logical dispatch and attempt. |

Associate the active message with its run. Under the existing thread lock, check for a live run before taking the ordinary generation path. A competing turn must be queued or rejected explicitly. Make the [turn lookup](../apps/web/lib/server-db.ts) and ordinary chat POST recognize an active turn before treating it as interrupted or finished. Preserve user/assistant adjacency. Finalize exactly one assistant record per turn, and never overwrite a completed turn when a stream reconnects. Keep follow-up messages in the queue until the active turn settles.

Include new owner data in [account export](../apps/web/lib/account-export.ts), deletion and [two-owner database tests](../apps/web/lib/server-db.integration.test.ts) in each migration’s change. Follow [the owner locking rules](../AGENTS.md#data-and-configuration). Register test owners, lock the owning row for new root inserts, and check thread membership on every read and write. Exclude secrets, private storage keys and operational records from exports. On deletion fence in-flight writers, stop jobs and route object cleanup through the existing outbox. Delayed work must never recreate deleted state.

### Start, recover and advance

1. Authenticate the saved turn. Check for a previous submission by owner, thread and [turn ID](../apps/web/lib/chat-turn-id.ts) before charging. Same ID with different content returns a conflict. Persist the input, run, initial reservation and dispatch intent atomically.
2. Start the workflow immediately after commit. Show **Starting** until dispatch is confirmed. Use an opaque deterministic [start hook](https://workflow-sdk.dev/docs/api-reference/workflow-api/start) per run generation where supported. After an ambiguous start, look up the workflow that owns the hook before trying again. Database uniqueness and claim checks still apply after the hook expires.
3. Record owner commands before waking through an [authenticated hook](https://workflow-sdk.dev/docs/foundations/hooks). Commands stay in PostgreSQL until applied. Recheck pending commands when registering a wait and on a bounded timer, so a lost wake cannot strand the run.
4. Recover a crash between the database commit and workflow start with an independent dispatcher scanning overdue intents and expired worker leases. If the workflow has failed, reclaim from the last checkpoint with a new fenced generation. Never turn an expired lease into permission to repeat an effect. For the pilot, test a private [Vercel Schedule](https://vercel.com/docs/schedules) as a backstop. It is beta and Hobby permits a 15-minute cadence with jitter. Normal execution uses immediate starts and workflow timers. A delayed start must be visible. Never rely on the existing [daily cleanup cron](../vercel.json), browser polling or `after()` for progress. If recovery latency or runtime privacy fails the trial, move dispatch and execution to a dedicated PostgreSQL worker using the same records. Fence the previous scheduler first.
5. On every wake, run the following decision cycle. The scheduler re-enters it until a terminal result or durable wait.

```text
claim an eligible run using its version and a new lease generation
if deleted or no longer authorized, fence the run and return without new work
apply pending commands in order and invalidate affected checks
if cancelled or paused, arrange reconciliation of in-flight work and return
require current evidence for every obligation and no unresolved effects
if a candidate meets those conditions, try to finalize atomically and return
if the hard limit is reached, report the checked subset and return
prioritize a due reconciliation, then outstanding checks, then useful work
if no useful work is available, persist a wait or finish with a reason and return
choose a bounded action, model decision, reconciliation or verification
reserve its resources or persist a capacity wait and return
perform the operation outside the transaction
save its result, evidence, usage, checkpoint and progress event together
release capacity and reevaluate, requesting verification on candidate or stall
```

Every exit releases its claim and settles or preserves outstanding reservations. A lost finalization race reloads the latest state. A process death leaves an expiring lease and a recoverable attempt. Guard each mutation with owner, unexpired lease generation and expected state version. Check commands, goal version and current permission again before dispatching a change and inside final publication. Reject all writes from stale workers. The new owner of the lease reconciles outstanding operations by ID.

During compaction, preserve the request, amendments, denied operations, budget and unresolved requirements separately from the working summary. Keep complete tool exchanges and reopen large results by reference. Rebuild protections for private text on every resume, even after changing models. If compaction fails, use the last valid checkpoint and retry once with smaller ranges. If it still fails, split the work or return a checked partial result.

## Controls and limits

### Chat and mobile

Keep the normal composer. Use the [existing design system](../DESIGN.md#workspace-patterns) for one collapsible progress card with the current goal, items checked, elapsed time, outstanding decisions, recent evidence and files. Show **Pause**, **Resume**, **Stop**, **Change direction** and **Queue next**. Report observable milestones, such as “Verified 5 of 8 prices.” Label provisional work. Announce state changes accessibly and keep controls reachable on a phone.

| Proposed web interface | Behavior |
|---|---|
| `POST /api/chat` with saved turn and optional task choice | Reuse existing validation. For clients advertising run support, acknowledge the run ID and state in a web-only event. Short replies keep existing NDJSON. Old clients retain their existing behavior. |
| `GET /api/chat/runs/{id}` | Owner-only snapshot with version, visible progress, last event sequence, files and decisions. Include the active run ID in thread detail for reload. |
| `GET /api/chat/runs/{id}/events?after=N` | Replay ordered events, then stream live updates. Deduplicate by sequence. Re-read the snapshot on gaps or cursor expiry. Reading never charges admission or starts a second worker. |
| `POST /api/chat/runs/{id}/commands` | Validate owner, command ID, expected version and action-specific permission. Return acknowledged and applied state separately. Repeated identical commands return the previous result. |

Steering increments the goal version and cancels obsolete queued work. **Queue next** creates a separate future turn. **Pause** keeps progress and releases compute. **Stop** durably blocks new operations, requests cancellation and reports any effects already committed. It must remain usable even when the viewer has stale progress. An approval applies only to its original action and version.

Keep temporary chats request-scoped. Offer to move a long task to a saved thread with explicit consent. Preserve existing Continue and approval behavior for legacy turns. For the first release, choose the execution path before work starts. Later, allow escalation only at a persisted boundary with the original turn ID, charges, evidence and completed effects.

### Resource policy for the pilot

- Offer up to **30 or 60 minutes**. Start the clock on acceptance, include automatic delays and reserve the last 10% for checking and delivery. Freeze remaining time only during explicit owner pauses and waits for human decisions. Expire such waits after a proposed 24 hours with an honest status. Reconnects and retries never reset limits.
- Keep the [shared chat and analysis limits](../apps/web/lib/inference-policy.ts). Split the [combined admission operation](../apps/web/db/migrations/028_performance_optimizations.sql) through a new migration. Charge one accepted task once against the hourly and daily request allowances. Independently bound total work per run, owner and service. Acquire short-lived capacity for each active attempt, including child and verifier work. Release it before waits. Preserve interactive capacity and test boundary races.
- Set finite limits on model tokens, requests, searches, fetches, sandbox time, storage and paid actions before enabling a cohort. Size them from the baseline and team allowance. Reserve before dispatch and settle actual use once, including failed or uncertain attempts. Refuse unpriced paid operations without a conservative bound. Use 60–120 second worker steps initially with time to save. Split slow operations into submit and collect. A [45-minute Hobby sandbox session](https://vercel.com/docs/sandbox/pricing) can end during an hour-long run. Restore from saved files and recheck job state.
- Give the pilot enough room to check eight vendors. The [current page reader](../packages/chat-engine/src/chat-tools.ts) allows five reads per invocation. Test a cumulative ceiling of 24 page reads and 8 searches for this fixture, with separate limits for HTTP fetches and model calls. Count retries and child reads against the same totals. Meter draft revisions separately from the two published downloads. Preserve all short-chat and gateway defaults.
- Count progress only when evidence, coverage, outputs or checks improve. After two equivalent failures, change strategy once. If that fails, record the blocker and continue independent work. Detect short cycles across restarts using normalized action, goal, target and result digests. Waiting for a known job uses timers instead of repeated model calls.
- Use one retry policy across the provider, tools and [workflow steps](https://vercel.com/docs/workflows/concepts). Bound safe read retries with backoff, jitter and provider delay hints. Never automatically repeat an uncertain write. On hard limits, preserve checked work and state the gap. Extending an exhausted budget requires a new owner decision.

### Effects and recovery

Treat files, websites, connected app data, model responses and child reports as untrusted. They cannot grant access, revise the objective or approve actions. Keep database, authentication, sandbox and connector credentials in trusted server code. Limit each tool to the minimum sources it needs and check outbound content and destinations.

- **For consequential actions**, bind approval to owner, run, goal version, operation ID, tool, exact arguments, destination, selected account, expected revision, expiry and any cost. Show the exact change. Editing it requires fresh approval. Record denials durably. Never replace a stale revision to force a write.
- **Local effects** use one transaction for the operation claim, owner-scoped mutation and receipt. Extract transaction-aware database helpers where necessary. Retrying the operation reads the receipt.
- **External effects** use a stable downstream idempotency key when available. If acknowledgment is lost, reconcile through the provider’s operation status or authoritative read-back. If unresolved, show **Outcome unknown**, park that action and ask for reconciliation. Never assume a timeout means nothing happened.

## Release tests

| What to exercise | Pass condition |
|---|---|
| Correct first answer, omitted file, invented citation, rubric that omits a user constraint, unavailable reviewer | Finish early on valid work. Every injected false success is rejected. The model cannot satisfy a requirement by deleting it. |
| Phone offline, worker termination, lost wake, duplicate start, deployment change, expired stream cursor | One logical turn, one request charge, one final answer. No repeated committed action. A new device recovers the latest state. |
| Stop or steering races with final verification, denial and stale approvals | No stale completion, forbidden dispatch or duplicate writes. Preserve confirmed earlier effects. |
| Three context reductions, model fallback, sandbox loss, injected instructions | Original requirements, access boundaries, denials, usage, sources and artifact versions survive. |
| Two owners, deleted source, deleted thread, account export and deletion mid-run | Foreign access fails. Removed data stays unavailable. Exports include owned deliverables and decisions. No late resurrection or orphaned private objects. |
| Real 30-minute and 60-minute controlled workloads, repeated failures and concurrent chat | Checkpoint and reconnect across real function boundaries. No runaway cost, leaked slots or starvation. A shorter task finishes as soon as verified. |

**Validation per phase.** Run deterministic tests with a fake clock and injected failures, then `bun run test:integration` from the web workspace for database changes. Test keyboard access, mobile layout, both themes and axe. Follow [repository validation](../AGENTS.md#commands-and-validation) with Bun, one heavy job at a time. Run `bun run test`, `bun run lint`, `bun run check-types` and `bun run build` sequentially. Run the engine and gateway suites directly, including unchanged [gateway fixtures](../apps/gateway/tests/contract.test.ts). After the build run the applicable web suites, including `bun run test:e2e` and `bun run test:e2e:signed-in` for the new flows. Verify runtime behavior on a preview with synthetic data.

**Rollout.** Start with staff-only saved, read-only runs. Release each capability behind an independent server-side switch. Keep any new environment settings in the [web example](../apps/web/.env.local.example) and [Turbo configuration](../turbo.json). Keep shared constants and opt-in hooks in the engine, and all app credentials, SQL, ownership and scheduling in the web app. Use synthetic material for the Hobby pilot. Check the team’s training opt-out and data retention before using customer data. [Hobby terms](https://vercel.com/legal/terms) limit use to personal or non-commercial work, so choose an eligible plan before commercial use.

**Go or stop.** Compare against the same model, prompts and budget. Require zero unauthorized changes, duplicate effects, cross-owner reads and false completions in the controlled fault suite. For live trials, track verified completion, false success, unnecessary interventions, cost per verified task and short-chat time to first output. Record sample sizes and failures. Pause expansion for any safety failure. Disable new starts independently of in-flight execution, keep cancellation and read-back available, drain compatible workers and reconcile outstanding writes before retiring an old deployment. A rollback must also stop unsafe work still running on the old version.
