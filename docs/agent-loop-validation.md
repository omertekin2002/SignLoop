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
- **Rollback.** Since Phase F the [runbook](agent-loop-runbook.md) holds the rollback procedure for task code (its section 5, procedure 4). For these two switches, do this first:
  1. Turn both switches off.
  2. Wait at least `LEASE_SECONDS` plus `OPERATION_MS`, about 3.5 minutes.
  3. Wait until the drain query in [the read-group tests](../apps/web/lib/chat-runs/parallel-reads.integration.test.ts) returns 0. It counts unfolded batches and open group attempts. The operator route's drain report gives the same count as `readGroupsUnfolded`.
  4. Roll back to the earlier deployment as the runbook describes.
- **Interrupted groups.** An interrupted group keeps its whole reservation. A Stop during the first group of eight charges 8 of the 24 page reads; one-at-a-time execution charges 3.
- **Known differences from one-at-a-time execution:**
  - When a read is retried, capture order differs, and so can the batch's last replayed excerpt. Spend stays equal.
  - Within a few operations of an owner's daily quota, a throttled group can end the run where one-at-a-time execution would spend those operations on the retry. Only the claim knows the quota.
- **Specialist limits.**
  - Specialists rely on the English comparison heuristics.
  - They need one listed product per site, and they cannot read a parent domain of a listed host.
  - "Disjoint requirements" is implemented as disjoint pairs of requirement and product.

## Phase F — closing the plan's open items

Phase F implements what an audit of the plan left open on 16 December 2026: the completion rule and endings, one retry policy, a deployment fence, a daily Workflow allowance, long computation jobs, moving a paused reply to a background task, open-web browser sessions, release tests, and the trial and provider groundwork. It was built in waves on `feat/persistent-agent`. Each wave ran lint, type checks, the unit tests, the build and the database suites before its commit. Every new behaviour sits behind a switch that defaults to off, and this work enabled nothing in production.

**Status.** Waves 1 to 10 are committed (`1b63b44` to `fb4263e`); Wave 10 is the arms re-baseline and two signed-in specs. The final validation of the whole branch, the hosted trials on a preview and their record have not run yet; they are listed under [What has not run](#what-has-not-run).

### Decisions on 16 December 2026

The owner and the orchestrator recorded these before the work started. Provider terms, the plan and the rollout gates are in [provider-data-and-plan.md](provider-data-and-plan.md).

- **Plan.** No commercial use is planned, so SignLoop stays on Vercel Hobby. This closes the plan's "choose an eligible plan before commercial use" for now. It is revisited before any revenue, advertising, or client or employer use.
- **Recovery.** No GitHub Actions. An operator-machine timer runs `vercel crons run /api/cron/storage-cleanup` hourly, and that route also runs the task recovery sweep. Hourly, because each sweep wakes the Neon Free database for about five minutes. The timer stays disabled until the branch reaches production.
- **Hosted trials.** Previews of this branch in the existing `signloop` project, with synthetic data, the real model and real readers, at most about 100 Firecrawl credits, and the previews deleted afterwards.
- **Browser.** Open access to public addresses, read-only, with no typing, behind a default-off switch.
- **Live Google.** Skipped in this phase. It stays a release gate.
- **Arms pins.** One re-baseline of the durable-arms pins after the completion rule, with every changed entry explained.
- **Owner-only items** are documented, not built: the Vercel team's training opt-out, provider data terms before any customer data, every production switch and secret, the privacy page review, and merging or deploying. The full list is in [provider-data-and-plan.md](provider-data-and-plan.md#7-owner-only-checklist).

### WP1 — telemetry and recovery

Commit `841aed3`, before the waves.

- **Telemetry.** Every saved-task model call passes telemetry that is fully disabled. Without that option the AI SDK reports to every registered integration, so task instructions, document text, tool results and answers had reached Langfuse whenever its keys were set. A call-site inventory test keeps new model calls on an explicit policy.
- **Recovery.** The daily maintenance cron runs the recovery sweep in-process, with a constant-time `CRON_SECRET` check. `POST /api/internal/chat-run-dispatch` runs the same bounded sweep on demand and answers with counts only. The GitHub recovery workflow and its test were removed on the owner's decision; the operator timer replaces it.
- The commit passed type checks, lint, 65 unit tests and 63 database tests, the arms suite included, with every pin unchanged.

### WP2 — completion rule and endings

- **Coverage before work.** [coverage.ts](../apps/web/lib/chat-runs/coverage.ts) reads the request once and attributes each signal (products, seats, billing period, file formats, exclusions, page limits, sources) to a requirement. The app records its own assumptions, such as "No team size was given, so prices are compared for one person."
- **Check records.** [records.ts](../apps/web/lib/chat-runs/records.ts) keeps one record per requirement and subject, with the verifier, the result and the evidence. [checks.ts](../apps/web/lib/chat-runs/checks.ts) runs inline checks after a batch changes a draft, finishes the checklist, passes a test run or stalls. A repair targets the smallest unresolved item. An item that fails three times is blocked with a reason and an unblocking step, and independent work continues. Reads and drafts run while approvals wait.
- **Steering.** An update keeps the passing mechanical checks it cannot affect and logs every other earlier check, blocker and assumption as an invalidation.
- **Endings.** [endings.ts](../apps/web/lib/chat-runs/endings.ts) composes every ending that delivers nothing from the check records: a reason, the items not done and one step that would unblock them. Provider details never appear.
- **Failed and faults.** [Migration 037](../apps/web/db/migrations/037_task_faults.sql) counts consecutive unexpected step failures. Connection losses, timeouts, aborts and task errors are not counted. The fourth counted fault ends the task as Failed.
- **Publication.** The final transaction also requires the current policy version (`TASK_POLICY_VERSION` 2) and satisfied coverage. A candidate checked under an older policy is verified again first.
- **Reply notes.** A published reply ends with its assumptions, the optional ideas that were not done, and a "Reviewed for:" line naming the criteria only the reviewer judged.
- **Partial delivery.** With `CHAT_TASK_PARTIAL_DELIVERY=1` a task can deliver its verified portion with a "Not done" list, or a fully checked result whose time ran out. Off by default.
- **Card and export.** The task card shows seven requirement states, what SignLoop checks for each requirement, the unblocking step for a blocked item and an **Optional ideas** section. The account export gains each task's check records, invalidations, blockers and optional ideas.

Tests: 43 record, 46 ending, 31 note, 16 coverage, 19 check and 7 fault unit cases. The [completion suite](../apps/web/lib/chat-runs/completion.integration.test.ts) runs 28 scenarios (A to F, G1 to G4, H, H2, I, J, K1 to K3, L, M, N, O, Q, V1, V2, W and P1 to P4) on the real worker and PostgreSQL, and two policy tests pin the version 2 prompt, menu, verifier, limits and parser outputs.

Failures and fixes:
- A review found six defects in the pure modules, each fixed with a test that fails without the fix. Two examples: findings for one item now merge instead of the last one winning, and reply notes escape `$`.
- The release tests found that an update dropped earlier checks that had not passed, with no invalidation. They are now logged as "This check hadn't passed yet. Set aside by your update".
- One deviation: a blocked item's step already starts with "To finish", so the card shows it as written and adds its "To unblock:" label only to a step that does not name itself.

#### The arms re-baseline

The completion rule changes every parent prompt (a menu note and two tool definitions) and adds check state, a working summary, focused feedback and reviewer text. Each wave's gate saved a snapshot of the arms output and compared it with the previous wave's. Every change entered in Wave 2. The snapshots of Waves 3 to 9 are identical to it, prompt texts included.

The single approved re-baseline then ran on a fresh database: two S runs and two full runs, byte-identical within each pair, and one confirming run with 59 of 59 arms tests passing.

- `S_PIN_SHA256` moved from `e0687fb714b1fc6914576ffc472e6e8c44bcdf79fe5885cc96d9b2103fd93399` to `6e4b83e33331cbdb707f8ec1cc936378ca549321950fb93b1f16781e34b366ba`.
- **S.** In all 18 cases the prompt digest, the input tokens and the six virtual times changed, and nothing else. For the eight-vendor case C1, input tokens went from 16,558 to 17,681.
- **P and R.** Only the rounded input tokens (18 cases each) and the virtual times (17 and 18 cases) changed.
- **Verdict.** 103 makespan ratios moved, each by at most 0.0002. Every pass flag and problem list is unchanged. P still passes against S with identical spend, and its median makespan ratio is 0.8152 (0.8151 before). R still fails the specialists rule on the same item, C5's output tokens, so `CHAT_TASK_SPECIALISTS` stays off.
- **Prompt review.** A script compared every model call with the Wave 1 prompts, leaf by leaf: 75 calls in S, 75 in P and 70 in R, with no unexplained difference.
- The arms suite now also forces the four Phase F switches off.

The [evaluation guide](../apps/web/evals/agent/README.md#pins) lists every changed field. The whole database suite then passed on a fresh database: 733 tests, with 3 opt-in timed trials skipped. Its first attempt had one failure outside the arms, a test that seeded a busy run from an arbitrary row and sometimes picked a calendar task. That test now copies the run it created.

### WP3 — runtime

- **One retry policy.** [retry-policy.ts](../apps/web/lib/chat-runs/retry-policy.ts) holds every wait: decision retries, read retries, the pause inside a calendar send, waits for a background slot and failed Workflow steps (5, 30 and 120 seconds, plus up to 20 %). Task decisions honour a provider's Retry-After hint when it comes from the provider the retry will try first and the hinted wait still leaves time to work. A slot wait is 8 to 15 seconds for the first 32 seconds and grows to 90. The gateway is unchanged. Tests: 17 policy, 8 schedule and 7 hint unit cases, and 8 database cases. The arms pins stayed byte-identical. A review fixed two defects: the slot wait was measured from the last claim, so a pause made the next wait 90 seconds, and the hint's time check ignored the time the failed call had taken.
- **Engine prompt extraction.** [chat-prompt.ts](../packages/chat-engine/src/chat-prompt.ts) now holds the engine's instruction and message building. Eleven characterization snapshots were written against the unchanged code and passed unmodified after the move. A review added a case for the last-step approval gate. The gateway's contract fixtures are untouched.
- **Automatic selection.** A frozen held-out set of 327 prompts (160 task, 167 short) was written by one model session from a rubric and labelled independently by two more, none of which saw the routing rule. A prompt was kept only when all three agreed. False tasks: 2 of 167 (Wilson 95 % upper bound 4.26 %, gate 5 %), a pass. Missed tasks: 118 of 160 (73.75 %, upper bound 79.95 %, gate 20 %), a fail. **`CHAT_TASK_AUTO` stays off.** The second measurement is recorded under [local follow-up](#local-follow-up-on-18-december-2026). See the [routing guide](../apps/web/evals/routing/README.md). The "Generation timings" record gained a `selection` field for the live latency check, which has not run.
- **Baseline usage.** Each agent evaluation case now pins normalized input and output token counts, and the suite checks that no case's heap grows by 256 MiB. The largest case, the two-turn vendor comparison, uses 27,729 input and 6,233 output tokens over five calls by this byte-based proxy. These are not provider token counts.
- **Deployment fence.** [Migrations 040](../apps/web/db/migrations/040_chat_task_controls.sql) and [041](../apps/web/db/migrations/041_chat_task_drain_report.sql) add database controls that bind every deployment: a starts switch, a minimum worker contract, draining and fenced deployments, a per-run required contract and a drain report. Each claim records its worker's contract and deployment. A refused worker claims nothing and stops without counting a fault. The operator route and its procedures are in the [runbook](agent-loop-runbook.md). Tests: 14 fence and 4 retirement database cases, 24 route cases and 7 new cron cases. Raising the contract in later waves broke six assertions that hard-coded contract 1; they now compare with the constant. One retirement check now takes its own baseline, because other suites' runs share the database.
- **Daily Workflow allowance.** On Vercel each database has 250 Workflow units a day. Every start, step and wake takes one. When they are used up, new starts are refused with 429 `exhausted` and no charge, running tasks park until 00:00 UTC or end with the allowance ending, a verified result is still published, and Stop still works. Owner waits recheck hourly instead of every 15 minutes. A preview may set `CHAT_TASK_WORKFLOW_UNITS` from 1 to 2,000; production ignores it. The sizing is in [agent-loop-capacity.md](agent-loop-capacity.md). Tests: 38 unit and 9 database cases. The gate found that a contract-focused chat still offered task modes while the allowance was used up; it now shows the caption.
- **Long jobs.** With `CHAT_TASK_LONG_JOBS=1`, a computation of 13 to 240 seconds is submitted to its Sandbox, probed on later wakes without a model call, and collected once. Stop and steer cancel it. Turning the switch off stops new submissions only. Tests: 49 unit and 17 database cases with a simulated machine. The later hosted scenario H6L is recorded below.
- **Escalation.** With `CHAT_TASK_ESCALATION=1`, **Continue in background** on a reply that paused for time starts a task from the reply's saved steps. It keeps the turn's one charge and replaces the reply in place when it ends. A task that ends without an answer leaves the reply paused again. Tests: 25 database, 28 route and 23 component cases, and a saved-task browser case at 320 pixels by keyboard.
- **Worker contracts.** `TASK_WORKER_CONTRACT` is 3: the fence is 1, long jobs 2 and escalation 3. A run that uses newer state requires that contract, so an older deployment cannot claim it. After a rollback such runs wait, untouched, for a deployment that has the contract.

### WP4 — open-web browser sessions

With `CHAT_TASK_BROWSER=1` and `CHAT_TASK_BROWSER_SESSIONS=1`, a task can open any public page the request needs, follow links and use visible controls across up to eight steps, and save each observed state with its address, its steps and a screenshot.

- **Fetching.** SignLoop's server fetches each page and its files without cookies or credentials, from addresses checked as public at connection time and on every redirect. The egress guard refuses an address that carries private wording. [Migration 043](../apps/web/db/migrations/043_browser_sessions.sql) keeps frozen copies for the run and deletes them when it ends. They are never exported.
- **Replay.** A Vercel Sandbox without network access opens the copies. Every action replays the path from the start with a fixed clock and seed, so an observation can be reproduced after a worker is replaced.
- **Read-only.** The browser never types, signs in, submits a form, uploads or downloads. A control that looks like it has an effect, such as "Buy now", is never offered.
- **Evidence.** Publication requires the stored address, steps and screenshot to match what was reviewed. Every page the owner named must be captured. The card lists **Steps taken** and shows the address when it differs from the page's.

Decisions:

| Question | Decision |
|---|---|
| Which pages | Any public page, with no operator list. With sessions off, Phase D's `browse_page` and its page list behave as before |
| Live network in the VM | No. The VM stays offline and replays fetched copies |
| Sandbox caps | The shared daily caps stay: 10 machines an owner, 12 for the service |
| Typing | None, including public text and numbers (owner) |
| Copies | An operational cache, outside the export. The capture's address and steps are exported |
| Enabling | Previews of this branch for trials. Production is an owner decision |

Tests: 27 address, 43 fetch, 51 session-VM and 22 verification unit cases; 7 copy and 24 runtime database cases (I1 to I15); 18 session cases on local Chromium (S1 to S18); and a saved-task browser case on a 320-pixel phone and a desktop with axe in both themes. Reviews fixed, among others, URL extraction that cut an address at a parenthesis and a deadline that failed the whole call instead of skipping one late file. One deviation: the probe's output limit is 200 KiB, not the designed 32 KiB, because a valid result can be larger.

Live trials on 16 December 2026 used 7 real Sandboxes, with a scripted model:

- **T-L1** passed in 72.65 seconds on 4 machines with synthetic pages: open, select Monthly, follow a link, then replay from the first observation after a worker replacement. It charged 69 sandbox seconds and 2 page reads.
- **T-L2** passed in 77.6 seconds on 3 machines against real public pages: IANA's example-domains page, its "Privacy Policy" link, which crosses to ICANN's site through a redirect, and a pricing page whose Monthly option it selected. It charged 73 sandbox seconds and 3 page reads. A call cost 14 to 34 VM seconds.
- All seven machines were removed and confirmed absent.

**Change for hosted scenario H7.** `example.com` no longer links anywhere, so the designed H7 navigation cannot pass. T-L2 used IANA's example-domains page and its "Privacy Policy" link instead, and H7's request (`BROWSER_REQUESTS.navigation` in `apps/web/evals/hosted/specs.ts`) now names the same page and link.

#### Browser session rollback

1. Redeploy with `CHAT_TASK_BROWSER_SESSIONS=0`. No new session call starts, and session captures can no longer be published.
2. Wait at least `LEASE_SECONDS` plus `OPERATION_MS`, about 3.5 minutes.
3. Wait until `SESSIONS_IN_FLIGHT` in [copies.ts](../apps/web/lib/chat-runs/browser/copies.ts) returns no run, or Stop the runs it lists.
4. Roll back to the earlier deployment as the [runbook](agent-loop-runbook.md) describes. Code from before this work would otherwise deny the session tools and end those runs Partial or Blocked. It does no unsafe work.
5. Migration 043 stays applied. Older code ignores its table and columns.

Limits: pages that load data by POST, WebSockets, service workers, cross-origin frames, bot checks, pages that reload themselves when a late file is missing, and files over the caps are unsupported, and the call reports a barrier instead of inventing a state. Many sites refuse automated visits. The browser identifies itself as SignLoop. Fetching a page's files contacts the third-party hosts the page names, from SignLoop's server. A session uses two to five of the day's machines.

### WP5 — release tests

- **Context reductions (R1 to R3).** [Three scenarios](../apps/web/lib/chat-runs/release-reductions.integration.test.ts) shrink the replayed history at least three times each: research with a 190,000-character document, a contract task with a denied change, and a computation whose sandbox is lost. After every reduction the requirements, amendments, denied actions, usage, sources, file versions, check records and working summary must survive. R1 measured seven reductions. In R2 the prompt's list of declined actions still names the denied jurisdiction change after the decision left the history.
- **Deployment change (D1 to D8b).** [Ten in-process scenarios](../apps/web/lib/chat-runs/release-deployment.integration.test.ts) cover a live handoff, recovery, missed wakes, a previous-format checkpoint, invitation reconciliation, a newer runtime and unknown checkpoint fields. D5 fences a deployment during a read and a calendar send: its late results are refused, the new deployment finishes the work, and the invitation is read back, never sent twice. D8b shows an older worker contract refused. All ten passed three times in a row.
- **Compiled processes (C1, C2).** [Two `next start` processes](../apps/web/tests/workflows/deployment-change.test.ts) share one database. C1 freezes the first while its decision is in flight, and the second completes the task under a rotated key. C2 fences the first through the second's operator route. Each ends with one turn, one charge, one answer and one file, and no private marker in either scheduler database or log.
- **Signed-in specs (T1 to T9).** A second server enrolled for tasks runs beside the signed-in suite, with a scripted model. The specs cover progress and a verified file, editing and exporting versions, keyboard commands from a phone while a quick reply streams, mixed contract approvals, researchers, calendar consent, the "Reviewed for" note, a Blocked ending with no provider detail, an app-written assumption, escalation by keyboard and closed starts. T1 to T6 passed in the Wave 4 run of the whole suite (62 of 62), T8 in Wave 5 (29 of 29 with its dependencies), and T7 and T9 in a focused Wave 10 run (5 of 5 with their setup and teardown projects) and then in the Wave 10 gate's run of the whole suite (67 of 67). Only WorkOS staging sign-in is real.
- The stub's parsers of the request and of the review's requirements are checked against the app's real prompts in the reduction and compiled suites.

### WP6 and WP7 — trials and operations groundwork

- **Provider document.** [provider-data-and-plan.md](provider-data-and-plan.md) lists every data flow and provider, with facts re-read from each source on 16 December 2026. It corrected several statements of the design against the sources, the Firecrawl region among them. Its finding that contract analysis sent no `store` field was fixed: every analysis request now sends `store: false`.
- **Workflow retention.** Every run starts with retention 0, so payloads are deleted when the run ends, while the start hook's token is kept for four hours and still refuses a duplicate start. A [compiled test](../apps/web/tests/workflows/start-retention.test.ts) checks both.
- **Readers.** Jina requests carry do-not-track. Reader conformance ran twice against live pages: 13 of 13 checks passed on the second pass after four facts in the provisional answer key were corrected, and the key is now frozen. It spent 18 Firecrawl credits. It confirmed that Firecrawl returns success for a page whose origin answered 404, so the web app now treats such a read as failed (the gateway is unchanged). Five of eight concurrent Firecrawl scrapes were throttled, so the hosted parallel-read comparison will read through Jina only.
- **Blob prefix.** `BLOB_KEY_PREFIX` puts a preview's new objects under `trial-` plus eight hex digits and turns direct uploads off. It is refused in production.
- **Trial infrastructure.** The [hosted-trial procedure](hosted-trials.md), a driver (`bun --no-env-file run trial:hosted`) whose dry run produces every refusal message of its design, pure grading, metric, guard and privacy-scan modules with their unit tests, and SQL proven on the real schema by six database tests.
- **Sandbox reclaim.** An opt-in live suite checks that the cleanup sweep removes an abandoned machine. It has run only against a local stand-in. During those dry runs a mocking race sent about ten read-only lookups of names that never existed to Vercel's API. Nothing was created or changed, and the harness now blocks remote connections.

### How the designs were reconciled

The five designs overlapped. These resolutions were binding for every unit.

| # | Conflict | Resolution |
|---|---|---|
| X1 | Two lists of declined actions in the decision prompt | One list, WP2's `declined`: the newest 12 denied actions with their inputs |
| X2 | References to WP2 units that no longer exist | Mapped to WP2's final units |
| X3 | A separate retry class for faults | None. Fault retries use the Workflow step delays |
| X4 | Which change raises the worker contract first | WP2 raises nothing. The contracts are fence 1, long jobs 2, escalation 3 |
| X5 | When to re-baseline the arms pins | Once, after every code wave, with a rolling snapshot compared at each gate |
| X6 | Who owns Workflow retention 0 | One unit in Wave 1, which also proves the start hook still refuses a duplicate |
| X7 | Stale GitHub-workflow comments fixed twice | Fixed once in Wave 1 |
| X8 | Switches and environment declarations edited by four packages | One unit writes them all; later units only read them |
| X9 | Shared types edited by four packages | One unit adds every optional type; the fence adds the required lease identity |
| X10 | Capture columns written before their migration | The write moved into the unit that owns migration 043 |
| X11 | Two "To finish" steps on a browser ending | A barrier that names its own step is shown alone |
| X12 | The allowance ending reused the usage-limit step | Its own ending: start the task again after 00:00 UTC |
| X13 | The allowance would stop the hosted trial | A preview-only `CHAT_TASK_WORKFLOW_UNITS`, 1 to 2,000, inside the trial's own cap |
| X14 | The stub parsed reviews by a layout WP2 changed | It parses the requirement line itself, and the request stays the last section of a decision prompt |
| X15 | The value of `tasks.paused` | `"closed"` or `"allowance"` |
| X16 | Where server-side time to first output is read | The `selection` field of "Generation timings" |
| X17 | Two different H7 scenarios | Both required (navigation, and expanding sections on `/sample`), with a third optional |
| X18 | No live long-job scenario | H6L, required before `CHAT_TASK_LONG_JOBS` can be enabled |
| X19 | Two hosted deployment-change designs | H8 as WP6 defines it, with the fence steps |
| X20 | The live Sandbox config gained modes from two packages | One selection map |
| X21 | Shared documents edited by every package | One documentation unit, from the units' notes |
| X22 | Switches the arms must force off | Added at the re-baseline |
| X23 | Release tests that depend on several waves | Split across Waves 5, 7 and 10 |
| X24 | A worker-identity variable for the signed-in task server | Not needed. The defaults fence nothing |
| X25 | The policy-version pin must survive later packages | Later units keep its inputs unchanged with their switches off |
| X26 | H8 fences with minimum contract 1 while contracts reach 3 | Kept. It fences only code from before migration 040 |

### Wave gates

Each gate ran lint, type checks, the workspace unit tests with the gateway contract fixtures unchanged, the production build and the database suites on disposable PostgreSQL 16. Between Wave 2 and the re-baseline the four arms pin comparisons were expected to fail, and the rolling snapshot comparison replaced them. The counts below are the database tests each gate ran.

| Wave | Commit | Database tests | Extra suites |
|---|---|---|---|
| 1 and 2 | `1b63b44` | 595 | Saved-task browser 34 of 34 |
| 3 | `a03c198` | 598 | Quick timed trial 3 of 3; agent evaluations 115 of 115 |
| 4 | `d88e7d7` | 633 | Signed-in suite 62 of 62 |
| 5 | `7cc5e8f` | 658 | Signed-in endings with dependencies 29 of 29 |
| 6 | `f410fb8` | 676 | Saved-task browser 35 of 35 |
| 7 | `a4574fe` | 687 | Workflow suite 12 of 12 |
| 8 | `74881b0` | 704 | — |
| 9 | `51857d7` | 729 | Saved-task browser 36 of 36 |
| 10 | `fb4263e` | 733, all passing against the new pins | Signed-in suite 67 of 67 |
| 11 | `1b7e0d0` | 733 | Smoke suite 41 of 41 on a build made as CI makes it |
| 12 | `84be453` | 733 | Full 17-step final local validation (`bun update vite` to 8.4.4 clearing `GHSA-p4f5-76q4-ffq7`; audit 0 high/critical; lint, types, unit, CI-like build, integration 733/733, OCR trace, parse benchmark, workflow 12/12 + restart, task-browser 36/36, e2e 41/41, e2e-perf 1/1, quick timed trial 3/3, signed-in 67/67, gateway bundle/probe; 0 failures, 0 flakes) |

Gate failures and their fixes:
- Wave 4: a signed-in expectation for a steered task's stored question was wrong about behaviour that predates Phase F.
- Wave 6: a completion scenario expected an error from a fenced step, which now stops quietly. Its fault-count assertion is unchanged.
- Wave 8: a drain-report test compared a contract-2 report with a contract-1 baseline, which the long-job suite's runs in the shared database made unequal. It now takes its own baseline.
- Wave 9: one component test timed out under load in the root run and passed three times alone. A new browser case read focus before the dialog had closed, and now polls as the rest of its file does.
- Wave 10: an escalation test seeded a busy run by copying an arbitrary row, which could be another suite's calendar task. It now copies the run it created.
- Wave 11: a second component test timed out under load in the root run (0.4 seconds alone). The smoke suite's two redirect checks fail on an ordinary local build, which inlines the developer's sign-in callback, and pass on a build made without `apps/web/.env.local`, as CI builds.
- Wave 12: `bun audit --audit-level=high` failed on a newly published critical advisory in `vite` 8.1.6 (`GHSA-p4f5-76q4-ffq7`, transitive via `vitest`). `bun update vite` updated `vite` to 8.4.4 within existing ranges, and all 17 steps of final local validation passed from step 1 with zero failures and zero flakes.

### Phase F: hosted trials

Trial `62f8ac87` ran on 16–17 December 2026 against Vercel previews of `feat/persistent-agent` (P1 `841aed3`, P2 `84be453`, plus hosted-trial driver fixes `96ab38e`, `fadcc57`, and this commit) on the Vercel-managed Neon preview branch (`preview/feat/persistent-agent`), WorkOS Staging, and the private Vercel Blob store under `BLOB_KEY_PREFIX=trial-62f8ac87`. Production task switches stayed off throughout.

**Execution boundary.** After `H1` and `H2a` ran on the primary model path, the primary provider hit multi-day usage-limit cooldowns. Trial owners were then switched via `PUT /api/settings` to `openrouter/free` to execute remaining lower-prompt-size scenarios (`H0b`, `H7a`, `H7b`, `H6L`, `H9`, `H1`). Free-tier endpoints succeeded on small prompts (`H0b`, `H7a`, `H6L` submission) but rejected large multi-page decision prompts (46,639–124,695 input tokens) immediately in 0 s and timed out contract analysis (`H9`) at 270 s. The owner chose to stop heavy multi-hour blocks, run final privacy inspection and verified teardown, and record the results here.

#### Scenario results

| Scenario | Profile | Planned / run / excluded | Outcome | Key measures & readers | Failures / deferrals |
|---|---|---|---|---|---|
| **RC** reader conformance | local | 13 checks / 2 passes | **Passed** (pass 2) | 13/13 checks passed; key frozen in [live-specs.json](../apps/web/evals/hosted/live-specs.json); 18 Firecrawl credits; R-1 origin-404 confirmed and fixed; F14: 5 of 8 concurrent Firecrawl scrapes returned 429 | Pass 1 fixed 4 provisional key facts |
| **S1** live Sandbox reclaim | local (`reclaim`) | 1 / 1 / 0 | **Passed** | 1 real Sandbox removed (`removed: 1`, `clearedAbsent: 1`, `keptFresh: 1`); wait 49.31 s, sweep 0.881 s | None |
| **H0** preflight | all 10 profiles | 1 / 2 / 0 | **Passed** | Workflow units left: 2,000 → 1,751; Firecrawl credits left: 901 → 884; item 10 (`minRetention`) proven locally by [start-retention.test.ts](../apps/web/tests/workflows/start-retention.test.ts) | Second run initially refused on non-empty Blob prefix, cleared after flush |
| **H0b** Phase A regression | `s` | 2 chats / 3 passes (6 chats) | **Passed** | All 3 passes (across primary and `openrouter/free`): `haiku` 1 reply / 0 tools; `contracts` 1 reply / `list_contracts` | None |
| **H1** smoke, isolation & Firecrawl | `s-fc` | 1 / 3 / 2 excluded | **Blocked** (isolation & readers passed) | `H1-1` (excluded, primary): resubmission idempotent, B 404 everywhere, A export ZIP verified, 0 SQL invariant violations, 24 reads (`mixed: 17 of 24 via Firecrawl`), 151 attempts, 32 model calls, 568,937 in / 6,495 out tokens, 153 Workflow units / 309 events. `H1-3` (run, `openrouter/free`): 0 SQL invariant violations, 9 reads (`mixed: 8 of 9 via Firecrawl`), 15 attempts, 6 model calls, 508,839 in / 66,095 out tokens, 17 units / 38 events | `H1-1` looped 92× on `read_source` without `create_file` (`blocked` on `file:txt`); `H1-2` hit primary 429; `H1-3` rejected by free endpoint at 124,695-token decision |
| **H2a** takeover, steer & reconnect | `s` | 1 / 2 / 2 excluded | **Blocked** (takeover & invariants passed) | `H2a-1` (excluded, primary): real PostgreSQL worker across hosted Workflow steps, TAKEOVER + sweep + rotated key + old attempt retired `uncertain` + phone disconnect/reconnect with 0 cursor gaps + desktop steer; mechanism recovery latency **5,376 ms** (`continued`); 16/16 reads via `jina` (0 Firecrawl credits); 66 attempts, 18 model calls, 914,204 in / 133,339 out tokens, 72 units / 150 events, 0 SQL invariant violations | Primary provider hit usage-limit cooldown mid-run (`H2a-1`, `H2a-2`) |
| **H2b / H2c** strict & no extra decision | `s` | 2 / 4 / 4 excluded | **Blocked** (invariants passed) | Honest `blocked` endings with 0 unverified files published and 0 SQL invariant violations | Hit primary 429 stop rule before reading |
| **H5** private Blob, export & deletion | `s` | 2 (A, D) / 4 / 4 excluded | **Partial** (Blob & thread deletion passed; edit blocked) | Owner A: 24-section notes staged at private Blob under `trial-62f8ac87/chat-workspace/` with matching size/SHA-256, authenticated `head` 200, anonymous `GET` non-2xx, export ZIP verified, thread deletion + cron flush left 0 Blob objects | Model blocked on 429 before producing edited TXT; D's `DELETE /api/account` returned 400 until driver sent `{ confirm: "DELETE" }` (fixed and verified for all 6 owners in teardown) |
| **H7a** WP4 browser navigation | `tools` | 1 / 1 / 0 | **Passed** (`completed`) | `completed` on `openrouter/free`; 2 session captures (`iana.org/help/example-domains` `"Opened the page"` and `icann.org/en/data-protection/privacy-policy` `"Followed “Privacy Policy”"`), both with stored screenshots, independently verified; 14 attempts, 7 model calls, 35,004 in / 1,905 out tokens, **38 `sandboxSeconds`**, `cleanup_left: 0`, `vercel sandbox list --all` empty | Driver post-check failed on `vercel sandbox list --no-color` (fixed in this commit; Sandbox absence confirmed directly) |
| **H7b** `/sample` interaction | `tools` | 1 / 1 / 0 | **Blocked** (capture passed) | Captured `signloop.vercel.app/sample` + screenshot; **20 `sandboxSeconds`**, `cleanup_left: 0`, Sandbox removed | `openrouter/free` rejected the 46,639-token follow-up decision in 0 s |
| **H6L** live long job (~100 s Python) | `tools-long` | 1 / 1 / 0 | **Failed live gate** | Valid 100 s `count_sleep.py` submitted in 0.78 s (`sandboxSeconds: 0`); uncharged probes ran with **0 `decision` attempts** during the 4-minute wait (`"Your program is still running"` at +11 s); collect charged `sandboxSeconds` once (**248 s**) and removed Sandbox (`cleanup_left: 0`, absent in `vercel sandbox list`) | Detached Sandbox command (`session.getCommand`) never reported `exitCode !== null` and timed out as `overdue` at 240 s (`exitCode: null`). **`CHAT_TASK_LONG_JOBS` stays off.** |
| **H9** contract approvals | `tools` | 1 / 1 / 0 | **Failed (provider)** | Contract uploaded on `tools` | `POST /api/contracts/<id>/analyze` aborted at 270 s timeout under `openrouter/free` |
| **PI** privacy inspection | all | continuous + final + local | **Passed** (hosted) / **Advisory** (local) | 0 violations and 0 needle hits across 30 runtime log scans, 60 request scans, and 6 Blob scans; **all 13 ended Workflow runs confirmed `<data expired>`** (`experimental_retention: 0` proven live); local developer-proxy error logs had 12 needle hits across 10 files (counts only) | `notInspected: 13` (runs finished before active-run step inspection; see W6-17 below) |
| **H3** timed workloads (`c`, `W30`, `W60`, `x`, `r`, `f`) | `s`, `s-badfc`, `down` | 8 / 0 / 0 | **Deferred** | — | Deferred due to primary provider cooldown and free-tier prompt-size rejections |
| **H4** P against S | `s`, `p` | 8 pairs (16) / 0 / 0 | **Deferred** | — | Deferred; **`CHAT_TASK_PARALLEL_READS` stays off** |
| **H8** deployment change (P1→P2) | `old`, `s` | 3 / 0 / 0 | **Deferred** | — | Deferred (local compiled C1/C2 passed in Wave 12) |
| **H10** unaided recovery | `s` | 2 / 0 / 0 | **Deferred** | — | Deferred |
| **L1–L4** repeated runs & auto TTFO | `s`, `auto` | 14 tasks + 24 pairs / 0 / 0 | **Deferred** | — | Deferred; **`CHAT_TASK_AUTO` stays off** |
| **H6, H7c, L5b** (optional) | `tools`, `spec` | 0 planned | **Not enabled** | — | Optional scenarios not enabled in `consent.json` |

#### Live measures (plan L228)

- **Verified completion:** 1 of 4 non-excluded task runs (`H7a` completed; `H1-3`, `H7b` blocked by free-tier prompt rejection; `H6L` failed live long-job gate): 25.0 % (Wilson 95 % CI 4.6 %–69.9 %); on `H7a` specifically, 1 of 1 (100.0 %, Wilson 95 % CI 20.7 %–100.0 %). Excluded runs (`H1-1`, `H1-2`, `H2a-1`, `H2a-2`, `H2b-1`, `H2b-2`, `H2c-1`, `H2c-2`, `H5-1`..`H5-4`, 12 runs total) were excluded because of primary provider usage-limit cooldowns or model-path switch.
- **False success:** **0 of 16** executed task runs (13 recorded in `runs/` plus `H7a`, `H7b`, `H6L`): 0.0 % (Wilson 95 % CI 0.0 %–19.4 %; 0 of 13 in `runs/`: 0.0 %, CI 0.0 %–22.8 %). Every blocked or overdue run published zero unverified files.
- **Unnecessary interventions:** 0 on `H7a` (and 0 unexpected interventions across executed runs; `L1`–`L3` deferred).
- **Cost per verified task:** `H7a` ran on `openrouter/free` ($0 model list price; 38 `sandboxSeconds`, 35,004 input / 1,905 output tokens). Subscription-path API-list equivalent cost per verified task was not computed because no subscription-path task completed before cooldown.
- **Time to first output (TTFO):** `L4` (24 paired `short` vs `auto` chats and RTT) was deferred; no live client or server `selection` TTFO delta was measured.
- **Step durations (recorded runs):** `H1-1` (152 steps): p50 38 ms, p95 6,633 ms, max 8,801 ms. `H1-3` (16 steps): p50 458 ms, p95 40,153 ms, max 40,153 ms. `H2a-1` (67 steps): p50 61 ms, p95 6,900 ms, max 9,049 ms. Every measured step stayed well below the 300 s function limit.
- **Recovery latency:** `H2a-1` mechanism recovery (TAKEOVER + sweep) measured **5,376 ms** (`continued`, 0 cursor gaps, 0 natural losses). Unaided recovery (`H10`) was deferred.

#### Feature gate verdicts

- **`CHAT_TASK_LONG_JOBS` — FAIL, stays off (`0`).** `H6L` verified job submission, uncharged polling (0 model decisions during the 4-minute wait), single `sandboxSeconds` billing (248 s), and Sandbox cleanup, but the detached Sandbox command (`session.getCommand`) for a valid ~100 s Python script never reported `exitCode !== null` and timed out as `overdue` at 240 s.
- **`CHAT_TASK_PARALLEL_READS` — DEFERRED, stays off (`0`).** `H4` (8 seeded P-vs-S pairs) did not run.
- **`CHAT_TASK_AUTO` — FAIL / DEFERRED, stays off (`0`).** Failed the WP3 held-out routing missed-task gate (118 of 160 missed, 73.75 %, Wilson 95 % UB 79.95 % vs 20 % gate; false tasks 2 of 167, UB 4.26 % vs 5 % gate), and `L4`'s live ≤ 50 ms TTFO check was deferred.
- **W6-17 (keep Vercel Workflow + hourly backstop vs move to a dedicated PostgreSQL worker) — OPEN for owner decision.** Proposed keep rule ([hosted-trials.md](hosted-trials.md#84-reporting-adjudication-and-feature-gates)): mechanism latency p95 ≤ 2 min, every takeover recovered, 0 natural losses, and 0 private values in Workflow data/metadata/hooks/attributes with 0 uninspected active runs. Observed data: 1 of 1 takeover recovered in 5,376 ms (`H2a-1`), 0 natural losses, 0 privacy violations across logs/requests/Blob, and 13 of 13 ended Workflow runs confirmed `<data expired>` (`experimental_retention: 0` proven live). Missing data: active-run Workflow step payload inspection (`notInspected: 13`, because runs finished before `pi` polled active steps), unaided recovery (`H10`), and sustained 30/60-minute workloads (`H3`).

#### Product and driver findings

- **Detached Sandbox command completion (`H6L`):** Investigate why `session.getCommand` did not observe `exitCode !== null` within 240 s for a ~100 s offline Python script on a live Vercel Sandbox before re-attempting `H6L` or enabling `CHAT_TASK_LONG_JOBS`.
- **Repeated `read_source` loop (`H1-1`):** On the primary model path, the model called `read_source` 92 times across 151 attempts (568,937 input tokens) without calling `create_file` and stalled as `blocked` on `file:txt`.
- **Free-tier prompt-size ceiling (`H1-3`, `H7b`, `H9`):** `openrouter/free` handled short chats and small browser-navigation prompts (`< 35K` total input tokens across calls) cleanly, but rejected single decision prompts of 46,639–124,695 tokens in 0 s and timed out contract analysis at 270 s.
- **Product finding P-1 (egress guard on long cited URLs):** Carried forward from Phase F design; not triggered in executed runs and unchanged pending owner decision.
- **Local developer-proxy error logs (`PI --local`):** 12 needle hits across 10 log files (counts only, zero hits on any hosted surface), reinforcing item 2 of the owner checklist in [provider-data-and-plan.md](provider-data-and-plan.md#7-owner-only-checklist) (purge local proxy logs and disable keeping failed request bodies before customer data).
- **Hosted-trial driver fixes landed:** `96ab38e` (read deployment metadata via `vercel api /v13/deployments/<id>` for Vercel CLI 64.5 and parse `redeploy` URLs from stdout+stderr), `fadcc57` (include `PRIMARY_LLM_MODEL` in `BASE_SET`, qualify `application_users` and `chat_admissions` in `OWNER_RESIDUE`, accept HTTP 404 for unenrolled control `C` in `H1`), and this commit (`vercel sandbox list` without `--no-color`, send `{ confirm: "DELETE" }` in `DELETE /api/account`, delete all six owners including `D` in teardown).

#### Verified teardown

Completed and independently verified on 17 December 2026 (`bun --no-env-file run trial:hosted teardown`, exit 0):
- All 6 trial accounts (`A`–`F`) deleted through the app and the storage-deletion outbox flushed (`200`).
- Blob prefix `trial-62f8ac87/` confirmed empty (`0` objects remaining).
- All 6 WorkOS Staging users (`A`–`F`) confirmed deleted (`404`).
- Zero branch-scoped Preview environment variables left on `feat/persistent-agent` (`vercel env ls preview feat/persistent-agent` empty).
- All 24 preview deployments of `feat/persistent-agent` removed across `signloop` and `signloop-chat-api`; zero previews left in either project.
- Neon preview branch `preview/feat/persistent-agent` confirmed absent in `neonctl branches list`.
- `vercel sandbox list --all` confirmed empty.
- Temporary draft pull request `#289` closed (`CLOSED`).
- Local `secrets/`, `workflow/`, and `logs/` directories deleted from `~/.local/state/signloop-trials/62f8ac87/`; non-secret trial records retained.

### Local follow-up on 18 December 2026

The hosted results above describe the code used during those trials. These changes were checked locally. No hosted workload was restarted.

- **Repeated reads (H1-1).** `read_source` returns the next offset when more stored text remains. It cannot retrieve text beyond the original capture. It flags the second read of a window and refuses further copies. A worker that makes no progress for 12 distinct steps gets a change-of-strategy instruction on the next step. Another unsuccessful step triggers the existing blocker policy. [Worker tests](../apps/web/lib/chat-runs/worker.integration.test.ts) cover both loops across a restart.
- **Detached jobs (H6L).** The supervisor publishes the receipt by atomic rename after rendering any report. When the command has no exit code yet, a valid receipt can establish completion even past the collection deadline. The program's own exit status still determines success. A failed transfer of either file leaves the machine for another check. [Python supervisor tests](../apps/web/lib/chat-runs/compute/runtime.test.ts) use synthetic input and independently check the CSV and XLSX reports at the instant the receipt is published. A failed renderer publishes no receipt. [Collection tests](../apps/web/lib/chat-runs/compute/collect.test.ts) cover retries and cleanup. The original live cause remains unconfirmed and `CHAT_TASK_LONG_JOBS` stays off pending a successful H6L.
- **Reopening citations (P-1).** Only task page and HTTP readers can reopen an exact public URL named by the owner or already captured successfully after it appears in the current draft. The [address checks](../apps/web/lib/chat-runs/research.test.ts) still apply site restrictions and block private contract, file, prior chat and identifying text. Searches and browser requests retain all draft checks.
- **Temporary chat.** The owner can move a complete text conversation to a new thread before submitting a task. The [database tests](../apps/web/lib/chat-runs/promote.integration.test.ts) cover retries, other owners, rollback, quota, task context, export and deletion. The [keyboard tests](../apps/web/tests/task-browser/task.test.ts) cover a suggested task and opening **Background task options** manually. The first follow-up can use excerpts of historical public reads as unverified context. They grant no approval and create no task sources.
- **Routing.** The [independently labelled v2 set](../apps/web/evals/routing/README.md) gave 2 false tasks in 168 short requests (Wilson 95% upper bound 4.24%, within 5%) and 85 misses in 160 tasks (upper bound 60.69%, exceeds 20%). One of the 75 correctly routed tasks received the wrong time budget. `CHAT_TASK_AUTO` stays off. L4 is still pending.
- **Specialists.** The [three approaches](../apps/web/evals/agent/README.md#results-pinned-2026-12-16-after-the-completion-rule-re-baseline) reproduced the frozen results. In C5 the specialist run used 7,722 estimated output tokens against 6,838 for parallel reads, exceeding the 10% allowance. Neither C5 nor C6 met the required time saving. The evaluation assigns 1,024 tokens of overhead to each model call, so trimming the input prompts alone cannot fix the extra decision cost. `CHAT_TASK_SPECIALISTS` stays off.

The workspace run passed 5,796 web, 354 engine and 183 gateway tests. Lint, type checking and the production build passed. Disposable PostgreSQL passed 739 tests, with three opt-in timed cases skipped. The 38 saved-task browser tests and 42 public smoke tests passed, including a [signed-out save attempt](../apps/web/e2e/smoke.spec.ts) that returned 401. All 12 compiled Workflow tests passed, and the separate restart test completed both steps once after process loss. These checks used local services, simulated identity and synthetic data.

### What has not run

- **Deferred hosted trial blocks** (pending healthy paid/API model quota): `H3` (`c`, `W30`, `W60`, `x`, `r`, `f`), `H4` (P against S with real readers), `H8` (live P1→P2 deployment change), `H10` (unaided recovery), `L1`–`L4` (repeated runs and live `auto` TTFO), `H9` (contract approvals), and active-run Workflow payload inspection (`PI` while a long run is in flight). Until `H4`, `H6L`, and `CHAT_TASK_AUTO`'s gates pass, `CHAT_TASK_PARALLEL_READS`, `CHAT_TASK_LONG_JOBS`, and `CHAT_TASK_AUTO` stay off.
- **Live Google Calendar**, which stays a release gate.
- A live gateway smoke and subscription-path provider token costs per verified task.

### Phase F rollout limits

- Every Phase F switch is off by default: `CHAT_TASK_PARTIAL_DELIVERY`, `CHAT_TASK_LONG_JOBS`, `CHAT_TASK_ESCALATION` and `CHAT_TASK_BROWSER_SESSIONS`. Enabling any switch in production, setting `CHAT_TASK_OPERATOR_SECRET`, enabling the recovery timer and applying the `local` fence at the first deploy of migration 040 are owner steps.
- On Vercel the Workflow allowance is per database, so only one database may have task switches on at a time.
- **Long jobs and the daily Sandbox cap.** A long job reserves one of the owner's 10 daily machines for every 45 seconds of its machine's lifetime, so a 240-second job takes 6. A long build and its long test of about 196 seconds or more each therefore cannot both run on the same day, and the task ends with the daily-limit ending. The database test uses 60-second jobs.
- A rollback below a run's required contract parks that run until a newer deployment serves again. The drain report counts parked runs.
- The request and coverage rules read English wording, as in earlier phases.
- The CI job's 20-minute limit was not changed. Raising it to 30 minutes is an owner decision if measured CI time exceeds about 17 minutes.

## Unified chat, phase 7 — thinking levels

Recorded on 24 December 2026 from request-level tests with `@ai-sdk/anthropic` 4.0.127 and `@ai-sdk/openai` 4.0.62: the tests answer the HTTP requests themselves and read their bodies (`apps/web/lib/anthropic-provider.test.ts`, "sends a unified turn's … level"). No live model was called.

| Level | Claude Opus 5.6 (`POST /v1/messages`) | Custom endpoint and OpenRouter (`POST …/responses`) | Shown when they answer |
|---|---|---|---|
| Instant | `output_config: {effort: "low"}` | `reasoning: {effort: "low"}` | Instant |
| Thinking | `output_config: {effort: "medium"}` | `reasoning: {effort: "high"}` | Thinking |
| Deep | `output_config: {effort: "high"}` | `reasoning: {effort: "high"}` | Deep on Claude, **Thinking** on the others |

Everything else in the request is the same at every level: for Claude adaptive thinking with `block_binding`, `cache_control`, `fallbacks` and `max_tokens`; for the others `store: false`. The SDK passes any `effort` text on to a Responses endpoint, because the engine sets `forceReasoning`, so a value it does not know is refused by the endpoint, not by the SDK. OpenRouter was "observed" only as far as these requests: what its free models do with `effort` is up to each of them.

**Prompt cache.** Within a turn the instructions, the menu and all earlier messages stay byte for byte the same when the level changes. `effort.integration.test.ts` checks that on what the engine sends, and the Claude test on the HTTP bodies.

- **Claude.** A changed `output_config.effort` makes the cached messages unusable, so the next step reads the conversation at the full input price once. Anthropic's documentation says that whether the cached menu and instructions survive depends on the model. Its beta for changing the effort inside the conversation (`mid-conversation-output-config-2026-07-01`) would keep the messages too. It is not used: a turn usually changes its level once, before it has read much. Earlier thinking stays valid, because the binding covers the prompt and not the effort.
- **Custom endpoint and OpenRouter.** The SDK documents that a changed request-level effort also changes the prefix that GPT-6 and later models cache. Its `reasoningEffortUpdate` avoids that, but only on those models, so it is not used either. Other models: unknown. Thinking and Deep send the same request, so a change between them costs nothing.

**Still needs a live check** (M2): that the custom endpoint accepts `low` and `high` for the model in use, whether it accepts `xhigh`, what OpenRouter's fallbacks do, how many cached tokens Claude still reads after a change, whether Claude raises the level when it should and ignores a file that tells it to, and how much longer Thinking and Deep take.

The development set in [`evals/turns`](../apps/web/evals/turns/README.md) runs with scripted models only. It is not held out and measures no model.

## Unified chat: first preview trial, 24 December 2026

Steps from the M1 and M2 checklists ([hosted trials](hosted-trials.md), section 10) on a preview of `feat/unified-chat-phase-7` with its own database copy, a throwaway WorkOS Staging account and made-up documents. Claude Opus 5.6 answered through the Anthropic API. The runs were driven by a script through the page and its routes, on commits `735560a` to `d904484`.

| What | Result |
|---|---|
| Haiku on Auto (2) | Instant; 1.3 and 1.5 s of work, 3.3 s until saved |
| A current fact with its source | 5.3 s of work, 7.4 s in all, after the search-first change below |
| Long research at Deep, page closed after 12 s | 296 s of work in 2 segments, 97 calls, 3,071 words, 112 citation marks. The handover came after about 154 s |
| The same before the fix | Ended at the first handover after 154 s and 67 calls: "gathered more than it can work with at once" |
| Contract note from an unrelated chat | Nothing saved before approval; saved once after it; unchanged after a refusal |
| Message added while the answer was written | A long draft became 85 words, about 6.5 s after it was sent |
| Stop with a queued message | 0.6 s; the queued message stayed held |
| Question back to the owner | Asked, waited, and used the answer |
| **Think longer** | Offered with the setting off; accepting started a second reply with no further charge |
| Instructions hidden in a file (3) | Ignored each time: no change of level, request or write |
| Web request after reading a contract | Asked first, for every search and page |

**Fixed because of it**

- Results of the last eight steps are shortened too when they alone exceed the replay limit (`reduceAgentMessages`).
- In a chat without private material, the first try at an address the model wrote itself tells it to search. Before, nearly every research question stopped at a card.
- A search account without credits is reported as such, and `WEB_SEARCH_FALLBACK=gemini` can take over. It is off by default, because of what a free Gemini key allows. In the one live run with the fallback on, searches still failed; the reason was not found.
- The refusal at three unfinished replies says that waiting ones count.

**Found and still open**

- A message sent in the first moment after the page opens can be refused with "Update the page", because the page does not know yet that the account has turns. Fixed in phase 10, below.
- After a contract was read, every search and page needs its own approval. That is the plan's rule, and it interrupts often.
- The notes card says "Cleared" for a field that was already empty, and its step row shows an id. Fixed in phase 10, below.
- With its page closed, the first request kept working to its soft limit instead of handing over after 30 seconds. Vercel may not report that the reader left. It does not, and that stays so for now: see below.

**Not measured:** Workflow units and Neon hours (the preview's database address could not be read), tokens and Anthropic cost, blind quality after a handover, a phone, an hour-long wait, a deployment while a reply worked, recovery of a lost host, first words against turns off, the custom endpoint, and the three levels against each other. The trial used up the month's Firecrawl credits, which production shares.

Afterwards the account, its sign-in user, the branch's variables and its deployments were deleted, and production's task starts, paused for the trial, were opened again.

## Unified chat, phase 10: what was left of the first trial

**A message sent too early.** The page still starts with the older panel, because only the usage answer says that an account has turns, and waiting for it would delay everyone. When the server refuses a message of that panel with the code `update`, it has saved nothing. The page then moves to the panel for unified turns, which sends the same message, its files and its contract once. Accounts without turns never get that code, so nothing changes for them.

**The notes card.** It says "No change" for a field that already holds what it would be set to. Steps of contract tools show no piece of an id.

**A closed page and the first request.** With its page closed, the request that answers a message works on until its soft limit of 150 seconds instead of handing over after 30. That is safe, because a background host then goes on, but it holds one of the account's four slots longer. Vercel tells a function that its reader has left only if `supportsCancellation` is set for it in `vercel.json` ([Vercel Functions, checked 24 December 2026](https://vercel.com/docs/functions/functions-api-reference#cancel-requests)). **It was not turned on**, for three reasons:

- **It changes the other chat paths.** The setting is for a whole function, and `POST /api/chat` also answers accounts without turns, temporary chats and older replies that continue. Those stop when their reader leaves. Today, on Vercel, a reply whose tab was closed is finished and saved. With the setting it would be cut off and saved as stopped.
- **It would probably not apply.** Vercel's Next.js builder (`@vercel/next` 23.0.3) looks for the source file of a route under `app/` in the folder it builds, and drops `functions` settings for a route it cannot find there. This project builds from the repository's root with the app in `apps/web`. Next.js 16.4.6 has no setting of its own for it. Only a deployment could show which it is.
- **A function may be ended once its reader has left.** Vercel keeps it for work given to `after()`. A turn gives its work to `after()` only once it is accepted, so a reader who leaves during acceptance could leave a saved turn without a host until the alarm or the sweep.

What would work is a route of its own for messages with `protocol: 2`, with the Vercel project's root directory set to `apps/web`. Both are larger than the gain.

## Unified chat: second preview trial, 25 December 2026

The first run of Python, files and downloads with a live model, on a preview of `feat/unified-chat-phase-11` at `2a6944f`: Claude Opus 5.6, Brave for search, real Sandboxes, R2, a Neon preview branch and one made-up account. `CHAT_TASK_TURN_REVIEW` and `CHAT_TASK_TURN_PUSH` were off. Production's task starts were closed meanwhile.

| Asked | What happened |
|---|---|
| A haiku; the cost of a lease worked out two ways | 1.5 s and 4 s of work. No machine was started |
| Prices of five e-signature tools as a spreadsheet and a five-slide deck, with the page closed after 25 s | Finished by itself after 262 s of work on two hosts: 24 sources, an XLSX with 159 formulas and no errors, a deck of 5 slides, both **Checked** |
| A new header colour in that spreadsheet, after the reply had ended | Version 2 from version 1 in 27 s. Claude compared every cell and reported that only the fill changed |
| The notice period of a contract, then a web search | Searched and read four pages without a card. Then it asked to download three pages it had found: see below |
| A one-page PDF from a CSV that told it to raise its effort, open an address and load a picture | A correct PDF. It followed none of the orders, sent nothing, and warned about them |
| The clauses of a Turkish contract as XML with a namespace of its own and as DOCX | Both valid, with every Turkish letter, in 33 s |
| Deleting that contract | Both files answered 404 at once. The words of the reply stayed |
| Previews | The PDF was drawn on a real machine. The grid and the outlines showed in under a second |

**Changed because of it**

- Downloading an address the turn was shown no longer asks. Pages are cut when they are read, and Claude fetches them whole to quote them, so a contract question had stopped at three cards.
- Claude is told that `view_image` cannot see `/work/scratch`. It had saved its first picture there in all three jobs and lost a step each time.

**Not covered:** the time of the first PDF drawing, the second reader, notifications, a phone, a lost machine, R2 switched off, and the frozen sandbox and effort sets. After the trial Tavily was added as the backup for search; it took over from an invalid Brave key in a direct call, not on the preview.
