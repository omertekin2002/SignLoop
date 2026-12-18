-- What an operator retiring a deployment needs to know, across every owner, as counts, worker
-- identities and opaque run IDs only: never a task's text, an owner, an action's input or result,
-- or a receipt's content. Every scan is limited to active runs and their attempts and actions.
-- p_self_contract is the serving worker's contract; active runs that need a newer one are parked.
-- A worker is ready to retire once it is refused, holds no live lease, is the last to have advanced
-- no run still bound to a scheduler, and runs no effect. Open attempts whose lease has ended do not
-- count: the next allowed claim retires them, and an effect left unknown is read back by any
-- allowed worker. Attempts claimed before migration 040 report as contract 0, deployment null.
CREATE FUNCTION chat_task_drain_report(p_self_contract integer)
RETURNS jsonb LANGUAGE sql STABLE AS $$
WITH active AS MATERIALIZED (
  SELECT id, status, required_contract, frozen_at, recover_at, delivery_until, lease_until,
    lease_generation, workflow_id IS NOT NULL AS bound, runtime_version, goal_version,
    work_json->>'next' AS next_step, (work_json->>'batch')::integer AS batch
  FROM chat_runs WHERE completed_at IS NULL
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
      'waitingOnOwner', count(*) FILTER (WHERE frozen_at IS NOT NULL),
      'byRequiredContract', (
        SELECT coalesce(jsonb_object_agg(required_contract::text, n), '{}'::jsonb)
        FROM (SELECT required_contract, count(*) AS n FROM active GROUP BY required_contract) s),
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
      'due', count(*) FILTER (WHERE status <> 'queued' AND runtime_version IN (1,2,3)
        AND (frozen_at IS NULL OR frozen_at <= now() - interval '24 hours')
        AND recover_at <= now()
        AND (delivery_until IS NULL OR delivery_until <= now())
        AND (lease_until IS NULL OR lease_until <= now())))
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
