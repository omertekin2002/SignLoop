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

-- Migration 046 keyed a preview by its file and revision. A revision number can be given again once a
-- deleted contract has taken the newest version with it, and a drawing that finishes late would then
-- stand for another file. The id of a version is never given twice. It is a cache, so nothing is moved.
DROP TABLE chat_artifact_previews;
CREATE TABLE chat_artifact_previews (
  version_id uuid NOT NULL REFERENCES chat_files(id) ON DELETE CASCADE,
  renderer_version text NOT NULL CHECK (char_length(renderer_version) BETWEEN 1 AND 80),
  kind text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 40),
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 4194304),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (version_id, renderer_version, kind)
);
CREATE INDEX chat_artifact_previews_created ON chat_artifact_previews(created_at);

-- Room taken in Vercel Blob for one attempt to upload a shared file. It counts towards the month and the
-- store before the upload starts. A host that takes over uses an object that is there already, and
-- otherwise writes to a key of its own, because the first write may still arrive. The row goes with its
-- clean-up intent: when the file is bound, or once the object has been deleted.
CREATE TABLE chat_file_uploads (
  storage_deletion_id uuid PRIMARY KEY REFERENCES storage_deletions(id) ON DELETE CASCADE,
  version_id uuid NOT NULL,
  storage_key text NOT NULL,
  -- What the store calls the object, once all of it is there.
  object_key text,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chat_file_uploads_version ON chat_file_uploads(version_id);

-- Commands that changed a chat's queue, and messages that have left it, so that a repeated request does
-- nothing again. They belong to the chat: its turns can be deleted with a contract.
CREATE TABLE chat_queue_commands (
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  command_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (thread_id, command_id)
);
