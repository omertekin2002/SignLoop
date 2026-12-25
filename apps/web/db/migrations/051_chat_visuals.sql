-- Small pages that replies show inside their answer (lib/visuals/). A row never changes. The page is what
-- the model wrote, checked and written out again; only a sealed frame ever runs it. Owner data.
CREATE TABLE chat_visuals (
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  run_id uuid REFERENCES chat_runs(id) ON DELETE SET NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 400),
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 8000),
  html text NOT NULL CHECK (octet_length(html) BETWEEN 1 AND 1048576),
  -- The page uses the chart library.
  chart boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chat_visuals_thread ON chat_visuals(thread_id, created_at);
CREATE INDEX chat_visuals_run ON chat_visuals(run_id) WHERE run_id IS NOT NULL;

-- A reply's log announces each. Every other kind stays as it was.
ALTER TABLE chat_turn_events
  DROP CONSTRAINT chat_turn_events_kind_check,
  ADD CONSTRAINT chat_turn_events_kind_check CHECK (kind IN ('status','effort','delta','step','revision','rewind','tool','cell','workspace','plan','file','approval','question','offer','steer','queue','host','done','error','visual')) NOT VALID;
ALTER TABLE chat_turn_events VALIDATE CONSTRAINT chat_turn_events_kind_check;
