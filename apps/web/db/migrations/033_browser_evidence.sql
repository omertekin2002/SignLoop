-- Browser evidence has exactly the same lifetime and owner as its source.
-- Keep binary data out of action results, model replay and task snapshots.
ALTER TABLE chat_run_sources
  ADD COLUMN browser_state text,
  ADD COLUMN screenshot bytea,
  ADD COLUMN screenshot_digest text GENERATED ALWAYS AS (encode(sha256(screenshot),'hex')) STORED,
  ADD CONSTRAINT chat_browser_capture CHECK (
    (browser_state IS NULL AND screenshot IS NULL) OR
    (browser_state IS NOT NULL AND length(btrim(browser_state)) BETWEEN 1 AND 600
      AND screenshot IS NOT NULL AND octet_length(screenshot) BETWEEN 32 AND 524288
      AND status = 200 AND source_url LIKE 'https://%' AND length(btrim(passage)) > 0)
  );
