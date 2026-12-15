-- A connection id on a task pins one particular consent, even if the owner
-- later connects the same Google account. Keep historical evidence on removal.
-- The task also stores the exact window and the sorted guests the owner chose
-- in the composer: none for availability, 1 to 5 for a draft or invitation.
ALTER TABLE chat_runs ADD CONSTRAINT chat_runs_calendar_scope CHECK (
  (runtime_version <> 3 AND NOT (input_json ? 'calendar')) OR
  (runtime_version = 3 AND focus_json IS NULL AND (input_json ? 'calendar')
   AND jsonb_typeof(input_json->'calendar')='object'
   AND coalesce(input_json#>>'{calendar,mode}','') IN ('availability','draft','invite')
   AND coalesce(input_json#>>'{calendar,account,id}','') ~ '^[0-9a-f-]{36}$'
   AND coalesce(jsonb_typeof(input_json#>'{calendar,window}'),'')='object'
   AND CASE
     WHEN coalesce(jsonb_typeof(input_json#>'{calendar,guests}'),'')<>'array' THEN false
     WHEN input_json#>>'{calendar,mode}'='availability'
       THEN jsonb_array_length(input_json#>'{calendar,guests}')=0
     ELSE jsonb_array_length(input_json#>'{calendar,guests}') BETWEEN 1 AND 5
   END
   AND NOT (input_json ?| ARRAY['compute','focusContractId'])
   AND input_json->'files'='[]'::jsonb)
);

-- A cancelled proposal can be replaced after an owner edit. Once a response
-- is denied or a write starts, this run cannot issue another invitation.
CREATE UNIQUE INDEX chat_run_one_calendar_invitation ON chat_run_actions(run_id)
  WHERE tool='send_invitation' AND state<>'obsolete';
ALTER TABLE chat_run_actions ADD CONSTRAINT chat_run_calendar_invitation CHECK (
  tool<>'send_invitation' OR (
    effect='external' AND approval_json IS NOT NULL AND
    coalesce(approval_json#>>'{preview,kind}','')='calendar' AND
    coalesce(approval_json#>>'{preview,operationId}','')=id::text AND
    (state NOT IN ('executing','succeeded','failed','unknown') OR approved IS TRUE)
  )
);
