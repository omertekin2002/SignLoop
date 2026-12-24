-- What is known about a file version that a reply made, beside its row in chat_files, which never
-- changes: the version it was changed from, where it came from, and whether it passed its check once
-- the reply ended. Deleting the version, or its chat, deletes this too.
CREATE TABLE chat_shared_files (
  id uuid PRIMARY KEY REFERENCES chat_files(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  run_id uuid REFERENCES chat_runs(id) ON DELETE SET NULL,
  -- Its path in the workspace. Null for a file the server wrote itself (create_file).
  path text CHECK (path IS NULL OR chat_workspace_path_ok(path)),
  base_revision integer CHECK (base_revision > 0),
  private boolean NOT NULL,
  -- It opens as a page or picture that could hold code, so it is never called checked.
  active boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','checked','unchecked','untrusted')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chat_shared_files_thread ON chat_shared_files(thread_id);
CREATE INDEX chat_shared_files_run ON chat_shared_files(run_id) WHERE run_id IS NOT NULL;
