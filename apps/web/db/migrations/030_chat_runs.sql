-- A submitted question lives here until its adjacent user/assistant pair commits.
-- Ownership follows the thread. No worker can insert a replacement for a deleted run.
CREATE TABLE chat_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  turn_id uuid NOT NULL,
  input_json jsonb NOT NULL CHECK (jsonb_typeof(input_json) = 'object' AND octet_length(input_json::text) <= 131072),
  input_digest text NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
  budget_minutes smallint NOT NULL CHECK (budget_minutes IN (30,60)),
  status text NOT NULL DEFAULT 'starting' CHECK (status IN
    ('queued','starting','working','verifying','waiting','paused','needs_input','stopping',
     'completed','partial','blocked','cancelled','failed')),
  runtime_version integer NOT NULL DEFAULT 1,
  goal_version integer NOT NULL DEFAULT 1 CHECK (goal_version > 0),
  state_version integer NOT NULL DEFAULT 1 CHECK (state_version > 0),
  -- Two bounded checkpoints. Sources, pending calls and file versions have their own ledgers.
  work_json jsonb NOT NULL DEFAULT '{}' CHECK (octet_length(work_json::text) <= 1048576),
  previous_work jsonb,
  usage_json jsonb NOT NULL DEFAULT '{}',
  event_seq integer NOT NULL DEFAULT 0,
  command_seq integer NOT NULL DEFAULT 0,
  last_message text NOT NULL DEFAULT 'Starting your task',
  lease_generation integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  slot_token uuid,
  -- One transactional outbox entry per run. Its generation key is also the Workflow start hook.
  dispatch_key uuid NOT NULL DEFAULT gen_random_uuid(),
  delivery_until timestamptz,
  delivery_attempts integer NOT NULL DEFAULT 0,
  workflow_id text,
  next_wake_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recover_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  deadline_at timestamptz,
  frozen_at timestamptz,
  completed_at timestamptz,
  user_message_id uuid,
  assistant_message_id uuid,
  UNIQUE(thread_id, turn_id),
  CHECK ((completed_at IS NOT NULL) = (status IN ('completed','partial','blocked','cancelled','failed'))),
  CHECK ((completed_at IS NOT NULL) = (user_message_id IS NOT NULL AND assistant_message_id IS NOT NULL)),
  CHECK ((status = 'queued') = (started_at IS NULL AND deadline_at IS NULL)),
  CHECK ((status IN ('paused','needs_input')) = (frozen_at IS NOT NULL)),
  CHECK ((slot_token IS NULL) = (lease_until IS NULL))
);
CREATE UNIQUE INDEX chat_runs_active ON chat_runs(thread_id)
  WHERE completed_at IS NULL AND status <> 'queued';
CREATE UNIQUE INDEX chat_runs_queued ON chat_runs(thread_id) WHERE status = 'queued';
CREATE INDEX chat_runs_recover ON chat_runs(recover_at, id)
  WHERE completed_at IS NULL AND status <> 'queued';

CREATE TABLE chat_run_commands (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  digest text NOT NULL,
  body jsonb NOT NULL CHECK (octet_length(body::text) <= 65536),
  applied_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, command_id),
  UNIQUE(run_id, seq)
);

-- Public, bounded milestones. Clients resynchronize from the snapshot after a cursor gap.
CREATE TABLE chat_run_events (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq > 0),
  state_version integer NOT NULL,
  status text NOT NULL,
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, seq)
);

-- A complete proposal is saved before ANY call from its batch can run.
CREATE TABLE chat_run_actions (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  goal_version integer NOT NULL,
  batch integer NOT NULL,
  ordinal integer NOT NULL,
  call_id text NOT NULL CHECK (length(call_id) BETWEEN 1 AND 256),
  tool text NOT NULL CHECK (length(tool) BETWEEN 1 AND 80),
  input_json jsonb NOT NULL CHECK (octet_length(input_json::text) <= 524288),
  digest text NOT NULL,
  effect text NOT NULL CHECK (effect IN ('read','draft','local','external')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN
    ('pending','executing','proposed','denied','succeeded','failed','obsolete','unknown')),
  result_json jsonb CHECK (octet_length(result_json::text) <= 524288),
  receipt_json jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, id),
  UNIQUE(run_id, batch, ordinal),
  UNIQUE(run_id, batch, call_id)
);
CREATE TABLE chat_run_attempts (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  generation integer NOT NULL,
  action_id uuid,
  operation text NOT NULL,
  reservation jsonb NOT NULL,
  charged jsonb,
  outcome text CHECK (outcome IN ('saved','failed','uncertain','cancelled')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY(run_id, generation),
  FOREIGN KEY(run_id, action_id) REFERENCES chat_run_actions(run_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_run_attempts_action ON chat_run_attempts(run_id, action_id) WHERE action_id IS NOT NULL;

-- Immutable source captures survive compaction. Only verified versions may be cited.
CREATE TABLE chat_run_sources (
  run_id uuid NOT NULL,
  action_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_url text NOT NULL CHECK (length(source_url) BETWEEN 1 AND 4096),
  title text NOT NULL CHECK (length(title) <= 500),
  passage text NOT NULL CHECK (length(passage) <= 200000),
  status integer NOT NULL CHECK (status BETWEEN 0 AND 599),
  digest text NOT NULL CHECK (digest = encode(sha256(convert_to(passage, 'UTF8')), 'hex')),
  captured_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(run_id, id),
  FOREIGN KEY(run_id, action_id) REFERENCES chat_run_actions(run_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_run_sources_action ON chat_run_sources(run_id, action_id);

-- Inline pilot drafts have the same upper bounds as chat_files. Publishing keeps the
-- immutable version id as the download id. There is no object to orphan on a rollback.
CREATE TABLE chat_run_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  file_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 180),
  media_type text NOT NULL CHECK (media_type IN
    ('application/pdf','text/plain','application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
  file_data bytea NOT NULL CHECK (octet_length(file_data) BETWEEN 1 AND 4194304),
  text_content text NOT NULL CHECK (char_length(text_content) BETWEEN 1 AND 200000),
  digest text GENERATED ALWAYS AS (encode(sha256(file_data),'hex')) STORED,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(run_id, file_id, revision)
);

-- Persistent chat admission, split from claim_chat_admission (028). That function and every caller
-- of it stay as they are for short chat and contract analysis. A saved task instead:
--
--   * is charged once, when it is accepted, against the same budgets (the principal's clock hour
--     and the service's UTC day in chat_request_budgets), by charge_chat_request, in the
--     transaction that records the task, so a rolled-back acceptance charges nothing; and
--   * holds a short-lived slot for each worker attempt, from claim_chat_slot, which charges no
--     budget. The slot is a chat_admissions row marked slot_kind = 'task', so the concurrency
--     limits claim_chat_admission and getInferenceQuota count (the principal's and the service's)
--     bound interactive requests and task attempts together.
--
-- Both functions take claim_chat_admission's transaction-scoped lock, so every admission decision
-- (interactive, charge or slot) is serialized with every other one. The lock is held until the
-- caller's transaction ends: call them last in a transaction and commit promptly, and never wait
-- on a row lock while holding it. They read clock_timestamp() once the lock is held, because a
-- caller's transaction may have started (and fixed now()) well before; claim_chat_admission runs
-- as its own statement, where the two agree. They refuse to run above READ COMMITTED: a snapshot
-- taken before the lock was granted would miss the claims committed while waiting for it.

-- Existing rows and every claim_chat_admission insert are interactive.
alter table chat_admissions
  add column if not exists slot_kind text not null default 'interactive'
    check (slot_kind in ('interactive', 'task'));

-- Charge one accepted task. Admits exactly when claim_chat_admission's day and hour comparisons
-- would (admissionRejection's first two checks, in that order); concurrency is not checked, since
-- no slot is taken here. Returns the state as read before the charge, with `own` counting the
-- principal's live slots of either kind, as getInferenceQuota reports them.
create or replace function charge_chat_request(
  p_principal text,
  p_hourly_limit integer,
  p_global_daily_limit integer
) returns table (
  admitted boolean,
  own integer,
  daily integer,
  hourly integer,
  db_now double precision,
  hour_resets_at double precision,
  day_resets_at double precision
) language plpgsql volatile as $$
declare
  v_now timestamptz;
  v_hour timestamptz;
  v_day timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'charge_chat_request must run at READ COMMITTED'
      using errcode = 'invalid_transaction_state';
  end if;
  perform pg_advisory_xact_lock(736194822);
  v_now := clock_timestamp();
  -- The same windows as claim_chat_admission and ADMISSION_STATE_SQL (lib/server-db.ts).
  v_hour := date_trunc('hour', v_now);
  v_day := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  delete from chat_request_budgets b where b.window_start < v_now - interval '2 days';
  select
    (select count(*)::integer from chat_admissions a
      where a.principal = p_principal and a.expires_at > v_now),
    coalesce((select b.requests from chat_request_budgets b
      where b.bucket = 'global' and b.window_start = v_day), 0),
    coalesce((select b.requests from chat_request_budgets b
      where b.bucket = p_principal and b.window_start = v_hour), 0),
    extract(epoch from v_now)::float8,
    extract(epoch from v_hour + interval '1 hour')::float8,
    extract(epoch from v_day + interval '24 hours')::float8
  into own, daily, hourly, db_now, hour_resets_at, day_resets_at;

  admitted := daily < p_global_daily_limit and hourly < p_hourly_limit;
  if admitted then
    insert into chat_request_budgets as b (bucket, window_start, requests)
    values ('global', v_day, 1), (p_principal, v_hour, 1)
    on conflict (bucket, window_start) do update set requests = b.requests + 1;
  end if;
  return next;
end
$$;

-- Hold one task slot under p_token until p_ttl_seconds from now. A new slot is admitted only while
-- the principal and the service each have a free slot (counting interactive and task slots
-- together, as claim_chat_admission does) and task slots stay under their own caps, which the
-- caller sets below the shared limits (lib/chat-runs/admission.ts) so interactive requests keep
-- the rest. Expired slots of either kind are pruned first, so an attempt whose slot lapsed must
-- claim capacity again. A live task slot of the same principal under p_token is renewed to the new
-- expiry and admitted without counting it twice; a token held by anything else is refused. Never
-- charges a budget. Returns the counts as read before a new slot is added (a renewed slot is
-- already among them).
create or replace function claim_chat_slot(
  p_principal text,
  p_token uuid,
  p_ttl_seconds integer,
  p_concurrency integer,
  p_global_concurrency integer,
  p_task_concurrency integer,
  p_global_task_concurrency integer
) returns table (
  admitted boolean,
  renewed boolean,
  active integer,
  own integer,
  active_tasks integer,
  own_tasks integer,
  db_now double precision,
  own_slot_frees_at double precision,
  any_slot_frees_at double precision
) language plpgsql volatile as $$
declare
  v_now timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'claim_chat_slot must run at READ COMMITTED'
      using errcode = 'invalid_transaction_state';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds < 1 or p_ttl_seconds > 900 then
    raise exception 'claim_chat_slot needs a lifetime of 1 to 900 seconds'
      using errcode = 'invalid_parameter_value';
  end if;
  perform pg_advisory_xact_lock(736194822);
  v_now := clock_timestamp();
  delete from chat_admissions a where a.expires_at <= v_now;

  update chat_admissions a
  set expires_at = v_now + p_ttl_seconds * interval '1 second'
  where a.token = p_token and a.principal = p_principal and a.slot_kind = 'task';
  renewed := found;

  select
    count(*)::integer,
    (count(*) filter (where a.principal = p_principal))::integer,
    (count(*) filter (where a.slot_kind = 'task'))::integer,
    (count(*) filter (where a.principal = p_principal and a.slot_kind = 'task'))::integer,
    extract(epoch from min(a.expires_at) filter (where a.principal = p_principal))::float8,
    extract(epoch from min(a.expires_at))::float8
  into active, own, active_tasks, own_tasks, own_slot_frees_at, any_slot_frees_at
  from chat_admissions a
  where a.expires_at > v_now;
  db_now := extract(epoch from v_now)::float8;

  if renewed then
    admitted := true;
  elsif exists (select 1 from chat_admissions a where a.token = p_token) then
    admitted := false;
  else
    admitted := own < p_concurrency
      and active < p_global_concurrency
      and own_tasks < p_task_concurrency
      and active_tasks < p_global_task_concurrency;
    if admitted then
      insert into chat_admissions (token, principal, expires_at, slot_kind)
      values (p_token, p_principal, v_now + p_ttl_seconds * interval '1 second', 'task');
    end if;
  end if;
  return next;
end
$$;
