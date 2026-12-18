-- 037_task_faults.sql
-- Unexpected worker failures in a row within one dispatch generation (fault_key is the
-- dispatch key they were counted under). Every saved step resets the count; the fourth in a
-- row ends the task as Failed. Operational only: never exported or shown.
ALTER TABLE chat_runs
  ADD COLUMN fault_count smallint NOT NULL DEFAULT 0 CHECK (fault_count BETWEEN 0 AND 1000),
  ADD COLUMN fault_key uuid;
