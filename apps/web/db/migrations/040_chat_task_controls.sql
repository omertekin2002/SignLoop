-- Operator controls every deployment obeys because the database enforces them: a switch that stops
-- new task starts without touching work in flight, a worker fence that refuses new operations to
-- older, drained or retired code, and, per run, the oldest worker contract that may still advance it.
-- Code built before this migration sets no worker identity and counts as contract 0, no deployment.
-- The defaults change nothing until an operator acts. Operational only: never exported or shown.
CREATE TABLE chat_task_controls (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  starts_open boolean NOT NULL DEFAULT true,
  min_worker_contract integer NOT NULL DEFAULT 0
    CHECK (min_worker_contract BETWEEN 0 AND 1000000),
  draining_deployments text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(draining_deployments) <= 32),
  fenced_deployments text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(fenced_deployments) <= 32),
  note text CHECK (char_length(note) <= 500),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO chat_task_controls DEFAULT VALUES;

-- The worker that claimed each operation. NULL: code from before this migration.
ALTER TABLE chat_run_attempts
  ADD COLUMN worker_contract integer CHECK (worker_contract BETWEEN 0 AND 1000000),
  ADD COLUMN worker_deployment text CHECK (worker_deployment ~ '^[A-Za-z0-9_.:-]{1,128}$');

-- Raised, never lowered, by code that stores run state older workers would mishandle.
ALTER TABLE chat_runs
  ADD COLUMN required_contract integer NOT NULL DEFAULT 0
    CHECK (required_contract BETWEEN 0 AND 1000000);
CREATE FUNCTION keep_chat_run_contract() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.required_contract := greatest(NEW.required_contract, OLD.required_contract);
  RETURN NEW;
END $$;
CREATE TRIGGER keep_chat_run_contract BEFORE UPDATE OF required_contract ON chat_runs
  FOR EACH ROW EXECUTE FUNCTION keep_chat_run_contract();

-- Without the controls row every worker is refused and counted as fenced.
CREATE FUNCTION chat_task_worker_allowed(p_contract integer, p_deployment text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce((
    SELECT coalesce(p_contract, 0) >= c.min_worker_contract
      AND NOT (coalesce(p_deployment, '') = ANY (c.draining_deployments || c.fenced_deployments))
    FROM chat_task_controls c), false)
$$;
CREATE FUNCTION chat_task_worker_fenced(p_contract integer, p_deployment text)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT coalesce((
    SELECT coalesce(p_contract, 0) < c.min_worker_contract
      OR coalesce(p_deployment, '') = ANY (c.fenced_deployments)
    FROM chat_task_controls c), true)
$$;

-- Every operation is claimed by inserting its attempt (claimOperation), so this is the one gate. The
-- share lock orders a claim against a controls change: a claim that passed here before the change
-- commits first, and release_chat_task_workers then ends its lease. The claim already holds the
-- run's row lock, so its required contract cannot change under it. A transaction-local setting
-- reads as an empty string in later transactions of a pooled session, hence nullif.
CREATE FUNCTION fence_chat_task_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_required integer;
BEGIN
  NEW.worker_contract := nullif(current_setting('signloop.task_contract', true), '')::integer;
  NEW.worker_deployment := nullif(current_setting('signloop.task_deployment', true), '');
  PERFORM 1 FROM chat_task_controls FOR SHARE;
  SELECT required_contract INTO v_required FROM chat_runs WHERE id = NEW.run_id;
  IF NOT chat_task_worker_allowed(NEW.worker_contract, NEW.worker_deployment)
     OR coalesce(NEW.worker_contract, 0) < coalesce(v_required, 0) THEN
    RAISE EXCEPTION 'chat task worker refused'
      USING ERRCODE = '55000', CONSTRAINT = 'chat_task_worker_fence';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fence_chat_task_attempt BEFORE INSERT ON chat_run_attempts
  FOR EACH ROW EXECUTE FUNCTION fence_chat_task_attempt();

-- New starts insert a run: acceptance, a queued follow-up and escalation. Promoting an accepted
-- follow-up is an UPDATE and continues, as do work in flight, Stop, commands and recovery.
CREATE FUNCTION refuse_closed_chat_task_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_open boolean;
BEGIN
  SELECT starts_open INTO v_open FROM chat_task_controls FOR SHARE;
  IF v_open IS NOT TRUE THEN
    RAISE EXCEPTION 'chat task starts closed'
      USING ERRCODE = '55000', CONSTRAINT = 'chat_task_starts_closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER refuse_closed_chat_task_start BEFORE INSERT ON chat_runs
  FOR EACH ROW EXECUTE FUNCTION refuse_closed_chat_task_start();

-- Change the controls. NULL keeps a value. p_drain adds to draining unless already fenced; p_fence
-- adds to fenced and removes from draining; p_restore removes from both. Arrays stay sorted and
-- free of duplicates. Run release_chat_task_workers() as its own statement afterwards.
CREATE FUNCTION set_chat_task_controls(
  p_starts_open boolean DEFAULT NULL,
  p_min_worker_contract integer DEFAULT NULL,
  p_drain text DEFAULT NULL,
  p_fence text DEFAULT NULL,
  p_restore text DEFAULT NULL,
  p_note text DEFAULT NULL
) RETURNS chat_task_controls LANGUAGE plpgsql AS $$
DECLARE
  v_deployment text;
  v_controls chat_task_controls;
BEGIN
  FOREACH v_deployment IN ARRAY ARRAY[p_drain, p_fence, p_restore] LOOP
    IF v_deployment IS NOT NULL AND v_deployment !~ '^[A-Za-z0-9_.:-]{1,128}$' THEN
      RAISE EXCEPTION 'Invalid deployment identifier.' USING ERRCODE = 'invalid_parameter_value';
    END IF;
  END LOOP;
  IF p_min_worker_contract NOT BETWEEN 0 AND 1000000 THEN
    RAISE EXCEPTION 'Invalid worker contract.' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  INSERT INTO chat_task_controls DEFAULT VALUES ON CONFLICT DO NOTHING;
  UPDATE chat_task_controls c SET
    starts_open = coalesce(p_starts_open, c.starts_open),
    min_worker_contract = coalesce(p_min_worker_contract, c.min_worker_contract),
    draining_deployments = ARRAY(
      SELECT DISTINCT d FROM unnest(array_append(c.draining_deployments, p_drain)) AS d
      WHERE d IS NOT NULL AND d IS DISTINCT FROM p_restore AND d IS DISTINCT FROM p_fence
        AND NOT (d = ANY (c.fenced_deployments))
      ORDER BY d),
    fenced_deployments = ARRAY(
      SELECT DISTINCT d FROM unnest(array_append(c.fenced_deployments, p_fence)) AS d
      WHERE d IS NOT NULL AND d IS DISTINCT FROM p_restore
      ORDER BY d),
    note = coalesce(p_note, c.note),
    updated_at = clock_timestamp()
  RETURNING * INTO v_controls;
  RETURN v_controls;
END $$;

-- Run as its own statement after a change commits, so it never holds the controls row while it waits
-- for a run row; idempotent. (1) Ends the lease of every open attempt a hard-fenced worker claimed:
-- its late commits fail, and the next allowed claim retires the attempt as uncertain. lease_until
-- moves to now and slot_token stays set, so the next claim reuses the slot. (2) For every active,
-- unleased run whose latest attempt a refused worker claimed and that is still bound to a scheduler,
-- rotates the dispatch key and makes the run due, so recovery restarts it on an allowed deployment
-- and the old Workflow run finds nothing at its next step. An owner wait stays frozen.
CREATE FUNCTION release_chat_task_workers()
RETURNS TABLE (leases_ended integer, schedulers_released integer) LANGUAGE plpgsql AS $$
BEGIN
  WITH ended AS (
    UPDATE chat_runs r SET lease_until = clock_timestamp()
    FROM chat_run_attempts a
    WHERE a.run_id = r.id AND a.generation = r.lease_generation AND a.outcome IS NULL
      AND r.completed_at IS NULL AND r.lease_until > clock_timestamp()
      AND chat_task_worker_fenced(a.worker_contract, a.worker_deployment)
    RETURNING r.id)
  SELECT count(*)::integer INTO leases_ended FROM ended;
  WITH released AS (
    UPDATE chat_runs r SET dispatch_key = gen_random_uuid(), workflow_id = NULL,
      delivery_until = NULL, recover_at = clock_timestamp()
    FROM chat_run_attempts a
    WHERE a.run_id = r.id AND a.generation = r.lease_generation
      AND r.completed_at IS NULL AND r.status <> 'queued' AND r.workflow_id IS NOT NULL
      AND (r.lease_until IS NULL OR r.lease_until <= clock_timestamp())
      AND NOT chat_task_worker_allowed(a.worker_contract, a.worker_deployment)
    RETURNING r.id)
  SELECT count(*)::integer INTO schedulers_released FROM released;
  RETURN NEXT;
END $$;

-- Production keeps development machines, which claim as 'local', out of task work. Writes only
-- when 'local' is missing, and says whether it wrote.
CREATE FUNCTION fence_local_workers() RETURNS boolean LANGUAGE sql AS $$
  WITH changed AS (
    UPDATE chat_task_controls
    SET fenced_deployments = ARRAY(
          SELECT DISTINCT d FROM unnest(array_append(fenced_deployments, 'local')) AS d ORDER BY d),
        draining_deployments = array_remove(draining_deployments, 'local'),
        updated_at = clock_timestamp()
    WHERE NOT ('local' = ANY (fenced_deployments))
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM changed)
$$;
