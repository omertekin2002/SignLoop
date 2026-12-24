-- Unified chat turns: one chat_runs row per saved turn, with runtime_version 4 ("kind 4"). Kinds
-- 1-3 keep every rule they had; the deployed code never writes kind 4, so nothing here changes
-- what it can store or read.

-- A turn's budget is a ceiling in code, not a choice stored on the row.
ALTER TABLE chat_runs ALTER COLUMN budget_minutes DROP NOT NULL;

-- 030 declared these two checks without names, so find them by what they say.
DO $$
DECLARE
  v_column text;
  v_names text[];
BEGIN
  FOREACH v_column IN ARRAY ARRAY['assistant_message_id', 'frozen_at'] LOOP
    SELECT array_agg(conname) INTO v_names FROM pg_constraint
      WHERE conrelid = 'chat_runs'::regclass AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%' || v_column || '%';
    IF cardinality(v_names) IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'Expected one check on chat_runs.%, found %', v_column, v_names;
    END IF;
    EXECUTE format('ALTER TABLE chat_runs DROP CONSTRAINT %I', v_names[1]);
  END LOOP;
END $$;

-- next_wake_at already exists (030) and is NOT NULL: a turn that waits with no time to resume at,
-- such as one parked until its owner continues it, stores 'infinity'.
ALTER TABLE chat_runs
  ADD COLUMN host text CHECK (host IN ('request','background')),
  ADD COLUMN segment integer NOT NULL DEFAULT 0 CHECK (segment >= 0),
  ADD COLUMN inbox_seq integer NOT NULL DEFAULT 0 CHECK (inbox_seq >= 0),
  ADD COLUMN authority_version integer NOT NULL DEFAULT 0 CHECK (authority_version >= 0),
  ADD COLUMN wait_reason text,
  ADD COLUMN effort_level text CHECK (effort_level IN ('instant','thinking','deep')),
  ADD CONSTRAINT chat_runs_budget_kind CHECK ((runtime_version >= 4) = (budget_minutes IS NULL)),
  -- A turn's question is saved when it is accepted, so only its answer waits for the end.
  ADD CONSTRAINT chat_runs_published_pair CHECK (CASE WHEN runtime_version >= 4
    THEN (completed_at IS NOT NULL) = (assistant_message_id IS NOT NULL)
      AND user_message_id IS NOT NULL AND status <> 'queued'
    ELSE (completed_at IS NOT NULL) = (user_message_id IS NOT NULL AND assistant_message_id IS NOT NULL) END),
  -- The clock stops while a turn waits for its owner or for capacity. Turns are never paused.
  ADD CONSTRAINT chat_runs_frozen CHECK (CASE WHEN runtime_version >= 4
    THEN (status IN ('waiting','needs_input')) = (frozen_at IS NOT NULL) AND status <> 'paused'
    ELSE (status IN ('paused','needs_input')) = (frozen_at IS NOT NULL) END),
  ADD CONSTRAINT chat_runs_turn_contract CHECK (runtime_version < 4 OR required_contract >= 4),
  ADD CONSTRAINT chat_runs_turn_host CHECK (
    completed_at IS NOT NULL OR (runtime_version >= 4) = (host IS NOT NULL));
CREATE INDEX chat_runs_turn_prune ON chat_runs(completed_at) WHERE runtime_version >= 4;

-- The live event log. Operational: pruned after the turn settles, never exported.
CREATE TABLE chat_turn_events (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq > 0),
  generation integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('status','effort','delta','step','revision','rewind','tool','cell',
    'workspace','plan','file','approval','question','offer','steer','queue','host','done','error')),
  body jsonb NOT NULL CHECK (octet_length(body::text) <= 65536),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, seq)
);

-- Large replay bodies (tool results) that a checkpoint names by id instead of holding, so
-- work_json stays under its limit. Text, not jsonb, because replay must repeat the exact bytes.
-- Private replay state like agentMessages: never exported.
CREATE TABLE chat_turn_bodies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  body text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 2097152),
  digest text NOT NULL CHECK (digest = encode(sha256(convert_to(body, 'UTF8')), 'hex')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, digest)
);
CREATE TRIGGER immutable_chat_turn_body BEFORE UPDATE ON chat_turn_bodies
  FOR EACH ROW EXECUTE FUNCTION immutable_chat_version();

-- What the owner added while the turn was working. Owner data.
CREATE TABLE chat_turn_inbox (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq > 0),
  text text NOT NULL CHECK (octet_length(text) BETWEEN 1 AND 32000),
  files_json jsonb NOT NULL DEFAULT '[]',
  artifact_refs jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, seq)
);

-- Messages waiting for their own turn, at most five a thread. Owner data.
CREATE TABLE chat_thread_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 4),
  text text NOT NULL CHECK (octet_length(text) BETWEEN 1 AND 32000),
  files_json jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_array_length(files_json) <= 8),
  artifact_refs jsonb NOT NULL DEFAULT '[]',
  blocked_reason text,
  next_wake_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (thread_id, position) DEFERRABLE INITIALLY DEFERRED
);

-- Turns have their own starts switch: starts_open still governs kinds 1-3 only.
ALTER TABLE chat_task_controls ADD COLUMN turn_starts_open boolean NOT NULL DEFAULT true;
CREATE OR REPLACE FUNCTION refuse_closed_chat_task_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_open boolean;
BEGIN
  IF NEW.runtime_version >= 4 THEN
    SELECT turn_starts_open INTO v_open FROM chat_task_controls FOR SHARE;
    IF v_open IS NOT TRUE THEN
      RAISE EXCEPTION 'chat turn starts closed'
        USING ERRCODE = '55000', CONSTRAINT = 'chat_turn_starts_closed';
    END IF;
    RETURN NEW;
  END IF;
  SELECT starts_open INTO v_open FROM chat_task_controls FOR SHARE;
  IF v_open IS NOT TRUE THEN
    RAISE EXCEPTION 'chat task starts closed'
      USING ERRCODE = '55000', CONSTRAINT = 'chat_task_starts_closed';
  END IF;
  RETURN NEW;
END $$;

-- set_chat_task_controls keeps its signature: another defaulted argument would make its existing
-- calls ambiguous. Both arguments are required here; NULL keeps a value.
CREATE FUNCTION set_chat_turn_controls(p_turn_starts_open boolean, p_note text)
RETURNS chat_task_controls LANGUAGE plpgsql AS $$
DECLARE
  v_controls chat_task_controls;
BEGIN
  INSERT INTO chat_task_controls DEFAULT VALUES ON CONFLICT DO NOTHING;
  UPDATE chat_task_controls c SET
    turn_starts_open = coalesce(p_turn_starts_open, c.turn_starts_open),
    note = coalesce(p_note, c.note),
    updated_at = clock_timestamp()
  RETURNING * INTO v_controls;
  RETURN v_controls;
END $$;

-- A turn's slot is held by its host, in the request or in the background. claim_chat_admission and
-- claim_chat_slot count these rows with their own, so the shared limits bound all three kinds.
DO $$
DECLARE
  v_names text[];
BEGIN
  SELECT array_agg(conname) INTO v_names FROM pg_constraint
    WHERE conrelid = 'chat_admissions'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%slot_kind%';
  IF cardinality(v_names) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Expected one check on chat_admissions.slot_kind, found %', v_names;
  END IF;
  EXECUTE format('ALTER TABLE chat_admissions DROP CONSTRAINT %I', v_names[1]);
END $$;
ALTER TABLE chat_admissions
  ADD CONSTRAINT chat_admissions_slot_kind_check CHECK (slot_kind IN ('interactive','task','turn')),
  ADD COLUMN background boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT chat_admissions_background CHECK (NOT background OR slot_kind = 'turn');

-- Whether a turn just inserted, in the caller's open transaction, fits the caps on active turns.
-- Every acceptance calls this under the admission lock 030 describes and holds that lock until it
-- commits, so the next caller counts this run and concurrent acceptances cannot pass a cap
-- together. The caller rolls back when it is refused. The counts include the new run. One active
-- run per thread needs no count: chat_runs_active enforces it.
CREATE FUNCTION admit_chat_turn(p_run_id uuid, p_account_runs integer, p_service_runs integer)
RETURNS TABLE (admitted boolean, own integer, active integer) LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'admit_chat_turn must run at READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_advisory_xact_lock(736194822);
  SELECT (count(*) FILTER (WHERE t.user_id = owner.user_id))::integer, count(*)::integer,
      coalesce(bool_or(r.id = p_run_id), false)
    INTO own, active, admitted
    FROM chat_runs r JOIN chat_threads t ON t.id = r.thread_id
      LEFT JOIN (SELECT ot.user_id FROM chat_runs o JOIN chat_threads ot ON ot.id = o.thread_id
        WHERE o.id = p_run_id) owner ON true
    WHERE r.runtime_version >= 4 AND r.completed_at IS NULL AND r.status <> 'queued';
  -- An unknown or finished run is never admitted, nor is one checked against a missing limit.
  admitted := coalesce(admitted AND own <= p_account_runs AND active <= p_service_runs, false);
  RETURN NEXT;
END $$;

-- Hold one turn slot under p_token until p_ttl_seconds from now, by claim_chat_slot's rules: the
-- same lock, pruning, renewal and shared counts, and no budget charge. Turns are capped by the
-- shared limits, and background turns of one account also by their own, so a request can always
-- find the rest. A slot is renewed only as the kind of host that claimed it.
CREATE FUNCTION claim_chat_turn_slot(
  p_principal text,
  p_token uuid,
  p_ttl_seconds integer,
  p_background boolean,
  p_concurrency integer,
  p_global_concurrency integer,
  p_background_concurrency integer
) RETURNS TABLE (
  admitted boolean,
  renewed boolean,
  active integer,
  own integer,
  own_background integer,
  db_now double precision,
  own_slot_frees_at double precision,
  any_slot_frees_at double precision
) LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_now timestamptz;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'claim_chat_turn_slot must run at READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 OR p_ttl_seconds > 900 THEN
    RAISE EXCEPTION 'claim_chat_turn_slot needs a lifetime of 1 to 900 seconds'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_background IS NULL THEN
    RAISE EXCEPTION 'claim_chat_turn_slot needs its host'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(736194822);
  v_now := clock_timestamp();
  DELETE FROM chat_admissions a WHERE a.expires_at <= v_now;

  UPDATE chat_admissions a SET expires_at = v_now + p_ttl_seconds * interval '1 second'
    WHERE a.token = p_token AND a.principal = p_principal AND a.slot_kind = 'turn'
      AND a.background = p_background;
  renewed := FOUND;

  SELECT count(*)::integer,
    (count(*) FILTER (WHERE a.principal = p_principal))::integer,
    (count(*) FILTER (WHERE a.principal = p_principal AND a.background))::integer,
    extract(epoch FROM min(a.expires_at) FILTER (WHERE a.principal = p_principal))::float8,
    extract(epoch FROM min(a.expires_at))::float8
  INTO active, own, own_background, own_slot_frees_at, any_slot_frees_at
  FROM chat_admissions a WHERE a.expires_at > v_now;
  db_now := extract(epoch FROM v_now)::float8;

  IF renewed THEN
    admitted := true;
  ELSIF EXISTS (SELECT 1 FROM chat_admissions a WHERE a.token = p_token) THEN
    admitted := false;
  ELSE
    admitted := coalesce(own < p_concurrency AND active < p_global_concurrency
      AND (NOT p_background OR own_background < p_background_concurrency), false);
    IF admitted THEN
      INSERT INTO chat_admissions (token, principal, expires_at, slot_kind, background)
      VALUES (p_token, p_principal, v_now + p_ttl_seconds * interval '1 second', 'turn', p_background);
    END IF;
  END IF;
  RETURN NEXT;
END $$;

-- 041's report, unchanged for kinds 1-3, with active and due runs also counted by runtime version, so
-- a drain can show when each kind reaches zero. dispatch.due stays what the legacy sweep claims. A
-- turn that waits for capacity is frozen but not waiting on its owner, and is due at next_wake_at.
CREATE OR REPLACE FUNCTION chat_task_drain_report(p_self_contract integer)
RETURNS jsonb LANGUAGE sql STABLE AS $$
WITH active AS MATERIALIZED (
  SELECT id, status, required_contract, frozen_at, next_wake_at, recover_at, delivery_until, lease_until,
    lease_generation, workflow_id IS NOT NULL AS bound, runtime_version, goal_version,
    work_json->>'next' AS next_step, (work_json->>'batch')::integer AS batch
  FROM chat_runs WHERE completed_at IS NULL
), due AS (
  SELECT runtime_version FROM active
  WHERE status <> 'queued'
    AND CASE WHEN runtime_version >= 4
      THEN CASE status WHEN 'needs_input' THEN frozen_at <= now() - interval '24 hours'
        WHEN 'waiting' THEN next_wake_at <= now() ELSE true END
      ELSE frozen_at IS NULL OR frozen_at <= now() - interval '24 hours' END
    AND recover_at <= now()
    AND (delivery_until IS NULL OR delivery_until <= now())
    AND (lease_until IS NULL OR lease_until <= now())
), actions AS MATERIALIZED (
  SELECT a.run_id, a.id, a.tool, a.effect, a.state, a.approved IS TRUE AS approved, a.batch,
    a.goal_version, a.receipt_json->>'status' = 'running' AS running,
    jsonb_typeof(a.receipt_json) = 'object' AND a.receipt_json ? 'handle' AS submitted
  FROM chat_run_actions a JOIN active r ON r.id = a.run_id
), attempts AS MATERIALIZED (
  SELECT t.run_id, t.generation, t.action_id, t.operation, t.started_at,
    coalesce(t.worker_contract, 0) AS contract, t.worker_deployment AS deployment,
    t.outcome IS NULL AS open,
    t.generation = r.lease_generation AND r.bound AS bound,
    t.generation = r.lease_generation AND t.outcome IS NULL
      AND coalesce(r.lease_until > now(), false) AS live
  FROM chat_run_attempts t JOIN active r ON r.id = t.run_id
), effect_claims AS (
  -- Each action's latest attempt, which an executing effect is attributed to.
  SELECT DISTINCT ON (t.run_id, t.action_id) t.run_id, t.action_id, t.contract, t.deployment, t.live
  FROM attempts t WHERE t.action_id IS NOT NULL
  ORDER BY t.run_id, t.action_id, t.generation DESC
), executing AS (
  SELECT c.contract, c.deployment, count(*) AS n
  FROM effect_claims c JOIN actions a ON a.run_id = c.run_id AND a.id = c.action_id
  WHERE c.live AND a.effect IN ('local','external') AND a.state = 'executing'
  GROUP BY c.contract, c.deployment
), workers AS (
  SELECT t.contract, t.deployment, max(t.started_at) AS last_claim,
    count(*) FILTER (WHERE t.open) AS open_attempts,
    count(*) FILTER (WHERE t.live) AS live_leases,
    count(*) FILTER (WHERE t.bound) AS bound_runs,
    chat_task_worker_allowed(t.contract, t.deployment) AS allowed,
    chat_task_worker_fenced(t.contract, t.deployment) AS fenced
  FROM attempts t GROUP BY t.contract, t.deployment
), outstanding AS (
  SELECT id FROM active WHERE required_contract > p_self_contract
  UNION
  SELECT run_id FROM attempts WHERE live AND NOT chat_task_worker_allowed(contract, deployment)
  UNION
  SELECT run_id FROM actions
  WHERE effect IN ('local','external') AND state IN ('executing','unknown')
)
SELECT jsonb_build_object(
  'controls', (
    SELECT jsonb_build_object(
      'startsOpen', c.starts_open,
      'turnStartsOpen', c.turn_starts_open,
      'minWorkerContract', c.min_worker_contract,
      'drainingDeployments', to_jsonb(c.draining_deployments),
      'fencedDeployments', to_jsonb(c.fenced_deployments),
      'note', c.note,
      'updatedAt', c.updated_at)
    FROM chat_task_controls c),
  'runs', (
    SELECT jsonb_build_object(
      'active', count(*),
      'byStatus', (
        SELECT coalesce(jsonb_object_agg(status, n), '{}'::jsonb)
        FROM (SELECT status, count(*) AS n FROM active GROUP BY status) s),
      'queued', count(*) FILTER (WHERE status = 'queued'),
      'stopping', count(*) FILTER (WHERE status = 'stopping'),
      'waitingOnOwner', count(*) FILTER (WHERE status IN ('paused','needs_input')),
      'byRequiredContract', (
        SELECT coalesce(jsonb_object_agg(required_contract::text, n), '{}'::jsonb)
        FROM (SELECT required_contract, count(*) AS n FROM active GROUP BY required_contract) s),
      'byRuntimeVersion', (
        SELECT coalesce(jsonb_object_agg(runtime_version::text, n), '{}'::jsonb)
        FROM (SELECT runtime_version, count(*) AS n FROM active GROUP BY runtime_version) s),
      'parked', count(*) FILTER (WHERE required_contract > p_self_contract))
    FROM active),
  'effects', (
    SELECT jsonb_build_object(
      'executing', count(*) FILTER (WHERE state = 'executing'),
      'unknown', count(*) FILTER (WHERE state = 'unknown'),
      'approvedPending', count(*) FILTER (WHERE state = 'pending' AND approved),
      'proposed', count(*) FILTER (WHERE state = 'proposed'))
    FROM actions WHERE effect IN ('local','external')),
  'jobs', (
    SELECT jsonb_build_object(
      'synchronous', count(*) FILTER (WHERE NOT submitted),
      'submitted', count(*) FILTER (WHERE submitted))
    FROM actions WHERE tool IN ('run_code','run_tests') AND running),
  -- Runs that code from before parallel reads cannot fold, and runs with a read group in flight.
  'readGroupsUnfolded', (
    SELECT count(*) FROM active r WHERE r.runtime_version = 1 AND (
      (r.next_step = 'act'
        AND EXISTS (SELECT 1 FROM actions a WHERE a.run_id = r.id AND a.batch = r.batch
          AND a.goal_version = r.goal_version AND a.effect IN ('read','draft')
          AND a.state IN ('succeeded','failed'))
        AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.run_id = r.id AND a.batch = r.batch
          AND a.goal_version = r.goal_version
          AND a.state IN ('pending','executing','proposed','unknown')))
      OR EXISTS (SELECT 1 FROM attempts t WHERE t.run_id = r.id AND t.action_id IS NULL
        AND t.operation = 'read' AND t.open))),
  'delegationsOpen', (
    SELECT count(*) FROM actions
    WHERE tool = 'delegate_research' AND state IN ('pending','executing')),
  'sandboxCleanup', (
    SELECT jsonb_build_object('pending', count(*), 'overdue', count(*) FILTER (WHERE due_at <= now()))
    FROM chat_sandbox_cleanup),
  'dispatch', (
    SELECT jsonb_build_object(
      'starting', count(*) FILTER (WHERE delivery_until > now()),
      'due', (SELECT count(*) FROM due WHERE runtime_version IN (1,2,3)),
      'dueByRuntimeVersion', (
        SELECT coalesce(jsonb_object_agg(runtime_version::text, n), '{}'::jsonb)
        FROM (SELECT runtime_version, count(*) AS n FROM due GROUP BY runtime_version) s))
    FROM active),
  'workers', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
        'contract', w.contract,
        'deployment', w.deployment,
        'lastClaimAt', w.last_claim,
        'allowed', w.allowed,
        'hardFenced', w.fenced,
        'openAttempts', w.open_attempts,
        'liveLeases', w.live_leases,
        'boundRunsLastAdvanced', w.bound_runs,
        'executingEffects', coalesce(e.n, 0),
        'readyToRetire', NOT w.allowed AND w.live_leases = 0 AND w.bound_runs = 0
          AND coalesce(e.n, 0) = 0)
      ORDER BY w.contract, w.deployment NULLS FIRST), '[]'::jsonb)
    FROM workers w
    LEFT JOIN executing e ON e.contract = w.contract
      AND e.deployment IS NOT DISTINCT FROM w.deployment),
  'outstandingRunIds', (
    SELECT coalesce(jsonb_agg(id ORDER BY id), '[]'::jsonb)
    FROM (SELECT id FROM outstanding ORDER BY id LIMIT 20) o)
)
$$;
