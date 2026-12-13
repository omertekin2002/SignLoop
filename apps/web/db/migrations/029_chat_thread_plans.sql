-- A saved chat's working checklist, written by the chat agent's update_plan tool and replayed to it
-- every turn. It lives on the thread, so deleting the thread or the account deletes it. Nullable
-- columns only, so this applies ahead of the code that uses them.
ALTER TABLE chat_threads
  ADD COLUMN plan_json jsonb
    CHECK (
      plan_json IS NULL
      OR (
        jsonb_typeof(plan_json) = 'object'
        AND jsonb_typeof(plan_json->'items') = 'array'
        AND octet_length(plan_json::text) <= 16384
      )
    ),
  ADD COLUMN plan_updated_at timestamptz,
  ADD CONSTRAINT chat_threads_plan_update_check
    CHECK ((plan_json IS NULL) = (plan_updated_at IS NULL));
