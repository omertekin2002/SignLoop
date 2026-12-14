-- The download UUID remains an immutable version. A family spans follow-up turns.
-- Already published task downloads keep their original family and revision.
ALTER TABLE chat_files ADD COLUMN file_id uuid, ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0);
UPDATE chat_files f SET file_id=a.file_id, revision=a.revision
  FROM chat_run_files a JOIN chat_runs r ON r.id=a.run_id WHERE a.id=f.id AND r.thread_id=f.thread_id;
UPDATE chat_files SET file_id=id WHERE file_id IS NULL;
ALTER TABLE chat_files ALTER COLUMN file_id SET NOT NULL,
  ADD CONSTRAINT chat_files_version UNIQUE(thread_id,file_id,revision);
CREATE FUNCTION default_chat_file_family() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.file_id := coalesce(NEW.file_id,NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER chat_file_family BEFORE INSERT ON chat_files
  FOR EACH ROW EXECUTE FUNCTION default_chat_file_family();

-- A draft and the owner's download can reference the same immutable object.
-- This row owns cleanup so a chat cascade produces just one deletion per object.
CREATE TABLE chat_file_objects (
  version_id uuid PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  storage_key text UNIQUE NOT NULL CHECK (length(storage_key) BETWEEN 1 AND 2048),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 4194304),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
  UNIQUE(version_id,size_bytes,digest)
);
CREATE INDEX chat_file_objects_thread ON chat_file_objects(thread_id);
CREATE TRIGGER chat_object_cleanup AFTER DELETE ON chat_file_objects
  FOR EACH ROW EXECUTE FUNCTION enqueue_deleted_object();

ALTER TABLE chat_files
  ALTER COLUMN file_data DROP NOT NULL,
  ADD COLUMN object_digest text, ADD COLUMN object_size integer,
  ADD CONSTRAINT chat_files_storage CHECK (
    (file_data IS NOT NULL AND object_digest IS NULL AND object_size IS NULL)
    OR (file_data IS NULL AND object_digest IS NOT NULL AND object_size IS NOT NULL AND media_type NOT LIKE 'image/%')),
  ADD FOREIGN KEY (id,object_size,object_digest) REFERENCES chat_file_objects(version_id,size_bytes,digest)
    DEFERRABLE INITIALLY DEFERRED,
  DROP CONSTRAINT chat_files_media_type_check,
  ADD CONSTRAINT chat_files_media_type_check CHECK (media_type IN
    ('application/pdf','text/plain','text/markdown','application/vnd.openxmlformats-officedocument.wordprocessingml.document','image/png','image/jpeg','image/webp'));
ALTER TABLE chat_files
  ADD COLUMN size_bytes integer GENERATED ALWAYS AS (coalesce(octet_length(file_data),object_size)) STORED,
  ADD COLUMN digest text GENERATED ALWAYS AS (coalesce(encode(sha256(file_data),'hex'),object_digest)) STORED;

ALTER TABLE chat_run_files
  ALTER COLUMN file_data DROP NOT NULL,
  ADD COLUMN base_version uuid,
  ADD COLUMN object_digest text, ADD COLUMN object_size integer,
  ADD CONSTRAINT chat_run_files_storage CHECK (
    (file_data IS NOT NULL AND object_digest IS NULL AND object_size IS NULL)
    OR (file_data IS NULL AND object_digest IS NOT NULL AND object_size IS NOT NULL)),
  ADD FOREIGN KEY (id,object_size,object_digest) REFERENCES chat_file_objects(version_id,size_bytes,digest)
    DEFERRABLE INITIALLY DEFERRED,
  DROP COLUMN digest,
  DROP CONSTRAINT chat_run_files_media_type_check,
  ADD CONSTRAINT chat_run_files_media_type_check CHECK (media_type IN
    ('application/pdf','text/plain','text/markdown','application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
ALTER TABLE chat_run_files
  ADD COLUMN size_bytes integer GENERATED ALWAYS AS (coalesce(octet_length(file_data),object_size)) STORED,
  ADD COLUMN digest text GENERATED ALWAYS AS (coalesce(encode(sha256(file_data),'hex'),object_digest)) STORED;

CREATE FUNCTION release_chat_file_object() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.object_digest IS NOT NULL THEN
    DELETE FROM chat_file_objects WHERE version_id=OLD.id
      AND NOT EXISTS (SELECT 1 FROM chat_run_files WHERE id=OLD.id)
      AND NOT EXISTS (SELECT 1 FROM chat_files WHERE id=OLD.id);
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER release_chat_object AFTER DELETE ON chat_files
  FOR EACH ROW EXECUTE FUNCTION release_chat_file_object();
CREATE TRIGGER release_draft_object AFTER DELETE ON chat_run_files
  FOR EACH ROW EXECUTE FUNCTION release_chat_file_object();

CREATE FUNCTION immutable_chat_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Chat versions are immutable' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER immutable_chat_download BEFORE UPDATE ON chat_files
  FOR EACH ROW EXECUTE FUNCTION immutable_chat_version();
CREATE TRIGGER immutable_chat_draft BEFORE UPDATE ON chat_run_files
  FOR EACH ROW EXECUTE FUNCTION immutable_chat_version();
CREATE TRIGGER immutable_chat_object BEFORE UPDATE ON chat_file_objects
  FOR EACH ROW EXECUTE FUNCTION immutable_chat_version();
