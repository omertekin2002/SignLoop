-- Signatures and authorization are private server data. The owner sees
-- a projection of the exact operation, the decision and a receipt.
ALTER TABLE chat_runs ADD COLUMN focus_json jsonb
  CHECK (focus_json IS NULL OR (runtime_version >= 2 AND jsonb_typeof(focus_json) = 'object'
    AND focus_json->>'contractId' = input_json->>'focusContractId'));
CREATE INDEX chat_runs_contract ON chat_runs ((focus_json->>'contractId'))
  WHERE focus_json IS NOT NULL;

ALTER TABLE chat_run_actions
  ADD COLUMN approval_json jsonb,
  ADD COLUMN approved boolean,
  ADD COLUMN decided_at timestamptz,
  ADD CONSTRAINT task_approval_effect CHECK (
    (approval_json IS NULL AND approved IS NULL AND decided_at IS NULL)
    OR (approval_json IS NOT NULL AND effect IN ('local','external')
      AND jsonb_typeof(approval_json) = 'object'
      AND octet_length(approval_json::text) <= 32768
      AND (approved IS NULL) = (decided_at IS NULL)
      AND (state IN ('proposed','obsolete') OR approved IS NOT NULL)
      AND (approved IS DISTINCT FROM false OR state = 'denied'))
  );
CREATE UNIQUE INDEX chat_run_approval_id ON chat_run_actions(run_id, (approval_json->>'approvalId'))
  WHERE approval_json IS NOT NULL;
