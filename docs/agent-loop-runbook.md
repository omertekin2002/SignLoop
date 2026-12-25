# Background task runbook

How an operator stops new background tasks, retires a deployment, rolls back, and keeps development machines out of production's task work. Every control lives in the database (migrations [040](../apps/web/db/migrations/040_chat_task_controls.sql), [041](../apps/web/db/migrations/041_chat_task_drain_report.sql) and [044](../apps/web/db/migrations/044_chat_turns.sql)), so it binds every deployment, including code built before it. Turning a `CHAT_TASK_*` switch off still works as before; these controls add what a switch cannot do: stop one deployment while another keeps serving.

Recovery, the hourly maintenance call and the providers are described in [provider-data-and-plan.md](provider-data-and-plan.md); hosted trials use this runbook through [hosted-trials.md](hosted-trials.md).

## 1. What the controls do

One row, `chat_task_controls`, read by triggers:

| Control | Default | Effect |
|---|---|---|
| `starts_open` | `true` | `false` refuses every new task (`runtime_version` 1-3): accepting a task, a queued follow-up and, later, "Continue in background". Work in flight, Stop, owner commands, read-backs, settlement, promoting an accepted follow-up and recovery continue. Owners see "New background tasks are paused. Quick replies still work." in place of the reply-mode menu. |
| `turn_starts_open` | `true` | The same for unified turns (`runtime_version` 4), which an owner in `CHAT_TASK_OWNER_IDS` starts with each saved message while `CHAT_TASK_TURNS=1`. `false` sends new messages back to request-bound replies at once; turns already accepted go on. Draining or fencing a deployment does the same for the messages it receives. Neither switch affects the other. Set it by psql with `SELECT * FROM set_chat_turn_controls(false, 'why');` (both arguments are required; `NULL` keeps a value). The operator route does not take it yet. |
| `min_worker_contract` | `0` | Workers with a lower contract are refused new operations, and their live leases end. |
| `draining_deployments` | none | Soft stop: these deployments are refused new operations; an operation in flight finishes and commits. |
| `fenced_deployments` | none | Hard stop: refused, and their live leases end. |
| `note` | none | Free text for the next operator, at most 500 characters. |

Each run also has `required_contract`, the oldest worker contract that may advance it. Code that stores run state older workers would mishandle raises it, and a trigger keeps the larger value, so it never falls.

**Worker identity.** Every operation is claimed by inserting its attempt, and the attempt records the claiming worker: its contract (`TASK_WORKER_CONTRACT` in [runtime-fence.ts](../apps/web/lib/chat-runs/runtime-fence.ts): the fence is contract 1, long jobs 2, escalation 3, unified turns 4, turns their owner has answered or added to 5, and turns whose thinking level the model changed or offered to raise 6, so it is 6 today) and its deployment (Vercel's `VERCEL_DEPLOYMENT_ID`, a `dpl_…` ID, or `local` anywhere else). Code built before migration 040 records nothing and counts as contract 0 with no deployment. A refused worker claims nothing, binds no scheduler and records no wait, so it never delays recovery by an allowed deployment. Its Workflow run ends at its next step.

**Release.** After a change, the release ends the leases of hard-stopped workers (their late commits fail; the next allowed claim retires the attempt, and an effect that was executing becomes "unknown" and is read back by ID, never repeated) and frees every unleased run whose latest operation a refused worker claimed, so recovery restarts it on an allowed deployment. An owner wait (paused, or waiting for an approval) stays frozen until the owner answers or it expires.

**Defaults change nothing.** With the defaults every claim is allowed, identity-less ones included, and starts are open. The only standing control is production's `local` fence (section 4).

## 2. The operator route

`/api/internal/chat-task-controls` on the deployment that serves the production domain.

- **Secret.** `CHAT_TASK_OPERATOR_SECRET`, at least 32 random characters, held apart from `CHAT_TASK_DISPATCH_SECRET` and `CRON_SECRET`. Setting it in production is an owner step. Without it, or with a wrong bearer, the route answers 404 like a missing page.
- **`GET`** returns `{ self, controls, report }`. `self` is the serving deployment's identity, `{ "contract": 6, "deployment": "dpl_…" }`.
- **`POST`** takes a JSON object of at most 2 KiB with any of `startsOpen` (boolean), `minWorkerContract` (integer), `drain`, `fence`, `restore` (deployment IDs) and `note`. It applies the change, runs the release (retried up to three times on a deadlock), and, after a drain, fence or contract change, a release that freed a run, or `{}`, runs one bounded recovery sweep (it claims at most 16 runs and answers within 15 seconds), so released runs restart within seconds rather than at the next hourly sweep. It returns `{ self, controls, released, swept, report }`. `{}` changes nothing and only releases and sweeps.
- **Refusals.** 400 for an invalid change, 413 above 2 KiB, 415 for a body that is not JSON. 409 `Refusing to stop the deployment serving this request.` for a drain or fence of `self.deployment`, or a `minWorkerContract` above `self.contract`. 409 `Local workers stay fenced on production.` for `{"restore": "local"}` on production. 503 when the database cannot be reached; a 503 after a change may have applied it, so `GET` and repeat `POST {}`.
- **`restore`** removes a deployment from both lists.

Call it with the secret in a private header file, so it never appears in a command line or shell history:

```bash
# Once: a mode-600 file holding the single line "Authorization: Bearer <secret>".
OPS=https://<production domain>/api/internal/chat-task-controls
HEADER=~/.config/signloop/chat-task-operator.header

curl -sS -H @"$HEADER" "$OPS"                                    # GET
curl -sS -H @"$HEADER" -H 'Content-Type: application/json' \
  -d '{"startsOpen": false, "note": "Paused for the deploy"}' "$OPS"   # POST
```

Protected previews are reached with `vercel curl`, as the hosted trials do.

The same changes work by psql, without the app, for an emergency or when the route is unavailable. Run the release as its own statement after the change:

```sql
SELECT * FROM set_chat_task_controls(p_starts_open => false, p_note => 'Paused for the deploy');
SELECT * FROM release_chat_task_workers();
SELECT chat_task_drain_report(6);  -- the argument is the serving deployment's contract (TASK_WORKER_CONTRACT)
```

`set_chat_task_controls` takes `p_starts_open`, `p_min_worker_contract`, `p_drain`, `p_fence`, `p_restore` and `p_note`; a missing argument keeps its value. psql never protects the serving deployment, so compare with `GET`'s `self` first.

## 3. Reading the drain report

Counts, worker identities and opaque run IDs only, across every owner; never a task's text, an owner or a receipt.

- `controls`: the row above.
- `runs`: active runs by status, `queued`, `stopping`, `waitingOnOwner`, `byRequiredContract`, `byRuntimeVersion` (1-3 are tasks, 4 is unified turns) and `parked` (runs that need a newer contract than the serving deployment's).
- `effects`: `executing`, `unknown` (awaiting read-back by any allowed worker), `approvedPending`, `proposed`.
- `jobs`: computation jobs running, `synchronous` and `submitted`.
- `readGroupsUnfolded`, `delegationsOpen`, `sandboxCleanup` (`pending`, `overdue`), `dispatch` (`starting`; `due`, the tasks the sweep would claim now; and `dueByRuntimeVersion`, every kind).
- `workers[]`: one entry per worker identity among active runs' operations, with `openAttempts`, `liveLeases`, `boundRunsLastAdvanced`, `executingEffects`, `lastClaimAt`, `allowed`, `hardFenced` and `readyToRetire`. Contract 0 with a `null` deployment is code from before migration 040.
- `outstandingRunIds`: up to 20 runs with an executing or unknown effect, a live lease of a refused worker, or a parked state.

A worker is **ready to retire** once it is refused and holds no live lease, last advanced no run still bound to a scheduler, and has no effect executing. Open attempts whose lease has ended and unknown effects do not block it: the next allowed claim retires the attempts, and any allowed worker reads the effects back on the run's next wake, on the owner's Check or Stop, or at the 24-hour expiry.

## 4. Production keeps `local` fenced

A development machine connected to the production database claims as `local`. Production keeps that deployment fenced in three ways:

1. The maintenance cron (`/api/cron/storage-cleanup`, daily and hourly from the operator's timer), on production only and only when production has its own deployment ID, writes the `local` fence after its recovery sweep whenever it is missing. Without `VERCEL_DEPLOYMENT_ID` production would claim as `local` itself, so the cron logs `Task worker identity unavailable.` and fences nothing.
2. The route refuses `{"restore": "local"}` on production.
3. The first deploy applies it at once (section 5, step 2).

If migration 040 ever reaches the production database before the merge, for example through a local dev server pointed at production, apply the fence by psql immediately:

```sql
SELECT fence_local_workers();
SELECT * FROM release_chat_task_workers();
```

Preview databases copy production's row when they are created. Previews claim with their own deployment IDs, so the fence never affects them.

## 5. Procedures

`POST` means the operator route through the production domain (section 2).

1. **Stop new starts now.** `POST {"startsOpen": false, "note": "…"}`, or by psql `SELECT * FROM set_chat_task_controls(p_starts_open => false);`. Reopen with `{"startsOpen": true}`.
2. **First production deploy of migration 040.** `GET` and confirm `self.deployment` is a `dpl_…` ID, not `local` (Vercel's system environment variables must be exposed). Then `POST {"fence": "local"}`; the cron keeps it from then on.
3. **Compatible deploy.** Promote the new deployment. `POST {"drain": "<old dpl id>"}`. Repeat `POST {}` each minute until that worker is `readyToRetire`. Optionally cancel its pinned Workflow runs in the dashboard, which only saves invocations. Keep or delete the old deployment.
4. **Rollback to an earlier deployment.**
   1. If the bad deployment is doing harm right now, fence it before promoting, by psql: `SELECT * FROM set_chat_task_controls(p_fence => '<bad id>'); SELECT * FROM release_chat_task_workers();`. While the bad deployment still serves production this pauses all task work until the next step. The route cannot do this, because it refuses to fence the deployment serving it.
   2. Instant-rollback (promote) the earlier deployment.
   3. `POST {"fence": "<bad id>"}` through the production domain, which the earlier deployment now serves (idempotent if step 1 ran). The route releases leases and runs the bounded sweep.
   4. Repeat `POST {}` until the bad worker is `readyToRetire`. `effects.unknown` resolve by read-back on the next wake, the owner's Check or Stop, or the 24-hour expiry (`outstandingRunIds`).
   5. If `runs.parked` is above 0, the earlier deployment's contract is below those runs' `required_contract`. They are safe and untouched: no older worker can claim them, so nothing is lost. They resume when a deployment with that contract serves again (roll forward with a fixed build). Their owners see them waiting, and a Stop is recorded at once but settles only then. Never lower `required_contract`. To avoid parking, before rolling back a deploy that raised the contract, turn off the switch that creates such runs and wait, when time allows, until `byRequiredContract` above the target reaches 0.
   6. Reopen starts if procedure 1 ran. `POST {"restore": "<bad id>"}` only after the bad code is gone.
5. **Contract-raising deploy.** Nothing global is needed for safety, because runs that use the new state require the new contract. To retire all older code afterwards: `POST {"minWorkerContract": N}`.
5b. **Rolling back past contract 4.** Applies once `CHAT_TASK_TURNS` has been on in a database: the builds that have it write unified turns. The oldest safe target is the compatibility release, the first build whose `self.contract` is 4. Anything older reads a live turn as a task: its thread view throws, and its commands can lock the row. Migrations 044-049 stay applied after any rollback, and older code works with them. A build of contract 4 that runs turns itself goes on with those whose owner was never asked or heard; the others need contract 5, or 6 once the model changed their thinking level, and stay parked until you roll forward.
   1. `SELECT * FROM set_chat_turn_controls(false, 'Rolling back');`, then follow procedure 4 with the compatibility release as the target.
   2. Live turns park. The question is saved, the chat shows a **Parked** card with no controls, and that chat accepts no other message. Their worker contract keeps every older build from claiming them. Expired owner waits stay expired.
   3. `runs.byRuntimeVersion["4"]` counts them. Settle them by rolling forward, never by SQL: each continues from its last checkpoint. With `CHAT_TASK_TURN_HANDOFF=1` on that build the sweep does this. Without it the owner presses **Continue** or **Stop**.
6. **Code built before migration 040.** `POST {"minWorkerContract": 1}` fences it (it claims as contract 0).
7. **Never stop the serving deployment.** The route refuses; psql users compare with `GET`'s `self` first.

The parallel-read rollback in [agent-loop-validation.md](agent-loop-validation.md) (turn the switches off, wait for the drain query) still applies to those switches; the drain report's `readGroupsUnfolded` is the same count.

Browser sessions: follow the WP4 rollback in the [validation record](agent-loop-validation.md#browser-session-rollback) (redeploy with `CHAT_TASK_BROWSER_SESSIONS=0`, wait, and wait until no run with a session call is unfinished) before deploying code from before migration 043.

## 6. Unified turns in the background

With `CHAT_TASK_TURN_HANDOFF=1` a reply goes on in a Workflow run when its request runs out of time, its host is lost, or its reader has left. Nothing needs an operator in normal use.

**What finds a turn that lost its host.** It is due 15 seconds after its lease ends, so at most 135 seconds after its host's last sign of life. Then the first of these starts a new host, and the others find nothing to do:

| | When |
|---|---|
| An open page that shows the reply | within a second |
| The alarm, if deployed ([apps/turn-alarm](../apps/turn-alarm/README.md)) | within seconds |
| The hourly sweep (`/api/cron/storage-cleanup`) | within the hour |
| `POST /api/internal/chat-run-dispatch`, or `POST {}` to the operator route | when you call it |

The sweeps answer with `turns: { claimed, started, pruned, backlog }` when there was something to do. `backlog` is the number of finished turns whose event log is still to be deleted. It should be 0 after a sweep.

**Alarm outage.** Nothing breaks. A reply with no page open is found by the hourly sweep instead, and event logs are deleted then. The app logs `Turn alarm unavailable` or `Turn alarm refused`, without ids. A refusal with status 404 means that the two secrets differ.

**Stop.**

1. New turns only: `SELECT * FROM set_chat_turn_controls(false, 'why');`. New messages get request-bound replies, and accepted turns finish.
2. By switch: `CHAT_TASK_TURNS=0` and a redeploy do the same. Leave `CHAT_TASK_TURN_HANDOFF` on, or accepted turns wait for their owner.
3. Background work only: `CHAT_TASK_TURN_HANDOFF=0` and a redeploy. A running segment ends at its next pause. Turns in the background then show **Continue**, at the latest after the next sweep.
4. One reply: its owner presses **Stop**, which always works. Never settle a turn by SQL.

**Drain or fence a deployment** as in procedures 3 and 4. A drained deployment finishes the segment it is running and starts no other. A fenced one loses its leases at once. Either way the new deployment goes on from the last saved step, and `POST {}` starts that at once. The old deployment's Workflow runs end at their next step. Old text never reaches the reply, because every write names the host's generation.

**Watch** `runs.byStatus.waiting`, `dispatch.dueByRuntimeVersion["4"]` (above 0 for more than an hour means that no sweep gets through) and the day's units (`chat_request_budgets`, bucket `workflow`). To see why turns wait: `SELECT wait_reason, count(*), min(next_wake_at) FROM chat_runs WHERE runtime_version >= 4 AND status = 'waiting' GROUP BY 1;`. `allowance` ends after 00:00 UTC, `capacity` when a slot is free, and `handoff_off` only when the owner continues.

## 7. Turns that wait for their owner, and queued messages

A unified turn asks its owner before it changes a contract record, opens or downloads an address it composed, has an image made from a prompt that private material may have shaped, or, if they chose that in Settings, starts long work. It needs `CHAT_TOOL_APPROVAL_SECRET` (at least 32 characters) for this. Web search, and opening or downloading what it was shown, never ask. Without the secret, contract changes are not offered and such requests are refused. `CHAT_TASK_CONTRACTS` and `CHAT_TASK_APPROVALS` play no part. While it waits the turn is `needs_input`: it holds no lease, slot or Workflow run, and its clock stands still.

**After a day** the turn ends as partly done, at the next sweep or when its owner comes back. What it asked for is not done, and a later approval changes nothing.

**Rotating the secret.** Open requests signed with the old one can still be declined, but not approved. The owner adds a message, which withdraws them, and the reply asks again. Old replies without a turn that wait for an approval expire the same way.

**Reading a request.** `chat_run_actions` holds one row per request: `state` is `proposed`, then `pending` (approved, not yet done), `executing` (an outside request that is being sent), and `succeeded`, `failed`, `denied`, `obsolete` or `unknown`. `unknown` means that a request was sent and its host was lost before the result was saved. It is never sent again. Never change these rows by hand: a changed row no longer matches its signature and is refused.

**Queued messages** are in `chat_thread_queue`, at most five a chat. The first one becomes a turn of its own after the reply before it is saved. If it cannot, `blocked_reason` says why and `next_wake_at` when it is tried again: `quota`, `capacity` and `closed` end by themselves, `stopped`, `invalid` and `handoff_off` wait for the owner (`infinity`). The sweeps send what is due, up to eight chats at a time. Closing turn starts keeps the queue. To see what waits: `SELECT blocked_reason, count(*), min(next_wake_at) FROM chat_thread_queue WHERE position = 0 GROUP BY 1;`.

## 8. The Python workspace

With `CHAT_TASK_TURN_PYTHON=1` a chat's replies can run Python in one Vercel Sandbox of its own, named `sl-w-…`. It has no network from its creation to its end. A machine lives five minutes after its last cell and never past 45 minutes. Every sweep of section 6 also removes machines that are due and deletes objects in R2 that nothing uses any more. It does so with the switch off too.

**Settings.** `R2_ACCOUNT_ID`, `R2_WORKSPACE_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` name one private bucket and a key limited to it. Set all four or none. Without them Python runs, but its files end with the machine, and files over 4 MB cannot be attached.

**Stop Python.**

1. New cells: `CHAT_TASK_TURN_PYTHON=0` and a redeploy. Replies under way are told that Python is off. Machines end by themselves within five minutes.
2. Every machine at once, for example when the image is found to be at fault: run this, then a sweep (`POST /api/internal/chat-run-dispatch`). Nothing a machine still does can be saved after the first statement. A chat that uses Python again gets a new machine with its saved files, so switch Python off first if that must not happen.

<!-- stop-workspaces -->
```sql
UPDATE chat_sandbox_sessions SET state='stopping', lease_until=NULL, lease_generation=lease_generation+1, stop_reason='operator'
  WHERE state NOT IN ('gone','lost');
UPDATE chat_sandbox_cleanup SET due_at=clock_timestamp() WHERE name LIKE 'sl-w-%';
```

**Watch.**

| What | Where | Means |
| --- | --- | --- |
| `sandbox_attestation_failed` | log | A machine did not prove to be the approved image. No file reached it. Stop Python and compare the image's digest with the release record |
| `sandbox_monthly_allowance_low` | log | 80 % of a monthly allowance is reserved. At 95 % no new machine starts, and owners read "Python is resting until …" |
| `chat_monthly_usage` | database | What is reserved this month. Compare it with Vercel's own usage page: the counters begin again on the first of a month, Vercel's 30 days after the first use |
| `attempts` above 5 in `chat_sandbox_cleanup` for an `sl-w-` name | database | The service does not confirm that a machine is gone. Look for it in the Vercel dashboard |
| Rows with `backend='r2'` and `attempts` above 5 in `storage_deletions` | database | Objects cannot be deleted. The key or the bucket is wrong |

**Rolling back.** Cells raise a turn's required contract to 7, so an older deployment leaves such turns alone. They wait and go on after rolling forward.

### Files fetched from the web

With `CHAT_TASK_TURN_DOWNLOADS=1` as well, replies can fetch public files into the workspace. SignLoop's server asks for them, so sites see its address and its `SignLoop/1.0` user agent. The machine still has no network.

- **Stop it:** `CHAT_TASK_TURN_DOWNLOADS=0` and a redeploy. A reply under way is told so. Files already fetched stay.
- **Where one came from:** `SELECT path, display_name, source_revision FROM chat_workspace_files WHERE origin='download' AND thread_id=…;`.
- **Rolling back.** Such turns require contract 9. An older deployment leaves them alone, and they go on after rolling forward.

### Files that replies share

With `CHAT_TASK_TURN_FILES=1` replies attach files with versions and previews, and a reply that came with files is checked before it ends. `CHAT_TASK_TURN_REVIEW=1` adds one more model call for larger ones.

- **Stop sharing:** `CHAT_TASK_TURN_FILES=0` and a redeploy. A reply under way is told so. A waiting message about a version of a file stays in line and says so. Files already shared stay downloadable, and their previews still open.
- **PDF previews** start a machine named `sl-w-…` without a session. It is removed at once. One that was left behind is a row of `chat_sandbox_cleanup` whose `session_generation` is null, and the sweep removes it. `UPDATE chat_sandbox_cleanup SET due_at=clock_timestamp() WHERE name LIKE 'sl-w-%';` covers it too.
- **Previews are a cache.** `DELETE FROM chat_artifact_previews;` loses nothing: each is made again when it is opened. The sweep deletes those older than 30 days.
- **Without R2**, shared files over 64 KiB go to Vercel Blob. `SELECT used FROM chat_monthly_usage WHERE metric='blob_uploads' ORDER BY month DESC LIMIT 1;` says how many this month, of at most 1,000. A row of `chat_file_uploads` is room taken by an upload that is not finished; it goes with its row of `storage_deletions`, within a day at most.
- **Rolling back.** Such turns require contract 8. An older deployment leaves them alone, and shows files without their versions.

### Visuals

With `CHAT_TASK_TURN_VISUALS=1` replies can show small pages inside the answer (`chat_visuals`).

- **Stop it:** `CHAT_TASK_TURN_VISUALS=0` and a redeploy. A reply under way is told so. Visuals already made still show.
- **Take every one out of view,** for example if a page gets out of its frame: `DELETE FROM chat_visuals;`. This cannot be undone. Replies keep their words, and each place says that the visual is gone.
- **Never** serve a page as `text/html`, relax the frame's `sandbox`, or remove the enforced `frame-src 'none'` header while visuals exist.
- **Rolling back.** Such turns require contract 10. An older deployment leaves them alone, and shows only the words of finished ones.

### Notifications

With `CHAT_TASK_TURN_PUSH=1`, `WEB_PUSH_VAPID_PRIVATE_KEY` and `WEB_PUSH_SUBJECT`, owners can turn on Web Push in Settings. Without the key or the subject the setting is not offered and nothing is sent.

- **Stop all of them:** `CHAT_TASK_TURN_PUSH=0` and a redeploy. Browsers stay subscribed and get them again when it is back on. `DELETE FROM push_subscriptions;` ends them for good (`user_settings.notify` is not used).
- **The key** is production's own and stays the same: with another one, push services refuse every message (403 in the log as `Push message refused`), and each owner has to turn notifications on again. If it leaks, change it at once. Whoever has it still needs a browser's address and keys, which are in the database.
- **None arrives:** `SELECT work_json->>'notice' FROM chat_runs WHERE id=…` says what was sent last (`end`, or `ask:` and a number). Null means nothing was due: the chat was seen, or there is no browser older than the news.
