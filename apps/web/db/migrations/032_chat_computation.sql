-- Scripts and tabular files use the same immutable owner and version chain.
ALTER TABLE chat_files DROP CONSTRAINT chat_files_media_type_check,
  ADD CONSTRAINT chat_files_media_type_check CHECK (media_type IN (
    'application/pdf','text/plain','text/markdown','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png','image/jpeg','image/webp','text/x-python','text/javascript','text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
ALTER TABLE chat_run_files DROP CONSTRAINT chat_run_files_media_type_check,
  ADD CONSTRAINT chat_run_files_media_type_check CHECK (media_type IN (
    'application/pdf','text/plain','text/markdown','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/x-python','text/javascript','text/csv','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));

-- The job and its immutable references, result and checks belong to the
-- existing action receipt. Only this independent cleanup intent may outlive
-- account deletion. It retains no file paths, user identity or job contents.
CREATE TABLE chat_sandbox_cleanup (
  name text PRIMARY KEY CHECK (name ~ '^sl-c-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  run_id uuid REFERENCES chat_runs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  due_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '90 seconds',
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);
CREATE INDEX chat_sandbox_due ON chat_sandbox_cleanup(due_at);
CREATE INDEX chat_sandbox_run ON chat_sandbox_cleanup(run_id);

CREATE FUNCTION expedite_deleted_sandbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.due_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER expedite_chat_sandbox BEFORE UPDATE OF run_id ON chat_sandbox_cleanup
  FOR EACH ROW WHEN (NEW.run_id IS NULL) EXECUTE FUNCTION expedite_deleted_sandbox();
