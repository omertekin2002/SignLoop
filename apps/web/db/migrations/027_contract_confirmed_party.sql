-- The party the owner confirmed they are in a contract, picked from its latest analysis's parties.
-- Nullable columns only, so this applies ahead of the code that uses them.
ALTER TABLE contracts
  ADD COLUMN confirmed_party text
    CHECK (char_length(confirmed_party) BETWEEN 1 AND 200),
  ADD COLUMN party_confirmed_at timestamptz,
  ADD CONSTRAINT contracts_party_confirmation_check
    CHECK ((confirmed_party IS NULL) = (party_confirmed_at IS NULL));
