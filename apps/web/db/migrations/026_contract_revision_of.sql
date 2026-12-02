-- The contract this one is a revised draft of. It is set only when the contract is created, and
-- only to another contract of the same owner that already exists, so it always points to an older
-- contract and never forms a cycle; nothing changes it afterwards. Deleting the earlier draft
-- clears the link and leaves the revised draft as it is. The partial index serves "Revised by"
-- lookups and the ON DELETE SET NULL action.
ALTER TABLE contracts
  ADD COLUMN revision_of uuid
    CONSTRAINT contracts_revision_of_fkey REFERENCES contracts(id) ON DELETE SET NULL,
  ADD CONSTRAINT contracts_revision_of_not_self CHECK (revision_of <> id);
CREATE INDEX contracts_revision_of_idx ON contracts(revision_of) WHERE revision_of IS NOT NULL;
