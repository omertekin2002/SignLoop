-- Open-web browser sessions. Each public document and file a run fetched is frozen once, so
-- offline replays never fetch it again. This is an operational replay cache, not evidence: it is
-- deleted when the run finishes and with the run, thread or account, and is never exported.
-- The capture row keeps the observed state, address, steps and screenshot.
CREATE TABLE chat_browser_copies (
  run_id uuid NOT NULL REFERENCES chat_runs(id) ON DELETE CASCADE,
  url text NOT NULL CHECK (url ~ '^https?://' AND length(url) BETWEEN 10 AND 2048),
  kind text NOT NULL CHECK (kind IN ('document','script','stylesheet','data','image','font')),
  media_type text NOT NULL CHECK (media_type IN ('text/html','text/javascript','text/css',
    'application/json','text/plain','image/png','image/jpeg','image/gif','image/webp','image/avif',
    'image/svg+xml','font/woff2','font/woff','font/ttf','font/otf')),
  body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND
    CASE kind WHEN 'document' THEN 1048576 WHEN 'script' THEN 1048576
      WHEN 'stylesheet' THEN 524288 WHEN 'data' THEN 524288 ELSE 262144 END),
  digest text GENERATED ALWAYS AS (encode(sha256(body),'hex')) STORED,
  -- A document lists the files it uses, in the order they were attached (append-only).
  resources text[] CHECK ((kind = 'document') = (resources IS NOT NULL)
    AND coalesce(cardinality(resources), 0) <= 64),
  -- The redirect chain that led to a document, first request first.
  redirects text[] CHECK (redirects IS NULL OR (kind = 'document' AND cardinality(redirects) <= 5)),
  fetched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, url)
);

CREATE FUNCTION drop_finished_browser_copies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM chat_browser_copies WHERE run_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER finish_chat_browser_copies AFTER UPDATE OF status ON chat_runs
  FOR EACH ROW WHEN (NEW.status IN ('completed','partial','blocked','cancelled','failed')
    AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION drop_finished_browser_copies();

-- Browser captures may come from http pages: the session browser opens any public http(s) page.
ALTER TABLE chat_run_sources DROP CONSTRAINT chat_browser_capture;
ALTER TABLE chat_run_sources ADD CONSTRAINT chat_browser_capture CHECK (
    (browser_state IS NULL AND screenshot IS NULL) OR
    (browser_state IS NOT NULL AND length(btrim(browser_state)) BETWEEN 1 AND 600
      AND screenshot IS NOT NULL AND octet_length(screenshot) BETWEEN 32 AND 524288
      AND status = 200 AND source_url ~ '^https?://' AND length(btrim(passage)) > 0)
  );

-- A session capture also records its session, the address the page showed and the steps.
ALTER TABLE chat_run_sources
  ADD COLUMN browser_session uuid,
  ADD COLUMN browser_location text,
  ADD COLUMN browser_steps jsonb,
  ADD CONSTRAINT chat_browser_session_action FOREIGN KEY (run_id, browser_session)
    REFERENCES chat_run_actions(run_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT chat_browser_session CHECK (
    (browser_session IS NULL AND browser_location IS NULL AND browser_steps IS NULL) OR
    (browser_session IS NOT NULL AND browser_location IS NOT NULL AND browser_steps IS NOT NULL
      AND browser_state IS NOT NULL AND screenshot IS NOT NULL
      AND browser_location ~ '^https?://' AND length(browser_location) <= 2048
      AND jsonb_typeof(browser_steps) = 'array'
      AND jsonb_array_length(browser_steps) BETWEEN 1 AND 9
      AND octet_length(browser_steps::text) <= 16384)
  );
CREATE INDEX chat_run_sources_session ON chat_run_sources(run_id, browser_session)
  WHERE browser_session IS NOT NULL;
