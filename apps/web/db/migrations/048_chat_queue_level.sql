-- The reasoning level a waiting message was sent with. NULL: Auto, as for every message queued before
-- this column. It is the message's own, because two pages of one chat can choose different levels.
ALTER TABLE chat_thread_queue
  ADD COLUMN level text CHECK (level IN ('instant','thinking','deep'));
