-- How an uploaded PDF contract was read, page by page (lib/page-coverage.ts): its page count, the
-- pages OCR read, and the pages left unread with why. Written with the text by the upload; null for
-- other files and for contracts uploaded before this migration, which keep only their warning. It
-- lives on the owner's contract row, so deleting the contract or the account deletes it. A nullable
-- column only, so this applies ahead of the code that uses it.
ALTER TABLE contracts ADD COLUMN IF NOT EXISTS page_coverage_json jsonb;
