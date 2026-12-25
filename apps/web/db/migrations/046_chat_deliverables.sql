-- Larger and more kinds of shared files. Everything stored so far stays valid, and rows written by
-- the deployed code keep their limits: 4 MiB inline, text for every document.

ALTER TABLE chat_file_objects
  DROP CONSTRAINT chat_file_objects_size_bytes_check,
  ADD CONSTRAINT chat_file_objects_size_bytes_check CHECK (size_bytes BETWEEN 1 AND 67108864),
  ADD COLUMN backend text NOT NULL DEFAULT 'blob' CHECK (backend IN ('blob','r2'));

ALTER TABLE chat_files
  DROP CONSTRAINT chat_files_media_type_check,
  ADD CONSTRAINT chat_files_media_type_check CHECK (media_type IN (
    'application/pdf','text/plain','text/markdown','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png','image/jpeg','image/webp','text/x-python','text/javascript','text/csv',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/json','application/xml','text/xml','text/html','image/svg+xml','application/zip')),
  -- An image may be a stored object too, so it can have versions.
  DROP CONSTRAINT chat_files_storage,
  ADD CONSTRAINT chat_files_storage CHECK (
    (file_data IS NOT NULL AND object_digest IS NULL AND object_size IS NULL)
    OR (file_data IS NULL AND object_digest IS NOT NULL AND object_size IS NOT NULL)),
  -- A stored object, a presentation and an archive may have no extracted text.
  DROP CONSTRAINT chat_files_content_check,
  ADD CONSTRAINT chat_files_content_check CHECK (
    (media_type LIKE 'image/%' AND text_content = ''
      AND (file_data IS NULL OR octet_length(file_data) <= 393216))
    OR (media_type NOT LIKE 'image/%' AND char_length(text_content) <= 200000
      AND (text_content <> '' OR object_digest IS NOT NULL OR media_type IN (
        'application/vnd.openxmlformats-officedocument.presentationml.presentation','application/zip'))));

-- A workspace file can keep an object alive after the drafts and downloads that named it are gone.
CREATE OR REPLACE FUNCTION release_chat_file_object() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.object_digest IS NOT NULL THEN
    DELETE FROM chat_file_objects WHERE version_id=OLD.id
      AND NOT EXISTS (SELECT 1 FROM chat_run_files WHERE id=OLD.id)
      AND NOT EXISTS (SELECT 1 FROM chat_files WHERE id=OLD.id)
      AND NOT EXISTS (SELECT 1 FROM chat_workspace_files WHERE object_id=OLD.id);
  END IF;
  RETURN OLD;
END $$;
CREATE FUNCTION release_chat_workspace_object() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM chat_file_objects WHERE version_id=OLD.object_id
    AND NOT EXISTS (SELECT 1 FROM chat_run_files WHERE id=OLD.object_id)
    AND NOT EXISTS (SELECT 1 FROM chat_files WHERE id=OLD.object_id)
    AND NOT EXISTS (SELECT 1 FROM chat_workspace_files WHERE object_id=OLD.object_id);
  RETURN NULL;
END $$;
CREATE TRIGGER release_workspace_object AFTER DELETE ON chat_workspace_files
  FOR EACH ROW WHEN (OLD.object_id IS NOT NULL) EXECUTE FUNCTION release_chat_workspace_object();
CREATE TRIGGER clear_workspace_object AFTER UPDATE OF object_id ON chat_workspace_files
  FOR EACH ROW WHEN (OLD.object_id IS NOT NULL AND OLD.object_id IS DISTINCT FROM NEW.object_id)
  EXECUTE FUNCTION release_chat_workspace_object();

-- Rendered previews of one file version. A cache: never exported. The foreign key deletes them with
-- the file and refuses a render that finishes after it is gone.
CREATE TABLE chat_artifact_previews (
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  file_id uuid NOT NULL,
  revision integer NOT NULL,
  renderer_version text NOT NULL CHECK (char_length(renderer_version) BETWEEN 1 AND 80),
  kind text NOT NULL CHECK (char_length(kind) BETWEEN 1 AND 40),
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 4194304),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (thread_id, file_id, revision, renderer_version, kind),
  FOREIGN KEY (thread_id, file_id, revision)
    REFERENCES chat_files(thread_id, file_id, revision) ON DELETE CASCADE
);
CREATE INDEX chat_artifact_previews_created ON chat_artifact_previews(created_at);

-- A server upload's cleanup intent, bound to the saved thread it was issued for, as direct_uploads
-- binds one to a contract or project. Finalizing or sweeping the intent deletes the binding, so it
-- works once; deleting the thread keeps the intent, so the outbox still removes the object.
CREATE TABLE chat_thread_uploads (
  storage_deletion_id uuid PRIMARY KEY REFERENCES storage_deletions(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chat_thread_uploads_thread ON chat_thread_uploads(thread_id);
