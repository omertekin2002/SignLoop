-- Chat preferences. Every column has the behaviour of today as its default, so rows written by
-- code that does not know them are complete.
ALTER TABLE user_settings
  ADD COLUMN effort_auto boolean NOT NULL DEFAULT true,
  ADD COLUMN follow_up text NOT NULL DEFAULT 'steer' CHECK (follow_up IN ('steer','queue')),
  ADD COLUMN code_execution text NOT NULL DEFAULT 'auto' CHECK (code_execution IN ('auto','ask','off')),
  ADD COLUMN long_work_ask boolean NOT NULL DEFAULT false,
  ADD COLUMN notify text NOT NULL DEFAULT 'off' CHECK (notify IN ('off','push')),
  ADD COLUMN notify_titles boolean NOT NULL DEFAULT false;

-- NULL: the owner chose no level for this chat.
ALTER TABLE chat_threads
  ADD COLUMN effort_level text CHECK (effort_level IN ('auto','instant','thinking','deep')),
  ADD COLUMN seen_at timestamptz;

-- One browser's Web Push subscription. The endpoint is a credential: deleted with the account,
-- never exported. It belongs to one owner at a time, so a shared browser never notifies two. The
-- route that stores it checks its host against the supported push services.
CREATE TABLE push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES application_users(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE CHECK (endpoint ~ '^https://[^/[:space:]@]+/' AND length(endpoint) <= 2048),
  keys jsonb NOT NULL CHECK (jsonb_typeof(keys) = 'object' AND octet_length(keys::text) <= 2048),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
