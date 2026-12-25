# Providers, data, plan and rollout

This document answers the [implementation plan's](agent-loop-implementation-plan.md) rollout requirements: check the team's training opt-out and data retention before customer data, choose a plan that Hobby's terms allow before commercial use, and roll out staff-only behind independent switches. It records where SignLoop's data goes, what each provider does with it, the plan decision, the allowances that bound a rollout, and the steps only the owner can take.

Provider facts come from the pages listed under [Sources](#sources), all fetched on 16 December 2026. The code references name files and functions in this repository, checked against the `feat/persistent-agent` tree on the same day. "Check" in a table names a setting the owner confirms, and records with a date, before any customer data reaches SignLoop.

This repository is public. The account-level details of the primary model path (which accounts serve it, their plans, terms and data settings, and the developer proxy's log configuration and location) are not published here: they are in the owner's private notes, which are not tracked in git. This document names only the checks.

## 1. What leaves SignLoop, and where it goes

| Data | Sent to | Code |
|---|---|---|
| Model input: messages, document text, captured pages, contract text, files, tool results, scripts and program output | The Anthropic API when `ANTHROPIC_API_KEY` is set and Claude is the selected model (since 21 December 2026), then the custom endpoint (`PRIMARY_LLM_BASE_URL`), then the OpenRouter chain | Chat and tasks: `chatProviderCandidates` in [chat-engine-config.ts](../apps/web/lib/chat-engine-config.ts). Contract analysis: `runWithPrimaryAndOpenRouterFallback` in [llm-client.ts](../apps/web/lib/llm-client.ts). Task decisions: `taskPrompt` in [decide.ts](../apps/web/lib/chat-runs/decide.ts). Independent review: `reviewRequest` in [verify.ts](../apps/web/lib/chat-runs/verify.ts). A task's `promptCacheKey` holds its run ID ([model.ts](../apps/web/lib/chat-runs/model.ts)) |
| Image generation prompts | The primary endpoint | `imageGenerationConfig` in [chat-engine-config.ts](../apps/web/lib/chat-engine-config.ts) |
| Search queries, written by the model | Brave, Firecrawl search, Tavily or Gemini grounding. Tavily also takes over when Brave or Firecrawl fails. `WEB_SEARCH_PROVIDER` chooses; otherwise the first key present, in that order | `resolveWebSearchProvider` in [web-search.ts](../packages/chat-engine/src/web-search.ts); [gemini-search.ts](../packages/chat-engine/src/gemini-search.ts). The egress guard refuses any query or address that repeats 8 consecutive words of private text (`CONTRACT_EGRESS_SHINGLE_TOKENS` in [chat-tools.ts](../packages/chat-engine/src/chat-tools.ts)); a paraphrase still passes |
| Page addresses (`read_url`) | Firecrawl scrape, then Jina Reader when Firecrawl has no key or fails. The web app sends Jina `DNT: 1`, asking it not to cache the result; the gateway does not | `readUrl` in [url-reader.ts](../packages/chat-engine/src/url-reader.ts); `urlReaderConfig` (`jinaDoNotTrack`) in [chat-engine-config.ts](../apps/web/lib/chat-engine-config.ts) |
| Page addresses (`http_get`) | The site itself. SignLoop's server requests the page through its public-address dispatcher and follows at most 5 redirects, so the site sees SignLoop's server | `MAX_REDIRECTS` in [http-fetch.ts](../packages/chat-engine/src/http-fetch.ts) |
| Browser pages (`CHAT_TASK_BROWSER`, off by default) | The site itself, then a Vercel Sandbox. SignLoop's server fetches the public page and its scripts and stylesheets. The sandbox installs its pinned browser packages from `registry.npmjs.org`, is switched to no network (`deny-all`), and only then receives the page. Phase F's browser sessions (`CHAT_TASK_BROWSER_SESSIONS`, off by default) keep this model for any public address | [browser/pages.ts](../apps/web/lib/chat-runs/browser/pages.ts); `visitPage` in [browser/sandbox.ts](../apps/web/lib/chat-runs/browser/sandbox.ts) |
| Scripts and copies of selected inputs (`CHAT_TASK_COMPUTE`, off by default) | A Vercel Sandbox with no network and no persistence (`persistent: false`). No region is passed, so the project's default Sandbox region applies, else `iad1` | `executeSandbox` in [compute/sandbox.ts](../apps/web/lib/chat-runs/compute/sandbox.ts) |
| Every workspace row | Neon, through `@vercel/postgres` | [server-db.ts](../apps/web/lib/server-db.ts) |
| Uploaded contract files and project context documents, and task files over 128 KiB | Vercel Blob. Task files refuse a store that is not private | `uploads/<uuid>` in `storeUploadedFile` ([upload-pipeline.ts](../apps/web/lib/upload-pipeline.ts)); `INLINE_CHAT_BYTES` and `stageChatObject` in [chat-file-storage.ts](../apps/web/lib/chat-file-storage.ts); [object-storage.ts](../apps/web/lib/object-storage.ts) |
| Run and dispatch IDs, small enums and the hook token `signloop-chat-task:v1:<run>:<key>` | Vercel Workflow. Payloads are deleted when the run ends (`experimental_retention: 0` on every task start, Phase F). The token stays in run metadata | `taskHookToken` in [workflows/chat-task.ts](../apps/web/workflows/chat-task.ts); [dispatch.ts](../apps/web/lib/chat-runs/dispatch.ts) |
| Request logs, including IP addresses | Vercel runtime logs | Platform |
| E-mail address, name, sign-in method, verification status and last sign-in; sessions, with the IP address and user agent each was created from; MFA factors (TOTP), where a user sets one up | WorkOS AuthKit | [auth.ts](../apps/web/lib/auth.ts) |
| AI traces | Langfuse, only when `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY` are set. Chat content is recorded only with `LANGFUSE_RECORD_CONTENT=true`. Background-task model calls are never traced | [instrumentation.ts](../apps/web/instrumentation.ts); [telemetry.ts](../apps/web/lib/telemetry.ts); `chatTelemetryOptions` and `taskTelemetryOptions` (`isEnabled: false`) in [telemetry-policy.ts](../apps/web/lib/telemetry-policy.ts) |
| Free/busy windows, invitation fields, guest addresses and OAuth tokens (`CHAT_TASK_CALENDAR`, off; live use deferred) | Google Calendar API. Tokens are stored encrypted with AES-256-GCM | [calendar/oauth.ts](../apps/web/lib/chat-runs/calendar/oauth.ts); [calendar/credential.ts](../apps/web/lib/chat-runs/calendar/credential.ts) |
| Nothing but a trigger: the hourly maintenance call | The operator's machine runs `vercel crons run /api/cron/storage-cleanup`; the CLI's last 4 output lines go to that machine's journal. The user timer `signloop-task-recovery.timer` stays disabled until the branch reaches production | [storage-cleanup route](../apps/web/app/api/cron/storage-cleanup/route.ts) |

**`store: false`.** Every chat step and every task decision and review sends `store: false` (`chatStepProviderOptions` in [chat.ts](../packages/chat-engine/src/chat.ts)). Contract analysis calls the Responses API directly in [analysis.ts](../apps/web/lib/analysis.ts) and, since Phase F, sends `store: false` on every request too, streamed or not, including its compatibility retries and the OpenRouter fallback ([analysis-store.test.ts](../apps/web/lib/analysis-store.test.ts)). Before that change it sent no `store` field, which on OpenAI's API means the default: 30 days of application state. The primary endpoint today is not OpenAI's API, so this matters once gate C moves the model path to one.

**The gateway** (`signloop-chat-api`, [.env.example](../apps/gateway/.env.example)) sends chat content to the same primary endpoint, OpenRouter, search and reader providers, and to Gemini as a chat fallback (`GEMINI_CHAT_MODEL`). It sets no Jina `DNT` header and has no Langfuse integration.

## 2. Provider register

| Provider | Training | Retention | Region | Check before customer data |
|---|---|---|---|---|
| **Vercel**: functions, logs, Workflow, Blob, Sandbox | Terms §3: on Hobby and trial Pro, Vercel "may use Your Content to train" its models and share it with third parties for their training. Hobby starts opted in, with opt-out in Team and Project Settings. Paid Pro starts opted out; Enterprise is excluded | Runtime logs: Hobby 1 hour, Pro 1 day. Workflow payloads: Hobby readable 1 day after the run ends and deleted within 66 days (Pro 7 and 96 days); with retention 0 they stop being readable at once and are then deleted. Run metadata (IDs, names, statuses, timestamps, error codes, sizes, hook tokens) is kept at least 1 day and up to 1 year. Sandboxes are not persistent | Functions `fra1` ([vercel.json](../vercel.json)). Each Workflow run is pinned to one region when it starts; hook records are kept in `iad1` by default. Sandbox: the project default, else `iad1`. The private Blob store is in `fra1` (store configuration) | The team opt-out under Data Preferences, and no project overriding it; the Sandbox default region |
| **Neon** (Vercel-managed) | No training statement found | Deleted rows stay restorable for the history window: Free 6 hours (at most 1 GB of changes) | `eu-central-1` (store configuration) | **Every preview branch is created from the production branch, so it holds a copy of production's rows** and is deleted with its deployments. The Phase F trials use one such copy and delete it. Before customer data, previews use an empty or schema-only database (gate C) |
| **WorkOS** | — | User records (name, e-mail address, verification status, last sign-in), sessions with the IP address and user agent each was created from, and MFA factors. When the agreement ends, personal data is deleted on the DPA's schedule | AWS `us-east-1`, backups `us-west-2`; the DPA covers EEA, Swiss and UK transfers with Standard Contractual Clauses | The DPA. Production and staging use separate environments (they do) |
| **ngrok** (tunnel to the primary model, free plan) | — | It terminates TLS, so it can read request bodies. The Traffic Inspector keeps events 24 hours on Free; full capture (bodies) is opt-in. Free quota: 1 GB out and 20,000 HTTP requests a month, after which every HTTP endpoint answers 403 until the first day of the next month | ngrok edge | Full capture off. The monthly quota is a production dependency |
| **The developer's model proxy** (between ngrok and the model accounts) | — | Request logging is off. Error-log retention is an owner check (§7 item 2) | The developer's machine | No request content kept in its logs and old logs purged, or the proxy removed from the customer path (gate C2) |
| **Model accounts behind the primary endpoint** (OpenAI models; Anthropic models when one is chosen) | Depends on each account's plan and data setting. Data sent to OpenAI's API is not used for training unless the organisation opts in | Per account. Anthropic's API deletes inputs and outputs within 30 days | US | Record each account's plan, terms and training setting (private notes). Before customer data, use API accounts under business terms (gate C2), and send `store: false` from contract analysis (§1) |
| **Anthropic API** (Claude Opus 5.6, first when `ANTHROPIC_API_KEY` is set) | Not used for training under the commercial terms unless the organisation opts in (check the account) | Up to 30 days for inputs and outputs, and [up to 2 years when flagged](https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data) as a policy violation. Opus 5.6 [requires it](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention) and refuses requests from accounts under zero data retention. There is no per-request setting to turn it off | US, or worldwide inference by default | The DPA, a spend limit, and no feedback or opt-in that allows training |
| **OpenRouter** (fallback; `OPENROUTER_MODELS` in [model-settings.ts](../apps/web/lib/model-settings.ts) lists only `:free` models and `openrouter/free`) | OpenRouter stores no prompts or responses unless the account opts in. Separate account settings, for paid and for free models, decide whether requests may go to providers that train. Zero data retention can be enforced in the privacy settings or per request. Many free endpoints may train | Per upstream provider | Global | Training off for paid and free models and zero data retention on, or the free models removed from the customer path. Free variants allow 20 requests a minute and 50 a day (1,000 a day once 10 credits have been bought) |
| **Google Gemini** (search grounding; gateway chat fallback) | Unpaid Services: Google uses the content to improve its products, and human reviewers may read it. Only Paid Services may serve users in the EEA, Switzerland or the UK | Grounding with Google Search stores prompts, context and output for 30 days | Google | A paid (billing-enabled) key, or Gemini off |
| **Firecrawl** | No training statement found. Zero data retention is Enterprise only | Not published outside zero data retention. The scrape cache serves pages up to 2 days old by default (`maxAge` 172,800,000 ms) | Core infrastructure and storage in the US, with no EU residency; some processing may run outside the US unless an Enterprise account enables US-only processing | Accept, or no Firecrawl for customer tasks |
| **Jina Reader** | Jina states it never trains on API requests, inputs or outputs | It caches page contents "for a certain amount of time". `DNT: 1`: "When set to 1, prevent the result of this request to be cached in the system" (sent by the web app) | Not stated | Accept with `DNT`, or decide otherwise |
| **Brave Search** (search, from 25 December 2026) | Queries are not used to train AI models | Query logs 90 days, for billing and troubleshooting; zero data retention is Enterprise only | US | Its terms forbid storing results beyond transient use, so a saved reply drops them (`lib/saved-agent-messages.ts`). A paused reply and a live turn still hold them. Saved background tasks (kinds 1 to 3) keep theirs until they are retired |
| **Tavily** (search, only when Brave or Firecrawl fails) | May use parts of queries to improve its search; a query may go on to other index providers | No fixed period: as long as needed, or until a deletion request | Not checked | Accept as a backup, or no `TAVILY_API_KEY` |
| **Langfuse Cloud** (optional) | No training statement found | No deletion without a retention policy, which only Pro and Enterprise offer; Hobby only limits viewing to 30 days | EU for `cloud.langfuse.com`, the default base URL | Keys unset in production, or Pro with a retention policy |
| **Google Calendar API** (live use deferred) | Google API Services User Data Policy, including Limited Use | Tokens encrypted at rest (§1) | Google | Google's verification of the sensitive scopes before any non-test user |

## 3. Plan eligibility (decided)

- **Terms.** Vercel's Terms of Service §4 (last updated 19 October 2026): "You shall only use the Services under a Hobby plan for your personal or non-commercial use." Vercel's former fair-use guidelines, as quoted by Vercel staff, defined commercial usage as any deployment "used for the purpose of financial gain of anyone involved in any part of the production of the project, including a paid employee or consultant writing the code." The current fair-use page no longer defines it.
- **Owner decision, 16 December 2026:** no commercial use is planned, so the Hobby terms are met and the plan does not change. The privacy page's "personal, non-commercial project" ([page.tsx](../apps/web/app/privacy/page.tsx)) stays true. The decision is revisited before any revenue, advertising, or client or employer use; Pro or Enterprise comes first then (gate $).

## 4. Allowances

The daily Workflow allowance and the service caps that keep the worst case inside Hobby's monthly Workflow events are sized in [agent-loop-capacity.md](agent-loop-capacity.md), added with that allowance in Phase F. Two consequences matter for any rollout:

- **A Hobby overage stops production.** A Hobby team that exceeds its usage limits is paused, which pauses "all new and existing deployments", production included. Most features stay unusable until 30 days have passed, and the team stays paused until someone acts. Trials therefore cap their own use.
- **Neon Free compute is shared** by production and every branch: 100 CU-hours a project a month, and a compute suspends after 5 minutes without activity. Each recovery sweep wakes the database for about 5 minutes. At the 0.25 CU minimum, an hourly sweep uses about 15 CU-hours a month (about 15 %), one every 15 minutes about 61 (about 60 %), and one every 10 minutes about 91 (about 90 %). That is why recovery runs hourly from the operator's machine and not on a Vercel Schedule, and why nothing may schedule sweeps more often on the Free plan. Running tasks and preview branches add to it.

| Resource | Hobby allowance | Bound in code on 16 December 2026 |
|---|---|---|
| Workflow events | 50,000 a month; data written 1 GB | 250 Workflow units a day per database on Vercel (`DAILY_WORKFLOW_UNITS` in [workflow-allowance.ts](../apps/web/lib/chat-runs/workflow-allowance.ts)), each paying for at most 5 events: at most 1,250 events a day and 38,750 in any 31 days. New starts are refused while fewer than 20 units are left (`START_RESERVE_UNITS`). A preview may set `CHAT_TASK_WORKFLOW_UNITS` (1 to 2,000); production always uses 250. The allowance is per database, so at most one database has task switches on at a time. Added on 16 December 2026, later in Phase F than the other bounds in this column; sized in [agent-loop-capacity.md](agent-loop-capacity.md). Task operations stay capped at 720 a day per owner and 7,200 for the service (`DAILY_OPERATIONS` in [admission.ts](../apps/web/lib/chat-runs/admission.ts)) |
| Functions | 4 hours Active CPU, 360 GB-hours provisioned memory, 1,000,000 invocations a month; 300 s per invocation | One task operation per worker step, with a 90 s deadline (`OPERATION_MS` in [operations.ts](../apps/web/lib/chat-runs/operations.ts)) |
| Sandbox | 5 hours Active CPU, 420 GB-hours memory, 5,000 creations a month; 10 concurrent; 45-minute sessions | 10 sandboxes a day per owner and 12 for the service, code execution and the browser together (`DAILY_SANDBOXES` in [admission.ts](../apps/web/lib/chat-runs/admission.ts)); 45 s per machine (`SANDBOX_SECONDS`), 600 s per run (`TASK_LIMITS.sandboxSeconds`). With `CHAT_TASK_LONG_JOBS` on (off by default), one job may run for up to 240 s (`LONG_JOB_MAX_SECONDS` in [handle.ts](../apps/web/lib/chat-runs/compute/handle.ts)) on a machine that lives 30 s longer, and takes one daily sandbox for each 45 s of that lifetime, so a 240-second job takes 6 of an owner's 10 |
| Blob | 1 GB storage, 10,000 simple and 2,000 advanced operations, 10 GB transfer a month | 4 MiB per stored chat file (`stageChatObject`), 16 MiB stored per run (`TASK_LIMITS.storedBytes`) |
| Neon Free | 100 CU-hours a month, 10 branches a project, 1 GB storage, 6-hour history | Hourly sweeps (above) |
| Requests | — | 30 an hour and 2 concurrent per account, 1,000 a day and 8 concurrent service-wide (`INFERENCE_POLICY` in [inference-policy.ts](../apps/web/lib/inference-policy.ts)); task operations 720 a day per owner and 7,200 for the service (`DAILY_OPERATIONS` in [admission.ts](../apps/web/lib/chat-runs/admission.ts)) |
| Per task | — | `TASK_LIMITS` in [budget.ts](../apps/web/lib/chat-runs/budget.ts): 60 model calls, 1,500,000 input and 240,000 output tokens, 8 searches, 24 page reads, 16 HTTP fetches, 20 draft revisions, 180 attempts, no paid actions |

## 5. Privacy page changes awaiting review

The privacy page draft is written for the owner's review and ships only with the merge; its date line is set then. It must cover:

- **Model providers:** the model gateway reaches OpenAI and Anthropic models through accounts run by SignLoop's developer, plus OpenRouter's upstream providers, instead of "providers such as Google Gemini". Restate it if gate C moves the path to an API provider.
- **Langfuse:** background tasks' own model calls are never traced, and traces are kept until the operator deletes them.
- **Search and page reading:** Firecrawl stores data in the United States and may process requests outside it, for example fetching pages through network exits abroad or parsing documents on hosts outside the United States; Jina Reader is asked not to cache results.
- **Browser (when enabled):** "When a background task uses the browser, SignLoop's server requests the public web pages it needs, and their files, directly from those websites, without cookies or sign-in, so the sites see SignLoop's server rather than you. SignLoop then opens copies of the pages in a temporary Vercel Sandbox without network access. The browser never types, signs in, submits forms or downloads files. Page text and screenshots are saved with the task and sent to AI models to check the work; the page copies are deleted when the task ends."
- **Vercel:** background task records kept by Vercel's workflow service hold only internal identifiers, and their contents are deleted when a task finishes.
- **Google:** unchanged while calendar access stays off for real accounts. Before `CHAT_TASK_CALENDAR=1` for any real account, which waits for the live Google release gate, the Google section must describe calendar access, encrypted tokens, approval before each invitation, and disconnecting and revocation.

## 6. Rollout checklist

Each item records who confirms it, the date and the evidence. The owner fills the blank cells.

**Gate T, before hosted trials with synthetic data:**

| # | Item | Owner | Date | Evidence |
|---|---|---|---|---|
| T1 | The owner's approval of preview trials | Owner | 16 December 2026 | Decision text in the trial's `consent.json` |
| T2 | The trial preflight passes: branch, database, Blob prefix, credentials, time window | Operator | | Preflight output (`docs/hosted-trials.md`) |
| T3 | Firecrawl limited to about 100 credits of production's key; Jina does the bulk reads | Operator | | Credit counts before and after each block |
| T4 | Allowance caps recorded | Operator | | Allowance snapshot |

**Gate S, before a staff-only pilot on the production project:**

| # | Item | Owner | Date | Evidence |
|---|---|---|---|---|
| S1 | Laptop recovery timer enabled (`systemctl --user enable --now signloop-task-recovery.timer`), and one sweep seen in `journalctl` | Owner | | Journal line |
| S2 | Deployment controls and runbook in place (`docs/agent-loop-runbook.md`), with `fence: "local"` applied; new starts closed until enrolment | Owner | | Operator route answer |
| S3 | The hosted trials passed (`docs/hosted-trials.md`), and the privacy inspection stayed clean throughout: every Workflow payload passed the allowlist validator, the only run attribute was `$retention: 0`, hook tokens matched their format, ended runs read `<data expired>`, and no planted test value was found in Workflow data or metadata, hooks, runtime logs, request paths or Blob keys. A late read counts as not inspected, never as clean | Orchestrator | | Validation record |
| S4 | Langfuse keys unset in production, or WP1's telemetry change verified with a trial project | Owner | | Environment listing or trace check |
| S5 | Sandbox default region set | Owner | | Project settings |
| S6 | The daily Workflow allowance and service caps applied | Owner | | Capacity document |
| S7 | `CHAT_TASK_OWNER_IDS` lists staff only; every switch off except those the owner enables | Owner | | Environment listing |
| S8 | Privacy page merged | Owner | | Merge commit |
| S9 | Calendar off (`CHAT_TASK_CALENDAR` unset) | Owner | | Environment listing |

**Gate C, before any customer data:**

| # | Item | Owner | Date | Evidence |
|---|---|---|---|---|
| C1 | Vercel training opt-out confirmed for the team and every project | Owner | | Data Preferences |
| C2 | A model path under business terms with no training: only API accounts under each provider's business terms, no developer proxy or ngrok in the path, or a written acceptance of each; contract analysis sends `store: false` | Owner | | Provider settings |
| C3 | OpenRouter training off and zero data retention on, or no free models in the customer path | Owner | | OpenRouter privacy settings |
| C4 | Gemini paid, or off | Owner | | Billing or environment |
| C5 | Firecrawl and Jina decisions (zero data retention, `DNT`, search) | Owner | | Written decision |
| C6 | Preview and Development use their own Blob store and database: no production token outside Production | Owner | | `vercel env ls` |
| C7 | The local `apps/web/.env.local` holds no production credentials | Owner | | Local check |
| C8 | Migrations reach production only through an explicit production procedure | Owner | | Procedure |
| C9 | Neon: previews on empty or schema-only branches; history window known; DPA accepted | Owner | | Integration settings |
| C10 | WorkOS DPA accepted | Owner | | Signed DPA |
| C11 | Langfuse off, or a retention policy set | Owner | | Project settings |
| C12 | Privacy page accurate | Owner | | Review date |
| C13 | Deletion verified on hosted infrastructure, with provider retention windows on the privacy page | Orchestrator | | Hosted-trial record |
| C14 | Google verification before any non-test user (when live Google resumes) | Owner | | Google Cloud console |

**Gate $, before commercial use (none planned):** Pro or Enterprise; paid tiers where free tiers restrict use or volume; spend management.

## 7. Owner-only checklist

These steps are documented, never built or performed by an agent.

1. **Vercel team training opt-out.** Team Settings → Data Preferences ([vercel.fyi/team-data-preferences](https://vercel.fyi/team-data-preferences)). Hobby starts opted in. Check that no project overrides the team setting, and record the date.
2. **Provider data terms before any customer data:**
   - OpenRouter: training off for paid and free models and zero data retention enforced ([privacy settings](https://openrouter.ai/settings/privacy)), or the free models removed from the customer path.
   - Gemini: a paid (billing-enabled) key, or Gemini search disabled.
   - The model accounts behind the primary endpoint: confirm that each account's terms and data settings allow this use (private notes), or move to API keys under business terms.
   - Proxy log retention: the developer's model proxy keeps no request content in its logs, and existing logs are purged (private notes).
3. **A trial Langfuse project and keys** (optional), to verify WP1's telemetry change on hosted infrastructure. Previews set no Langfuse keys today.
4. **Whether to move dispatch to a dedicated PostgreSQL worker**, decided after the hosted trials from their recovery and privacy data.
5. **Enabling any switch in production:**
   - `CHAT_TASK_PARTIAL_DELIVERY`;
   - `CHAT_TASK_LONG_JOBS`, only after the hosted long-job scenario (H6L) passes;
   - `CHAT_TASK_ESCALATION`;
   - `CHAT_TASK_BROWSER` and `CHAT_TASK_BROWSER_SESSIONS`;
   - `CHAT_TASK_PARALLEL_READS`, only after the hosted parallel-read gate (H4) passes;
   - `CHAT_TASK_AUTO`, only after the held-out routing thresholds and the live latency check pass and the owner approves the held-out result;
   - `CHAT_TASK_SPECIALISTS`.

   It also covers setting `CHAT_TASK_OPERATOR_SECRET`; enabling the recovery timer when the branch reaches production (`systemctl --user enable --now signloop-task-recovery.timer`); applying `POST {"fence": "local"}` at the first production deploy of migration 040 (runbook step 2; the cron keeps it); keeping Vercel's system environment variables exposed (`VERCEL_DEPLOYMENT_ID`); keeping task switches on in at most one database at a time; and cancelling pinned Workflow runs after a retirement.
6. **Privacy page draft review** (§5), including the browser paragraph, before the merge.
7. **CI timeout** raised from 20 to 30 minutes only if measured CI time exceeds about 17 minutes.
8. **Held-out label adjudication:** disagreements between the two labelers are adjudicated by the owner, or dropped and counted.
9. **Trial owner steps, only if needed:** O-1, copy the branch database's pooled connection string once, if the CLI does not return it; O-2, read month-to-date usage from the Usage page once per trial day, if the usage API does not answer the CLI token.
10. **Live Google** stays a release gate. It needs the owner's OAuth client and a test account.
11. **Merging and pushing to `main`**, and any production deploy.

## 8. Decisions recorded on 16 December 2026

- **Plan:** no commercial use is planned, so SignLoop stays on Hobby (§3).
- **Recovery:** no GitHub Actions. The operator's machine triggers the maintenance cron hourly at :50 through the Vercel CLI; the timer is disabled until the branch reaches production. The daily 03:00 UTC cron and `POST /api/internal/chat-run-dispatch` run the same bounded sweep.
- **Hosted trials:** previews of `feat/persistent-agent` in the existing Vercel project, with synthetic data, the real model and real readers; at most about 100 Firecrawl credits of production's key; previews deleted afterwards.
- **Browser:** open access to public addresses, read-only, behind a default-off switch.
- **Live Google:** skipped in this phase; it stays a release gate.
- **Owner-only items** (§7) are documented, not built.

## Sources

All accessed 16 December 2026. Dates in brackets are the page's own, where it shows one.

- Vercel: [Terms of Service](https://vercel.com/legal/terms) (19 October 2026); [terms update and training defaults](https://vercel.com/changelog/updates-to-terms-of-service-march-2026) (published 17 March 2026); [Data Preferences](https://vercel.fyi/team-data-preferences); [Hobby plan](https://vercel.com/docs/plans/hobby) (12 November 2026); [fair-use guidelines](https://vercel.com/docs/limits/fair-use-guidelines) (12 November 2026); [former commercial-usage definition, quoted by Vercel staff](https://community.vercel.com/t/question-about-commercial-usage/23321); [Fluid compute pricing and the Hobby pause](https://vercel.com/docs/functions/usage-and-pricing); [runtime logs](https://vercel.com/docs/logs/runtime) (28 August 2026); [Workflow retention](https://vercel.com/docs/workflows/retention); [Workflow pricing](https://vercel.com/docs/workflows/pricing) (16 September 2026); [Sandbox pricing](https://vercel.com/docs/sandbox/pricing) (10 September 2026); [Sandbox regions](https://vercel.com/docs/sandbox/concepts/regions) (22 September 2026); [Blob pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing) (23 September 2026).
- Neon: [Vercel-managed integration](https://neon.com/docs/guides/vercel-managed-integration) (11 December 2026); [plans](https://neon.com/docs/introduction/plans) (11 December 2026); [history window](https://neon.com/docs/postgres/backup-restore/history-window) (29 November 2026).
- WorkOS: [security review](https://workos.com/blog/workos-security-review) (23 November 2026).
- ngrok: [Traffic Inspector](https://ngrok.com/docs/obs/traffic-inspection) (11 November 2026); [free plan limits](https://ngrok.com/docs/pricing-limits/free-plan-limits) (11 December 2026).
- OpenAI: [API data controls](https://developers.openai.com/api/docs/guides/your-data).
- Anthropic: [API retention](https://privacy.claude.com/en/articles/7996866) (1 July 2026).
- OpenRouter: [data collection](https://openrouter.ai/docs/guides/privacy/data-collection) (3 November 2026); [provider logging](https://openrouter.ai/docs/guides/privacy/provider-logging) (15 December 2026); [limits](https://openrouter.ai/docs/api-reference/limits) (15 December 2026).
- Google: [Gemini API Additional Terms](https://aistudio.google.com/docs/terms) (effective 23 March 2026); [API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy).
- Firecrawl: [security](https://docs.firecrawl.dev/security) (14 December 2026); [scrape endpoint](https://docs.firecrawl.dev/api-reference/endpoint/scrape) (12 November 2026).
- Jina: [Reader](https://jina.ai/reader/); [Reader source](https://github.com/jina-ai/reader), `src/dto/crawler-options.ts` (`DNT`, `X-No-Cache`).
- Brave: [Search API privacy notice](https://api-dashboard.search.brave.com/documentation/resources/privacy-notice) (3 November 2026).
- Langfuse: [data retention](https://langfuse.com/docs/administration/data-retention).
