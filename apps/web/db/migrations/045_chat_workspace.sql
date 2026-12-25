-- One Python workspace per thread: its machine sessions, its cells and its files. No code writes
-- these tables yet.

-- Machine sessions. Operational: never exported.
CREATE TABLE chat_sandbox_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  generation integer NOT NULL CHECK (generation > 0),
  name text NOT NULL UNIQUE CHECK (name ~ '^sl-w-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  image text NOT NULL CHECK (image ~ '@sha256:[0-9a-f]{64}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('creating','attesting','ready','busy','stopping','gone','lost')),
  kernel_epoch integer NOT NULL DEFAULT 0,
  lease_generation bigint NOT NULL DEFAULT 0,
  lease_until timestamptz,
  private boolean NOT NULL DEFAULT false,
  synced_json jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(synced_json) <= 262144),
  cpu_ms bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz,
  stopped_at timestamptz,
  stop_reason text,
  UNIQUE (thread_id, generation),
  CHECK ((state = 'busy') = (lease_until IS NOT NULL))
);
CREATE UNIQUE INDEX chat_sandbox_one_live ON chat_sandbox_sessions(thread_id)
  WHERE state NOT IN ('gone','lost');

-- Every cell the model ran. Owner data. A step number counts within its turn, so the key that makes
-- a cell run once names the turn too. tool_call_id is only recorded: a retried model call can mint
-- a new one.
CREATE TABLE chat_python_cells (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  session_id uuid REFERENCES chat_sandbox_sessions(id) ON DELETE SET NULL,
  run_id uuid REFERENCES chat_runs(id) ON DELETE SET NULL,
  turn_id uuid NOT NULL,
  tool_call_id text NOT NULL CHECK (length(tool_call_id) <= 200),
  logical_step integer NOT NULL CHECK (logical_step > 0),
  cell_index integer NOT NULL CHECK (cell_index >= 0),
  input_digest text NOT NULL CHECK (input_digest ~ '^[0-9a-f]{64}$'),
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  seq integer NOT NULL CHECK (seq > 0),
  code text NOT NULL CHECK (octet_length(code) BETWEEN 1 AND 65536),
  description text CHECK (char_length(description) <= 120),
  status text NOT NULL CHECK (status IN ('pending','running','ok','error','timeout','interrupted',
    'restarted','unknown','refused','unavailable')),
  kernel_epoch integer,
  elapsed_ms integer,
  cpu_ms integer,
  peak_bytes bigint,
  stdout text CHECK (octet_length(stdout) <= 65536),
  stderr text CHECK (octet_length(stderr) <= 65536),
  result_text text CHECK (octet_length(result_text) <= 4096),
  error_json jsonb,
  displays_json jsonb,
  files_json jsonb,
  image text,
  receipt_digest text,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (thread_id, turn_id, logical_step, cell_index),
  UNIQUE (thread_id, seq)
);
CREATE INDEX chat_python_cells_session ON chat_python_cells(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX chat_python_cells_run ON chat_python_cells(run_id) WHERE run_id IS NOT NULL;

-- A path inside the workspace: relative, already normalized, and safe to join below its root.
-- Refuses empty, "." and ".." components, a leading or trailing slash, backslashes, control
-- characters, names that are not in Unicode's composed form (two spellings of one name) and names
-- longer than the filesystem's 255 bytes.
CREATE FUNCTION chat_workspace_path_ok(p_path text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT octet_length(p_path) BETWEEN 1 AND 1024
    AND p_path !~ '(^|/)[.]{0,2}(/|$)'
    AND p_path !~ E'[\\x01-\\x1f\\x7f\\\\]'
    AND p_path IS NFC NORMALIZED
    AND NOT EXISTS (SELECT 1 FROM unnest(string_to_array(p_path, '/')) AS part
      WHERE octet_length(part) > 255)
$$;

-- Every version of every workspace file. Owner data. The first folder says where a file came from,
-- and only the server writes the reserved ones, so a file made by code cannot pass for an upload,
-- a contract or a source.
CREATE TABLE chat_workspace_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  path text NOT NULL CHECK (chat_workspace_path_ok(path)),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 180),
  revision integer NOT NULL CHECK (revision > 0),
  origin text NOT NULL CHECK (origin IN ('upload','download','source','contract','sandbox','display','log')),
  chat_file_id uuid REFERENCES chat_files(id) ON DELETE SET NULL,
  object_id uuid REFERENCES chat_file_objects(version_id),
  cell_id uuid REFERENCES chat_python_cells(id) ON DELETE SET NULL,
  -- Not a foreign key: provenance has to outlive the contract, so its deletion can find the copies.
  source_contract_id uuid,
  source_revision text,
  media_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 0 AND 67108864),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  inline_data bytea CHECK (octet_length(inline_data) <= 65536),
  private boolean NOT NULL,
  display_ok boolean NOT NULL DEFAULT false,
  deleted boolean NOT NULL DEFAULT false,
  sync_state text NOT NULL DEFAULT 'stored' CHECK (sync_state IN ('stored','missing','unsynced')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (thread_id, path, revision),
  CONSTRAINT chat_workspace_files_content CHECK (
    num_nonnulls(chat_file_id, inline_data, object_id) <= 1),
  CONSTRAINT chat_workspace_files_root CHECK (CASE origin
    WHEN 'upload' THEN path LIKE 'uploads/%'
    WHEN 'contract' THEN path LIKE 'contracts/%'
    WHEN 'source' THEN path LIKE 'sources/%'
    WHEN 'download' THEN path LIKE 'sources/%'
    WHEN 'display' THEN path LIKE '.display/%'
    WHEN 'log' THEN path LIKE '.logs/%'
    ELSE lower(split_part(path, '/', 1)) NOT IN
      ('uploads','contracts','sources','scratch','.display','.logs') END)
);
CREATE INDEX chat_workspace_files_file ON chat_workspace_files(chat_file_id) WHERE chat_file_id IS NOT NULL;
CREATE INDEX chat_workspace_files_object ON chat_workspace_files(object_id) WHERE object_id IS NOT NULL;
CREATE INDEX chat_workspace_files_cell ON chat_workspace_files(cell_id) WHERE cell_id IS NOT NULL;
CREATE INDEX chat_workspace_files_contract ON chat_workspace_files(source_contract_id)
  WHERE source_contract_id IS NOT NULL;

-- A cell and a file may name only rows of their own thread, which foreign keys alone do not say. A
-- reference is checked when it is set or changed, so a cascade that clears one passes.
CREATE FUNCTION same_thread_workspace_refs() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW) - 'inline_data';
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) - 'inline_data' END;
  v_ref record;
  v_found boolean;
BEGIN
  FOR v_ref IN SELECT * FROM (VALUES
    ('session_id', 'chat_sandbox_sessions', 'id'), ('run_id', 'chat_runs', 'id'),
    ('cell_id', 'chat_python_cells', 'id'), ('chat_file_id', 'chat_files', 'id'),
    ('object_id', 'chat_file_objects', 'version_id')) AS refs(col, tab, key)
  LOOP
    CONTINUE WHEN v_new->>v_ref.col IS NULL
      OR (v_new->>v_ref.col IS NOT DISTINCT FROM v_old->>v_ref.col
        AND v_new->>'thread_id' IS NOT DISTINCT FROM v_old->>'thread_id');
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %I = $1 AND thread_id = $2)', v_ref.tab, v_ref.key)
      INTO v_found USING (v_new->>v_ref.col)::uuid, NEW.thread_id;
    IF NOT v_found THEN
      RAISE EXCEPTION 'Workspace reference % is not in this thread', v_ref.col
        USING ERRCODE = '23503', CONSTRAINT = 'chat_workspace_same_thread';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER same_thread_python_cell
  BEFORE INSERT OR UPDATE OF thread_id, session_id, run_id ON chat_python_cells
  FOR EACH ROW EXECUTE FUNCTION same_thread_workspace_refs();
CREATE TRIGGER same_thread_workspace_file
  BEFORE INSERT OR UPDATE OF thread_id, cell_id, chat_file_id, object_id ON chat_workspace_files
  FOR EACH ROW EXECUTE FUNCTION same_thread_workspace_refs();

-- What the service has used of each monthly platform allowance, reserved before use and
-- reconciled after. Service-wide counts only: no owner, thread or file.
CREATE TABLE chat_monthly_usage (
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  metric text NOT NULL CHECK (metric IN ('vm_mb_seconds','vm_cpu_ms','vm_creations','blob_uploads')),
  used bigint NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (month, metric)
);

-- Workspace machines use the same cleanup outbox as computation and browser machines. Each reaper
-- claims only its own prefix. Deleting the thread makes its machine due at once.
ALTER TABLE chat_sandbox_cleanup
  DROP CONSTRAINT chat_sandbox_cleanup_name_check,
  ADD CONSTRAINT chat_sandbox_cleanup_name_check
    CHECK (name ~ '^sl-[cw]-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  ADD COLUMN thread_id uuid REFERENCES chat_threads(id) ON DELETE SET NULL,
  ADD COLUMN session_generation bigint;
CREATE INDEX chat_sandbox_thread ON chat_sandbox_cleanup(thread_id) WHERE thread_id IS NOT NULL;
CREATE TRIGGER expedite_chat_workspace BEFORE UPDATE OF thread_id ON chat_sandbox_cleanup
  FOR EACH ROW WHEN (NEW.thread_id IS NULL AND OLD.thread_id IS NOT NULL)
  EXECUTE FUNCTION expedite_deleted_sandbox();

-- The storage outbox learns where an object lives, so each store's cleanup claims only its own.
-- Every row so far, and every row written by code that does not name a store, is in Blob.
ALTER TABLE storage_deletions
  ADD COLUMN backend text NOT NULL DEFAULT 'blob' CHECK (backend IN ('blob','r2'));
CREATE OR REPLACE FUNCTION enqueue_deleted_object() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE object_key text;
BEGIN
  object_key := to_jsonb(old)->>'storage_key';
  IF object_key IS NULL THEN object_key := to_jsonb(old)->>'blob_path'; END IF;
  IF object_key IS NOT NULL THEN
    INSERT INTO storage_deletions(storage_key, backend)
      VALUES (object_key, coalesce(to_jsonb(old)->>'backend', 'blob'));
  END IF;
  RETURN old;
END $$;
