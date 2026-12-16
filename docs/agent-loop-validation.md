# Persistent chat implementation and validation

This record follows the [implementation plan](agent-loop-implementation-plan.md). The baseline is `00cbf1a`. Tests use synthetic material. Counts record the runs at the end of each phase.

## Phase A

1. The [agent evaluation suite](../apps/web/evals/agent/README.md) now reopens the actual TXT and PDF downloads as their owner, rejects a second owner, recomputes 12-seat prices and checks every cited source. Eight scripts cover agreement changes, injection, quote repair, two price comparisons, a mixed read and write, ambiguity and short prose. The comparison took two user turns and five model calls on the short path. Three of the eight first reads hit the per-turn limit. The case that forbids unknowns had exactly one unmet requirement and reported it.
2. The web app selects tool definitions, instructions and implementations from the same menu. The [three-turn demonstration](../apps/web/lib/chat-tool-selection.test.ts) asks for a haiku, switches to agreements, then returns to a haiku. Each poem used one generation, one discovery schema instead of 15 tools and less than a quarter of the earlier tool-definition characters. All eight scripts retained their outcomes and model-call counts with selection enabled. A fabricated change after a search result produced no approval request or write. The gateway's opt-in hook stays unset.

These are deterministic SDK and HTTP replays. They establish which capabilities were offered and how the application evaluated the outputs. They do not measure live model quality or provider latency.

**Validation on 14 December 2026** passed with Bun 1.4.4 and Node 24.22.0. The root test run passed 3,711 web tests (including 64 agent evaluations), 281 engine tests and 183 gateway tests. The separate disposable PostgreSQL baseline passed all 139 database tests. There was no schema change in Phase A. The engine and gateway also passed directly, including all 16 unchanged gateway contract checks. Lint, type checks, the production build, OCR asset traces and all 38 public Chromium checks passed. The live provider smoke was disabled and the hosted signed-in suite lacked staging credentials.

## Phase B through step 5

### 3. Scheduler compatibility

The [synthetic Workflow](../apps/web/workflows/runtime-probe.ts) runs a deliberately failing primary and a working fallback at each checkpoint. Its [private route](../apps/web/app/api/internal/chat-run-probe/route.ts) accepts fixed scenarios only. The route is disabled outside a preview. In the protected preview, an unauthenticated request redirected to Vercel sign-in. With deployment access but no probe credential, the route returned 404. AuthKit still protected routes near the Workflow prefix. The proxy tests exercise the actual Next.js matcher.

The first preview exposed a transport failure when reading Workflow events on Node 24. The four affected probes were cancelled. With the Node HTTP transport enabled at `1239232`, duplicate delivery returned the same run. The short delay finished in 3.468 seconds and the explicit wake in 3.538 seconds. The 30-minute probe completed three fallback checks in 1,803.736 seconds. The 60-minute probe completed five in 3,604.904 seconds. Both temporary previews were removed after the tests and their deployment lookups returned 404.

[Local runtime tests](../apps/web/tests/workflows/runtime-probe.test.ts) inspect decoded Workflow steps and events for the synthetic private prompt and upstream exception. A separate restart test kills the local server between two steps. These checks exercise scheduling and synthetic fallback. The deployed preview did not run the PostgreSQL-backed task worker.

### 4. Persistence and capacity

[Migration 030](../apps/web/db/migrations/030_chat_runs.sql) holds one active task and at most one queued follow-up per thread. The original question stays on the run until settlement appends the adjacent question and answer in one transaction. An accepted task costs one request. Work attempts claim short-lived slots under the shared limits, with no slot held during a wait. Under the default limits, tasks can hold one of an owner's two slots and four of the service's eight. If either limit is one, a task can use that single slot.

The disposable PostgreSQL 16 suite passed 168 tests at step 4. The checks include duplicate admission, quota and lease races, command replay, atomic publication, foreign owners, account export and deletion. Export includes the owner's captures, progress, instructions and versioned files. Worker credentials, leases, private model exchanges and operational attempts stay out of the archive.

### 5. Execution and verification

The [web workflow](../apps/web/workflows/chat-task.ts) coordinates a run ID, generation key, scheduler identity, counters and bounded waits. The [worker](../apps/web/lib/chat-runs/worker.ts) reloads owner-scoped data at each wake. It runs one bounded operation under a 120-second lease with a 90-second deadline. The [engine decision](../packages/chat-engine/src/chat-decision.ts) accepts schemas only. The application saves the batch, dispatches each allowed action separately, accounts for each attempt, then pairs the results before another decision.

The pilot supports public research, selected text documents and up to two private TXT, PDF or DOCX outputs. Each `create_file` call accepts up to 16,000 characters. Drafts can be revised by name or excluded from publication without erasing their archived versions. Budgets include 24 page reads, 16 structured HTTP fetches, eight searches, 60 model attempts and 20 draft revisions per run. A failed provider attempt with unknown token use retains its reservation. A transient page read can retry twice under new charged leases. The final tenth of the time budget is reserved for checks and delivery.

The first decision or review can try two providers within its operation deadline. A retry gives a single provider up to 80 seconds. Each new decision sees complete recent read windows alongside compact history. A new document range still counts as progress if another read in the same batch fails. Reopening covered text or recreating and discarding the same draft cannot keep resetting stall detection.

The [PostgreSQL worker scenarios](../apps/web/lib/chat-runs/worker.integration.test.ts) use the frozen eight-vendor case and synthetic model responses.

- The observer disconnects after three reads. A replacement worker starts after four. The owner then adds the confirmed-trial condition. The first candidate omits the PDF and uses Calendrome's annual rate. The checker identifies both defects. The repair produces an eight-row TXT table and a one-page PDF recommending Tandem Slots at 62 USD per month for 12 people. Cadence Hub's 403 remains an explicit unknown.
- The original four source IDs and captures survive. The run makes eight reads, six working decisions and one independent review. It charges one request, publishes one adjacent message pair and serves two downloads to the owner. A second owner gets 404 for each. The separate [outcome grader](../apps/web/evals/agent/deliverables.ts) reopens both downloads and finds zero defects.
- A correct first attempt uses three working decisions and one review. Requiring every price to be confirmed gives **Partial** and withholds the rejected files. Missing review results, invented citations or quotations, omitted requirements and requests for unsupported real-world actions cannot count as success in the fault cases.
- The tests also stop an in-flight read, steer during review, revoke access before publication, remove or change evidence, retry after uncertain execution, and race ordinary saved replies against task acceptance. The final transaction checks the goal, evidence digests, file versions and both verification results under lock.

The [compiled worker test](../apps/web/tests/workflows/built-task.test.ts) runs the production Next.js build on loopback with a synthetic Responses API and a disposable database. It starts through the authenticated recovery route, kills the server during an owner wait, records an amendment, advances the recovery timestamp in SQL, then restarts and sweeps. The original task delivers the requested file once. The test inspects the local scheduler database, write-ahead log and server diagnostics for private markers.

### Timed trials

The [local trial](../apps/web/lib/chat-runs/timed-trial.integration.test.ts) drives the same worker one step at a time with real PostgreSQL and a scripted model. It simulates two devices reading persisted events and a replacement scheduler taking over an expired lease. The test deliberately paces the work to exercise the delivery reserve. It also keeps the scheduler away from a third task until five seconds after its deadline.

All three wall-clock cases passed on 14 December 2026. Elapsed time includes the owner's pause. The active budget stays frozen during that pause.

| Scenario | Elapsed | Pause | Worker steps | Model calls | Outcome |
|---|---:|---:|---:|---:|---|
| 30-minute recovery | 30 min 4 s | 3 min | 34 | 16 | Completed with one verified file |
| 60-minute recovery | 59 min 3 s | 5 min | 34 | 16 | Completed with one verified file |
| 30-minute expiry | 30 min 5 s | None | 32 | 15 | Blocked, with the unreviewed answer and file withheld |

In both recovery cases, the old worker's call aborted and its late result was never saved. The phone replayed 12 missed events, and both devices saw the final state. In the 60-minute case, the client refreshed its snapshot and successfully retried one stale command. Each independent review ran at 90% of the active budget and checked the amended request before publication. Ordinary chat could start one reply during a task call and two while the task waited.

Submitting each task twice produced one task charge and one saved turn, with the user's message immediately followed by the assistant's reply. No case left an open action, unfinished attempt, lease or occupied slot.

### Validation on 14 December 2026

- The workspace run passed 3,891 web tests, 315 engine tests and 183 gateway tests. The engine and gateway also passed directly, including the 16 unchanged gateway contract cases. Lint, type checking and the production build passed.
- A local rehearsal of the CI sequence passed four Workflow tests followed by 204 database tests against disposable PostgreSQL 16. The separate process-loss test completed two checks in one Workflow. The three opt-in schedules also passed in quick mode.
- All 38 public Chromium checks passed. The sample page stayed within its performance budgets under 4× CPU throttling. All 53 required OCR files were traced and all six parsing benchmarks stayed within budget. The built gateway returned HTTP 200 on its health check and 404 on an unknown route.
- The live gateway smoke was disabled. The signed-in Playwright suite requires staging WorkOS credentials that were unavailable. All model responses in the worker trials were synthetic.

### Reproduction and limits

Run the workspace tests, lint, type checks and build sequentially from the repository root with Bun. From `apps/web`, run `bun run test:workflow` after building, then `bun run test:integration` and `bun run test:workflow:restart`. The compiled worker test requires `SIGNLOOP_TEST_DATABASE_URL` pointing to an isolated `localhost/signloop_test` TCP database with a password in the URL. Without the variable, Vitest skips that case. [CI](../.github/workflows/ci.yml) supplies the URL and runs the compiled worker before the other suites populate the dispatch queue.

For the opt-in schedules, run `bash scripts/run-task-trial.sh quick` or `bash scripts/run-task-trial.sh full` from `apps/web`. The [runner](../apps/web/scripts/run-task-trial.sh) uses the disposable test URL if supplied, otherwise a temporary local PostgreSQL cluster or a loopback-only Docker container. Quick mode advances the database timestamps between attempts. Full mode uses wall time and needs about an hour. Both force lease loss during a model call. Ordinary test runs skip these three cases.

Starting a task requires `CHAT_TASK_STARTS=1`, `CHAT_TASK_WORKERS=1` and the application owner ID in `CHAT_TASK_OWNER_IDS`. Both switches default off. Disabling starts preserves in-flight work. A worker also checks enrollment before dispatch and publication. The recovery route accepts only a POST with a bearer matching `CHAT_TASK_DISPATCH_SECRET` of at least 32 characters. It can settle a stopped or expired run without model access. No recovery schedule has been installed.

The ordinary chat route and composer have no task submission or observation controls at this checkpoint. Focused agreement turns remain on the existing path. The mechanical checks cover bounded English request forms, Markdown comparison tables and supported pricing patterns. Other semantic judgments still depend on reviewer quality. The synthetic providers do not measure live-model reliability, token costs or latency. A deployed worker trial with controlled data and the saved-chat interface remain release gates.

## Phase B, step 6 — saved chat

Enrolled users can choose a short reply, 30 minutes or 60 minutes in a general saved chat. Automatic selection has its own switch, `CHAT_TASK_AUTO=1`, and users can override it. Old clients, focused agreement turns and temporary chats keep their request-bound behavior. Moving text from a temporary chat to a saved draft requires an explicit choice.

- [Route and recovery tests](../apps/web/lib/chat-runs/http.integration.test.ts) exercise the accepted turn, owner snapshots, ordered progress, versioned commands and queued follow-ups. The event subscriber never charges or runs the task.
- [Browser tests](../apps/web/tests/task-browser/task.test.ts) use Chromium, the real composer and handlers, a simulated identity and model, and disposable PostgreSQL. They cover lost responses, a second device, reload, steering, pausing, stopping and queued work, the final download, keyboard focus, both themes, narrow layouts down to 320 px and axe. Run `bun run test:task-browser` from the web workspace with the same disposable URL as the compiled worker test.
- The first pass on 14 curated durable and 14 short prompts missed one request for a TXT table and a PDF. Including “put” as a production verb fixed it. All 28 examples now route as expected. These cases informed the rules and cannot estimate error rates on new prompts.
- In 20 paired local trials with a synthetic model, median time to first output was 0.291 ms on the original path and 0.305 ms with automatic selection. Both used one model call. The measurement excludes provider and network latency.

On 14 December 2026 a protected Vercel preview ran the eight-vendor scenario with frozen pages, a scripted model and a disposable in-memory PGlite database initialized from the migrations. The test build disabled connections to the application's database. A public request received a sign-in redirect. A request through deployment protection without the additional probe capability received 404. The authorized Workflow completed 22 worker advances in one deployed step. Duplicate acceptance, an observer disconnect, replacement after four reads, steering and the two repairs produced eight sources, six decisions, one review, one charge and two reopened downloads. The preview was removed. The separate compiled local trial exercises process loss and networked PostgreSQL. Hosted multi-step recovery against a dedicated PostgreSQL tenant remains unmeasured.

The workspace run passed 3,931 web tests, 315 engine tests and 183 gateway tests, with the engine and gateway repeated directly. Lint, type checking, the production build, 211 PostgreSQL checks, four Workflow tests, the restart test, 41 public Chromium checks, three saved-task browser cases, the OCR trace and parsing benchmarks passed. The throttled sample measured 248 ms LCP, zero layout shift and 104 ms for the slowest interaction. Live gateway and hosted signed-in WorkOS tests were unavailable. No production switch was enabled.

## Phase C, step 7 — persistent files

Enable `CHAT_TASK_FILES=1` only for an enrolled pilot with private Blob or an explicitly persistent local storage directory. The switch defaults off. **Use saved file** lists current documents from that chat. Choosing a version starts in 30-minute mode unless a 60-minute task was already selected. The owner can remove it or change the mode before sending. A completed version always keeps its original download URL.

[Migration 031](../apps/web/db/migrations/031_chat_file_versions.sql) groups downloads by stable file ID. Each draft and download has an immutable version UUID, revision and SHA-256 digest. The base version is checked under the thread lock and again at publication. The archive includes the ID and digest, along with every draft and published version. A private draft can branch from the last published revision. Use its UUID for identity across tasks.

- [Workspace tools](../apps/web/lib/chat-runs/workspace.ts) inspect headings, read a bounded range, replace one exact span, export a separate file and select versions for delivery. A repeated span needs an explicit offset. Every mutation creates a new private version. A stale or unrelated version cannot authorize an edit.
- TXT and Markdown edits preserve text outside the span and accept up to 200,000 characters. PDF and DOCX exports render up to 60,000 characters from the text and basic headings and lists. They do not preserve arbitrary layout. Export an imported PDF or DOCX to an editable copy first. An independent check follows the file lineage from the selection to the proposed download.
- [Private storage](../apps/web/lib/chat-file-storage.ts) stages non-image uploads and task drafts larger than 128 KiB behind a pre-write deletion intent. The owner transaction binds the key, byte length and digest. A draft and its delivered version share the object. Reads check membership, length and digest before returning bytes. Keys stay out of the browser, model, scheduler and export. An absent or altered required object prevents a verified finish. Disabling task starts does not break existing downloads.
- [Database tests](../apps/web/lib/chat-runs/workspace.integration.test.ts) use disposable PostgreSQL and a private local directory. They cover a second turn changing section three across a restart, explicit export selection, stale and ambiguous edits, unrelated drafts, missing objects, rollback, public-store refusal and revocation. The two-owner account tests check archive bytes and outbox cleanup. [Chromium](../apps/web/tests/task-browser/task.test.ts) selects the original on a phone and reopens the original and revised downloads on a second device, including keyboard and axe checks.

C7 validation on 14 December 2026 passed 3,935 web tests, 315 engine tests, 183 gateway tests and 220 database checks. All four saved-task browser cases, 41 public browser checks, the four Workflow tests, process restart, lint, type checks, build, OCR trace, six parsing benchmarks and sample performance passed. The sample measured 264 ms LCP, zero layout shift and 104 ms worst interaction. A final regression also excludes contract-derived downloads from general task selection, admission, context and publication. Owner downloads remain available. Private Blob and live provider reliability remain unmeasured.

## Phase C, step 8 — offline computation

The [computation tools](../apps/web/lib/chat-runs/compute/tools.ts) require `CHAT_TASK_COMPUTE=1` in addition to file access, worker access and enrollment. New tasks also require starts to be enabled. In a general saved chat, choose 30 or 60 minutes and explicitly enable **Run and test Python or JavaScript for this task**. Automatic routing, a queued follow-up and a new turn grant no permission to execute code. The worker disables web research during computation. The model still receives the owner's request, selected evidence and job results. The sandbox receives the script and copies of inputs selected for this task.

- **Execution.** Each call to `run_code` or `run_tests` gets a [new machine](../apps/web/lib/chat-runs/compute/sandbox.ts) using a pinned image digest, one vCPU, no ports, denied network access and a 45-second lifetime. The [launcher](../apps/web/lib/chat-runs/compute/runtime.ts) runs the program as an unprivileged user with a fresh environment, read-only inputs, a 16 MiB temporary filesystem, an 8-second CPU limit per process and a 12-second wall limit. The supervisor captures at most 8 KiB per output stream. A report can instead supply up to 500,000 bytes of JSON rows to the fixed writer. Oversized output, nonzero exits and uncertain cleanup cannot establish success.
- **Recovery and limits.** The database records a launch intent before creating a machine. An interrupted operation retains the original reservation and cannot launch a second machine under that action ID. The pilot caps launches at 10 per owner and 12 across the service per UTC day, plus 600 sandbox seconds per task. An unconfirmed attempt costs the full 45 seconds. A successful removal clears its intent. The authenticated recovery POST retries outstanding removals even with new starts disabled. [Migration 032](../apps/web/db/migrations/032_chat_computation.sql) preserves only the opaque cleanup name and retry metadata after deletion. No scheduler was installed. Operators need to invoke the recovery route for abandoned work.
- **Evidence.** `job_output` reads a saved job. The owner can cancel a job and pause, resume on another device, and reopen recent output from a saved reply. The archive includes bounded logs, version references and all drafts. The worker keeps scripts private unless selected for delivery. [Publication](../apps/web/lib/chat-runs/settlement.ts) checks the current script, selected originals, results and reviewed candidate under the thread and task locks. A failed assertion requires a changed revision and keeps the same checks, original inputs and report specification.
- **Tables.** The [reader](../apps/web/lib/chat-runs/compute/workbook.ts) accepts strict UTF-8 CSV and a subset of single-sheet XLSX. The bounds are 1 MiB per file, 4 MiB of inflated XML, 1,000 rows, 26 columns, 10,000 cells, 4,096 characters per cell and 200,000 characters overall. The [independent check](../apps/web/lib/chat-runs/compute/table.ts) compares each source row in order and recomputes one optional arithmetic column and one optional total row. XLSX copies retain verified local formulas and check their cached values. CSV carries values only. The checker compares explicit whole-sheet figures in English replies with the reopened report. Item-level claims and other semantics still depend on the independent reviewer.

Use plain decimal values for calculation inputs. The writer preserves text identifiers in XLSX. For CSV input it infers numbers only from plain decimals with up to 15 significant digits that round-trip without losing digits. Store dates and percentages as text before uploading. The reader rejects unsupported numeric display formats, shared and array formulas, external links, hidden rows and formula-like text. The writer does not reproduce formatting or layout.

### Controlled trials

The [opt-in live suite](../apps/web/tests/task-sandbox/computation.test.ts) used a scripted model, disposable PostgreSQL 16 and six real Vercel Sandboxes. Both cases passed in 24.63 seconds.

1. A Python program read the original CSV and produced an XLSX. After confirmed deletion of the first machine and replacement of the worker, the second machine reproduced the same bytes from the saved script and original data. Reopening the owner's download confirmed two data rows, line amounts of 6 and 20, three formulas and a total of 26.
2. JavaScript revision 1 printed 2 and exited successfully, but failed the assertion expecting 3. After restart, the worker changed `1+1` to `1+2` by exact edit. It ran and tested revision 2 on separate machines. The original assertion passed. All four JavaScript machines and both Python machines were removed.

To reproduce the live suite, use an authorized Vercel project link with Sandbox access and enough remaining allowance for six launches. From `apps/web`, set `SIGNLOOP_TEST_DATABASE_URL` to an empty disposable `localhost/signloop_test` database and run `SIGNLOOP_LIVE_SANDBOX_TRIAL=1 bun --no-env-file run test:task-sandbox`. Ordinary tests and CI use simulated machines.

On 15 December 2026 (Istanbul), a protected preview repeated the Python case in one deployed Workflow step with an isolated in-memory PGlite database initialized from all migrations. The synthetic build disabled the application's database connection. An anonymous request redirected to sign-in. A protected request without the extra probe authorization returned 404. The authorized trial completed 11 worker advances with four decisions, one review and one charge despite duplicate submission. A replacement worker rejected the stale worker. The 1,527-byte XLSX reproduced exactly, the two rows and three formulas reconciled to 26, and a second owner could not download it. Both machines and the preview were removed. A subsequent project listing found no trial machines.

After the writer changes, the Python trial passed again in 11.56 seconds on two fresh machines. Both were removed. A project listing confirmed no trial machines remained.

In a separate local check the fixed writer produced byte-identical results twice for each of two synthetic reports. LibreOffice Calc opened and saved both. The first retained the three formulas and total of 26. The second kept `001`, `1E5`, `5E20` and `41.00823456789012345` as text along with five formulas and a total of 34. Passing that workbook through the writer again and saving the copy in Calc preserved all five formulas. [Regression tests](../apps/web/lib/chat-runs/compute/workbook.test.ts) cover streaming ZIP metadata, individual formulas, calculation chains and unsupported formats. Excel compatibility was tested with synthetic XML fixtures.

The [database tests](../apps/web/lib/chat-runs/compute.integration.test.ts) include an uploaded script, a changed receipt, revoked access, incorrect counts and totals, interruption, cancellation and deletion. Removing a private script object after review blocks publication even when the script is absent from the download list. An expired worker lease displays the job as interrupted before recovery. Reaching either daily launch limit rolls back the claim and reports the UTC reset without charging VM time.

The [browser suite](../apps/web/tests/task-browser/task.test.ts) caught a stale file picker after enrollment. The composer now uses the current allowed extensions when it opens. A real CSV upload, keyboard cancellation, reload, resumption and output review on a second device exercise the fix.

### Phase C validation on 15 December 2026

- With Bun 1.4.4 and Node 24.22.0, 4,035 web tests, 315 engine tests and 183 gateway tests passed. The engine and gateway also passed directly. Lint, type checking and the production build passed.
- A separate run against disposable PostgreSQL 16 passed 244 tests, including 22 computation cases. The three longer, opt-in timing cases were excluded from this run. Their earlier wall-clock results are under [Timed trials](#timed-trials).
- All 41 public Chromium checks, five saved-task browser cases and four Workflow tests passed. The restart check completed two steps in one Workflow across process loss with no duplicate start.
- At 4× CPU throttling the sample page measured 260 ms LCP, zero layout shift and 104 ms for its slowest interaction. All six parsing benchmarks stayed within budget. The build traced all 53 OCR assets in the parser and zero in each upload route.
- A clean source archive passed the frozen Bun install with the hoisted linker used by Vercel, the Sandbox SDK import, the web build, the OCR trace and the gateway build. The gateway returned 200 on `/healthz` and 404 on an unknown path. Bun reported two low and two moderate dependency advisories, with none rated high or critical.

The pinned Sandbox SDK requires Node 22.19 or newer. The workspace minimum now matches that requirement. Removing the workspace-wide Undici 6 override lets the SDK load its declared dependency. The [build trace test](../apps/web/lib/build-paths.test.ts) checks that the stack-trace reference emitted by Undici cannot hide a second reference to a local asset.

### Rollout limits

Keep both Phase C switches off until the pilot has private storage, a recovery process and approved Sandbox capacity. This work enabled no production features and installed no recovery schedule. Storage tests used a private local directory. Live Blob storage, hosted multi-step recovery against dedicated PostgreSQL and live provider latency and cost remain unmeasured. The saved-task browser trials used simulated identity. The separate hosted WorkOS suite lacked staging credentials and the live gateway smoke was disabled.

## Phase D, step 9 — public browser observations

The enrolled owner's request and the deployment configuration must both name the same public HTTPS page. Set `CHAT_TASK_BROWSER=1` and provide a JSON map in `CHAT_TASK_BROWSER_PAGES` as shown in the [web example](../apps/web/.env.local.example). Both settings default to no access. For example, ask a 30-minute saved task to “Use the browser to switch from annual to monthly billing at https://vendor.example/pricing.” An operator must first review the page and its listed same-origin scripts and stylesheets. Use only read-only resources that permit retrieval without credentials.

- The [loader](../apps/web/lib/chat-runs/browser/pages.ts) uses the public-address dispatcher to fetch the exact HTML document and up to four preconfigured static assets. It rejects redirects, authentication challenges, query strings, cookies as input, downloads, oversized bodies and unexpected content types. A document consumes one page read and each requested asset consumes one HTTP fetch. The browser task has no other outbound tools.
- Each [observation](../apps/web/lib/chat-runs/browser/sandbox.ts) gets an empty disposable VM. Setup installs pinned packages with a frozen Bun lock and lifecycle scripts disabled. Only the package registry is allowed during setup. Before receiving the page, the VM must confirm its deny-all policy. The [launcher](../apps/web/lib/chat-runs/browser/runtime.ts) also uses a private network namespace, an unprivileged user, a fresh profile and a sandboxed Chromium process. It fulfills requests from the prepared bundle only. Browser sessions share the computation launch and time caps.
- The worker can observe the initial view or select one visible monthly or annual billing control outside forms. A click alone proves nothing. The URL, selected state and visible text are checked again across capture. Pages needing additional APIs, account access, arbitrary controls or submission are unsupported. A static read cannot replace required browser evidence.
- [Migration 033](../apps/web/db/migrations/033_browser_evidence.sql) stores the observed state, PNG and generated digest alongside the owner-scoped source. Each observation keeps up to 12,000 characters and one 960 × 640 viewport screenshot of up to 512 KiB. The UI and account archive provide downloads after a new session. Screenshot bytes stay out of the model, event stream and Workflow. Thread and account deletion remove the captures.

### Browser trials

The opt-in [live trial](../apps/web/tests/task-sandbox/browser.test.ts) passed on 15 December 2026 in 22.89 seconds with a synthetic model, synthetic HTTP responses, disposable PostgreSQL and two real Vercel Sandboxes. The first page had an instruction to send files and attempted an off-site request. Switching to monthly produced USD 9. After removal and worker replacement, a fresh session opened the original annual view at USD 7. Both screenshots were distinct, readable by their owner and bound to their saved digests. Both removal intents cleared.

To reproduce, supply a disposable `localhost/signloop_test` database in `SIGNLOOP_TEST_DATABASE_URL` and use an authorized project link with allowance for two launches. Run `SIGNLOOP_LIVE_SANDBOX_TRIAL=browser bun --no-env-file run test:task-sandbox` from `apps/web`. The ordinary [Chromium tests](../apps/web/tests/task-browser/observation.test.ts) run the observation program on local synthetic bundles. They cover blocked submission, missing scripts, uploads, downloads, changed addresses, duplicate controls, login challenges, popups and service workers. The [saved task test](../apps/web/tests/task-browser/task.test.ts) checks keyboard access, axe, a 320-pixel phone and a separate desktop session after disabling new browser work.

After restricting extraction to rendered text and adding regressions for hidden prices and amended billing instructions, the live trial passed again in 20.21 seconds on two new machines. Both were removed. The passage can include rendered text below the fold, while the PNG shows one viewport. The observer does not independently interpret pixels, prove that a site reports truthful prices or support arbitrary sites. Explicit interactive requests require matching evidence even when the browser is unavailable. Ordinary requests about browser compatibility or feature toggles keep their existing research tools.

## Phase D, step 10 — recoverable contract approvals

[Migration 034](../apps/web/db/migrations/034_task_approvals.sql) adds a contract target and a decision record for each proposed change. Set `CHAT_TASK_CONTRACTS=1` for enrolled owners to choose a timed task in a saved chat about one contract. Changes also require `CHAT_TASK_APPROVALS=1` and a stable `CHAT_TOOL_APPROVAL_SECRET` of at least 16 characters. Both switches default to off. Quick replies keep their original signed approval flow. The application refuses a new task while a previous short turn still needs approval.

- The [contract tools](../apps/web/lib/chat-runs/contract-menu.ts) can read only the selected contract and its current records. A timed contract task cannot research the web, execute code or open the wider file workspace. An edit requires a direct instruction and the current value's revision from a prior read. A checklist decision also needs the current analysis and an item label resolved by the server. A queued follow-up resolves the contract again when it starts. An approval already made cannot be refreshed onto newer terms.
- The [approval card](../apps/web/components/chat-task-approvals.tsx) shows each change, contract, destination, account, cost and expiry. Only a signed-in owner can answer. The client sends an operation ID and a decision. The [server](../apps/web/lib/chat-runs/approvals.ts) verifies the original tool signature and a second binding over the exact preview, target, operation, owner, thread, run, goal and deadline. No change runs until all requests in that batch have answers. Waiting freezes the task clock for up to 24 hours.
- For each approved change, a single transaction rechecks authorization, locks the contract, [applies the mutation](../apps/web/lib/chat-runs/contract-mutations.ts) and saves its receipt and checkpoint. A stopped or redirected task reports earlier changes and any approved edit that never ran. A denial or conflict cannot be repaired by retrying that field. If only part of a requested batch succeeded, the reply reports partial completion. The owner can export proposals and decisions without signing material. Contract deletion drops private run records, including unfinished work.
- Before publication, the worker checks receipts against the fields in the database. It also uses the quick reply's [quotation check](../apps/web/lib/check-reply-quotations.ts) against the same contract revision. An explicitly required quotation must appear in the reply and match. Unchecked, absent, forbidden or overlong quotations fail the check. The [request rules](../apps/web/lib/chat-runs/focus-quotes.ts) recognize common English wording. For this pilot, keep each quoted passage within 2,000 characters and use fewer than 20 per answer or file. The independent reviewer still checks meaning and relevance.

The [database regressions](../apps/web/lib/chat-runs/approvals.integration.test.ts) cover a crash after the first of two writes, rollback between mutation and receipt, stale targets before and after review, duplicate decisions, mixed denial, expired waits, changed goals, contract deletion and a second owner. Read-only questions such as “Confirm which party is responsible” offer no change. The [browser test](../apps/web/tests/task-browser/task.test.ts) uses the real handlers and worker with a synthetic identity and model. It approves notes by keyboard at 320 pixels, reloads in a separate desktop session, denies the jurisdiction and checks the stored result. The contract label is visible on both devices before the first reply. Both themes include accessibility scans.

## Phase D, step 11 — Google Calendar pilot

Enrolled owners can connect one Google account in Settings and give a timed saved task one of three calendar permissions: check availability, prepare a private draft, or send an invitation after approval. Set `CHAT_TASK_CALENDAR=1` and the four `GOOGLE_CALENDAR_*` settings from the [web example](../apps/web/.env.local.example). Invitations also need `CHAT_TASK_CALENDAR_SEND=1`, `CHAT_TASK_APPROVALS=1` and the approval secret. Every switch defaults to off. Removing a connection works with every switch off.

- **Connection.** [Migration 035](../apps/web/db/migrations/035_calendar_connections.sql) keeps one connection per owner and one owner per Google account, because Google revokes access for a whole account at once. The [consent flow](../apps/web/lib/chat-runs/calendar/connection.ts) uses PKCE, a single-use state and a host-only browser nonce. It starts only from the configured callback origin and expires after 10 minutes. It requests `calendar.freebusy`, plus `calendar.events.owned` when the owner opts in to invitations and invitations can actually be approved. Tokens are AES-256-GCM ciphertexts bound to the owner, connection, Google identity, scope and permission. The Google subject is stored as a keyed digest. Every use checks the live Google identity, and refreshes use compare-and-swap. A refused, superseded or failed consent revokes its unstored grant, unless another owner holds that Google account. Disconnecting and account deletion remove the connection locally first, then ask Google to revoke it. The export holds only the address, the permission and the connection date.
- **Tasks.** The owner picks the slot and guests in the composer's own fields: a date, a 24-hour start and end time on that day, a time zone from the list and up to five guest addresses. The [slot rules](../apps/web/lib/chat-runs/calendar/slot.ts) refuse a time in the past or more than a year ahead, a slot shorter than 5 minutes or longer than 8 hours, and a local time the clocks skip or repeat. They also refuse an invalid guest address and the organizer's own address, and count a repeated guest once. The composer and the server use the same rules. [Migration 036](../apps/web/db/migrations/036_calendar_invitation.sql) stores the exact window and sorted guest list with the task, pins the task to the connection it started with and allows one invitation per task. The message only describes the meeting. The model writes the invitation's title and description from it, but no text, quoted or otherwise, can change the slot or the guests. The model gets only the [calendar tools](../apps/web/lib/chat-runs/calendar/tools.ts) for the chosen permission: a free/busy lookup of that window on the primary calendar, a private draft stored in SignLoop, and a request to send that exact draft. There is no web research, code, file workspace or other calendar. In invite mode, [an explicit draft-only wish, a hold, an approval that must come first, or a negated, deferred or conditional send](../apps/web/lib/chat-runs/calendar/intent.ts) anywhere in the task keeps it a private draft for good. A word that can name the meeting, such as "the draft agreement" or "contract approval call", never vetoes alone. SignLoop writes the final answer from saved evidence, so the model cannot claim an event.
- **Sending.** The [approval card](../apps/web/components/chat-calendar-approval.tsx) shows the title, description, guests, local time, account, guest permissions and expiry. Approval binds the exact draft, account, goal and deadline. The [send step](../apps/web/lib/chat-runs/calendar/delivery.ts) checks free/busy again. It then records the intent and a stable event ID in the same transaction that claims the action. It checks the connection, the switches and the approval's expiry once more, then inserts the event, asking Google to email each guest, and reads it back by ID. A disconnect that lands between the claim and the request therefore stops it. A transient Google failure before the claim gets one retry. A definite access change ends the task with nothing sent. The step reserves its worst case of 10 Google requests and is charged for the ones it made.
- **Recovery.** A lost acknowledgement, a crash after the claim or a step timeout leaves the send **Outcome unknown**. Only a read-back by the same event ID can resolve it, from the owner's **Check Google Calendar**, worker recovery or Stop. Read-backs use their own allowance of eight per send, outside the run's fetch budget. Pause is refused from approval until the send is resolved, and Change direction while a send is in flight or unknown and once the invitation is decided. When the last allowed read-back still can't confirm the event, the task settles and reports the outcome as unknown. A denied, busy or rejected send can't be retried through another tool, and the task never sends a second invitation.

The 30 [database regressions](../apps/web/lib/chat-runs/calendar.integration.test.ts) cover the step's pass criteria with a synthetic Google API and real connection ciphertexts:
- **Drafts.** A private draft makes no Google request.
- **Revocation.** Revoking or replacing the connection blocks an approved invitation that hasn't been sent yet, including a disconnect between the claim and the request. Reconnecting the same Google account cannot authorize the earlier approval.
- **No duplicates.** A lost response, a worker crash after the claim and a timeout after the claim each produce exactly one insert and a read-back.
- **Denials.** A denied send offers no further send, web, code or file tool.

Further cases show that message text never changes the bound slot or guests, and that a vetoed invite stays a draft. They also cover the same fields replaying while different ones conflict, availability, transient retries, Meet links added by Google settings, the read-back allowance and its last check, a second owner and the export.

The [route tests](../apps/web/lib/chat-runs/calendar-route.integration.test.ts) refuse each bad field with nothing charged or started, and return the stored task for a resent turn after its slot has begun. The 17 [connection tests](../apps/web/lib/chat-runs/calendar-oauth.integration.test.ts) cover consent binding and replay, a superseded consent returning first, racing callbacks, scope checks, refresh, revocation, the one-owner-per-Google-account rule and removal during an exchange.

The [browser test](../apps/web/tests/task-browser/task.test.ts) fills the composer's fields on a 320-pixel phone, and sees a missing date and a guest the server refuses shown on their own fields. It then approves the exact invitation by keyboard and checks an unknown outcome on a second device without resending. It also disconnects by keyboard.

Before this commit, independent reviewers from three model families checked the step in about ten rounds, with adversarial verification of their findings: Claude, Gemini 4 Neon and GPT-6.3 Astra. None found a path to a duplicate or unapproved invitation. They found more than 100 other defects, and each was fixed or is listed below as a limit. The fixes covered:
- rechecks that could end a task without reading Google;
- transient failures treated as revoked access;
- verifier checks the app-written answer could never pass;
- a grant shared across owners;
- an older consent clearing a newer one's nonce;
- Markdown reading guest addresses as links;
- copy that claimed more than the evidence showed.

The first design read the slot and guests out of the message. Four rounds kept finding misreadings, such as a time inside someone else's quoted email, "2:00-2:30pm" read as 2 AM, or an excluded guest still invited. On the project owner's decision, structured composer fields replaced that parsing.

### Phase D validation on 15 December 2026

- With Bun 1.4.4 and Node 24.22.0, the workspace run passed 4,652 web tests, 315 engine tests and 183 gateway tests. The engine and gateway also passed directly, including the unchanged gateway contract checks. Lint, type checking and the production build passed.
- A separate run against disposable PostgreSQL 16 passed 343 tests, including the 50 calendar cases above and the two-owner deletion and export tests, which now seed a calendar connection and a pending consent. The three opt-in timed trials were excluded.
- All 41 public Chromium checks, 14 saved-task browser cases and four Workflow tests passed. The restart check completed two steps in one Workflow across process loss with no duplicate start.
- At 4× CPU throttling the sample page measured 224 ms LCP, zero layout shift and 104 ms for its slowest interaction. All parsing benchmarks stayed within budget, and the build traced every OCR asset to the parser and none to the upload routes.
- The gateway's Vercel bundle built and answered 200 on `/healthz` and 404 on an unknown path.

A local build reads `apps/web/.env.local`, and Next.js inlines its production WorkOS redirect at build time, so two public sign-in redirect checks fail locally. A build with every `.env.local` key blanked matches CI, and all 41 checks passed against it.

### Calendar rollout limits

No live Google account or OAuth client was available. The adapter follows Google's documented Calendar v3 and OAuth endpoints, but every test used synthetic responses, and no real invitation was sent. Before a pilot, run the flow against a dedicated Google test account. While the OAuth app is in Testing status, Google expires refresh tokens after 7 days and owners must reconnect. The pilot covers the owner's primary calendar only. It doesn't check guest availability and can't confirm delivery to each inbox. A slot can't cross midnight. The send veto reads English wording and errs toward a private draft. A Google account still linked to an unused SignLoop account blocks a second owner until the first disconnects. A revocation racing another owner's consent for the same account can invalidate the newer grant, which then fails closed at its next use.

## Phase E, step 12 — parallel reads and research specialists

Two switches control this step, and both default to off. `CHAT_TASK_PARALLEL_READS=1` lets an enrolled owner's ordinary saved task read independent pages at the same time. `CHAT_TASK_SPECIALISTS=1`, which also needs parallel reads, lets a price comparison hand its listed products to two read-only researchers. Both are in the [web example](../apps/web/.env.local.example) and in Turbo's environment. Calendar, contract, computation and browser tasks always run one action at a time.

- **Parallel reads.**
  - **What runs together.** At the head of a saved batch, a [read group](../apps/web/lib/chat-runs/read-groups.ts) takes up to eight consecutive reads: searches, page reads, HTTP fetches, document reads and reopened sources. At most two may be searches, and at most two may go to one host.
  - **What it costs.** The group uses one claim, the run's single task slot and one lease. It charges one attempt and one daily operation per read, so every budget matches one-at-a-time execution. If the daily cap refuses the whole group, the same wake tries again with one read.
  - **How results are saved.** All reads start together. Each one is saved through a fenced [mid-lease commit](../apps/web/lib/chat-runs/operations.ts) as soon as it and every earlier read in the batch finish. The owner sees sources arrive while the step runs. When no read is retried, source numbers match one-at-a-time execution.
  - **Retries.** A read that answers 429 with Retry-After is retried on its own, after a due time stored with it, with at most three sends in all. No later read is sent before it. Near a budget limit, a group keeps room for every retry that one-at-a-time execution could still send before a later read. The same retries are therefore approved and refused in every usage dimension.
  - **Crashes and owner actions.** A crash keeps the reads already saved and re-sends only the others. If every read was saved before the crash, the next wake folds the batch. Stop, Change direction, Pause and deletion reach every read through the shared lease within the watcher's two seconds.
- **Research specialists.**
  - **When it applies.** A comparison listing 4 to 16 products, each on its own site, may delegate once per goal version.
  - **How the work is split.** The [planner](../apps/web/lib/chat-runs/specialists/scope.ts) splits the sites into two disjoint scopes. Each [researcher](../apps/web/lib/chat-runs/specialists/delegate.ts) gets a child ID, its products' sites, a fixed share of the run's budget and a deadline. Researchers run inside the parent's lease and slot, one stage per wake: a read wave, one researcher's decision, or the report.
  - **What a researcher sees and can do.** Its prompt holds only its products, the facts to find and its own sites' pages, fenced. It never holds the owner's request, the chat, the owner's documents or the other researcher's pages. Its only tools are a page read limited to its sites, and `done`. It may read only addresses the owner listed or its own pages state, and it is asked only when such an address remains.
  - **The report.** The app writes it: each product's status, short gap codes and the numbers of readable captures. No researcher-written text reaches the parent, the owner or the export. The parent still verifies every figure and owns every file, and the task card lists the researchers.
  - **Storage.** No migration was needed. The delegation is an ordinary action, its record lives in that action's receipt, and its pages are ordinary run sources. The existing deletion and export rules therefore cover them, and the two-owner tests now include a delegation.

### Evaluation

The [arms suite](../apps/web/lib/chat-runs/arms.integration.test.ts) runs three arms on the same 18 frozen cases: one-at-a-time execution (S), parallel reads (P) and parallel reads with specialists (R). The cases are:
- the eight-vendor comparison right the first time, and its strict variant;
- the release scenario with a restart and a steer;
- a throttled vendor;
- three follow-up cases: annual-only listings with trial pages, conflicting plan pages, and an injected collector link;
- two controls;
- a kill with reads in flight;
- six isolation probes: a private document with and without researchers, Stop, steer and deletion during a step, and a second owner;
- a timed run with real reader delays, and a throttled reader.

Scripted models and frozen pages make every count deterministic. S is pinned exactly, including every model request's text and settings, on the unchanged code of commit 15c767a, and the final code reproduces it byte for byte. P, R and the verdict are pinned too. The [evaluation guide](../apps/web/evals/agent/README.md#durable-arms-durable) describes the latency model and the gates.

| | P against S | R against S | R against P |
|---|---|---|---|
| Isolation, accuracy, completion | Pass | Pass | Pass |
| Spend over the 11 comparable cases | Identical, to the token | Within bounds except C5 output (+12.9 %) | Same as against S |
| Median makespan at the nominal point | 0.815 | 0.798 | 0.979 |
| Timed C1, wall clock | 0.34 | 0.34 | — |

**P passes.** It has identical spend, the same verified completions and no isolation or accuracy regression. Its makespan is lower in every read-heavy case at every one of the six predeclared points. On the eight-vendor case the ratio is 0.59 at the reader-bound point and 0.95 at the slow-model point. On the timed case it took 0.34 of S's wall time.

**R fails the specialists rule, so `CHAT_TASK_SPECIALISTS` stays off.** On C5, two researcher decisions cost more output than the parent's single follow-up decision, and C5 takes 1.10 to 1.14 times P's makespan. C6 reaches only 0.98 times P's, short of the 0.90 bound. Scripted models measure orchestration, not judgment. Only a live trial could show whether focused researcher prompts choose better pages.

### Phase E validation on 16 December 2026

- With Bun 1.4.4 and Node 24.22.0, the workspace run passed 4,805 web tests, 315 engine tests and 183 gateway tests. The engine and gateway also passed directly, including the unchanged gateway contract checks. Lint, type checking and the production build passed.
- Disposable PostgreSQL 16 passed 565 tests, excluding the three opt-in timed trials. These include 74 parallel-read, 51 specialist and 17 lease-core cases, and the 59 arms tests with their pins. The two-owner deletion and export tests now seed a delegation.
- Browser and Workflow suites:
  - all 15 saved-task browser cases passed, including the Researchers list at 320 pixels, by keyboard, with accessibility scans in both themes;
  - all 41 public Chromium checks passed;
  - all four Workflow tests passed, and the restart check completed with no duplicate start.
- At 4× CPU throttling the sample page measured 244 ms LCP, zero layout shift and 96 ms for its slowest interaction. The parsing benchmarks stayed within budget, and the OCR trace check passed.
- The gateway's Vercel bundle built and, with CI's placeholder key, answered 200 on `/healthz` and 404 on an unknown path.

Before this commit, the work went through four stages:
1. Four designs were written independently: two by Claude, one by Gemini 4 Neon and one by GPT-6.3 Astra.
2. A judge panel scored them and merged the best into one design.
3. Three critique rounds, from Claude, Astra and Neon, added 38 binding amendments.
4. The code went through several layers of review:
   - an adversarial review of every unit;
   - a six-dimension Claude review with verifiers;
   - Astra and Neon code reviews;
   - a fix phase;
   - a second cross-model round on the fixes.

Five findings were rejected with reasons:
- Per-action send counting: it equals the serial rule.
- The dispatch window after Stop: it is the same as serial execution's.
- Storage returned for a read cut off before it stored anything: the ledger is exact.
- A serial retry's wait being kept only in the run's next wake time: this is the existing one-at-a-time behaviour.
- A researcher being asked again about a product it never saw: this is intended.

### Rollout limits

- **Release gate.** Before parallel reads are enabled anywhere, a hosted preview trial with real readers must confirm the latency ratio and the spend. A task slot may now have eight reads in flight, so up to 52 can run across the service. Page reads fall back from Firecrawl to Jina, which partly absorbs reader rate limits.
- **Rollback.**
  1. Turn both switches off.
  2. Wait at least `LEASE_SECONDS` plus `OPERATION_MS`, about 3.5 minutes.
  3. Wait until the drain query in [the read-group tests](../apps/web/lib/chat-runs/parallel-reads.integration.test.ts) returns 0. It counts unfolded batches and open group attempts.
  4. Deploy the earlier code.
- **Interrupted groups.** An interrupted group keeps its whole reservation. A Stop during the first group of eight charges 8 of the 24 page reads; one-at-a-time execution charges 3.
- **Known differences from one-at-a-time execution:**
  - When a read is retried, capture order differs, and so can the batch's last replayed excerpt. Spend stays equal.
  - Within a few operations of an owner's daily quota, a throttled group can end the run where one-at-a-time execution would spend those operations on the retry. Only the claim knows the quota.
- **Specialist limits.**
  - Specialists rely on the English comparison heuristics.
  - They need one listed product per site, and they cannot read a parent domain of a listed host.
  - "Disjoint requirements" is implemented as disjoint pairs of requirement and product.
