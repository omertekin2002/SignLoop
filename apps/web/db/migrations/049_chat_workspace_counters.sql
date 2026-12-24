-- The last number a chat gave to a Python cell. Charts and tables in saved answers are named after it,
-- so a number must not come back once its cell was deleted with a contract.
ALTER TABLE chat_threads ADD COLUMN python_cell_seq integer NOT NULL DEFAULT 0 CHECK (python_cell_seq >= 0);
UPDATE chat_threads t SET python_cell_seq=c.seq
  FROM (SELECT thread_id, max(seq) AS seq FROM chat_python_cells GROUP BY thread_id) c WHERE c.thread_id=t.id;

-- Processor time the month was charged for the cell at work, before it ran. Whoever saves the cell
-- settles the difference with what it used, also a host that only took over from the one that ran it.
ALTER TABLE chat_sandbox_sessions
  ADD COLUMN cpu_reserved_ms bigint NOT NULL DEFAULT 0 CHECK (cpu_reserved_ms >= 0);
