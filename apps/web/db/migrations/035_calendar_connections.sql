-- One Google Calendar connection per application owner for the saved-task pilot.
-- Tokens and PKCE verifiers are AES-256-GCM ciphertexts (version, IV, tag, data)
-- whose associated data binds them to the owner, connection, verified identity
-- and granted scope. The Google subject is kept only as a keyed digest. `id` is
-- a local revision that changes with every new grant, never an OAuth value.
-- A Google account backs at most one connection: Google revokes access per
-- account, not per token, so a second owner sharing it would be cut off
-- whenever the first disconnected or a consent of theirs failed.
CREATE TABLE calendar_connections (
  user_id text PRIMARY KEY REFERENCES application_users(id) ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320 AND email = lower(email)),
  can_send boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  subject_digest bytea NOT NULL UNIQUE CHECK (octet_length(subject_digest) = 32),
  scope text NOT NULL CHECK (char_length(scope) BETWEEN 1 AND 512),
  refresh_token bytea NOT NULL CHECK (octet_length(refresh_token) BETWEEN 30 AND 8192),
  access_token bytea CHECK (octet_length(access_token) BETWEEN 30 AND 8192),
  access_expires_at timestamptz,
  -- Compare-and-swap counter for refreshes and invalidation.
  token_version integer NOT NULL DEFAULT 0 CHECK (token_version >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_access_token_expiry CHECK ((access_token IS NULL) = (access_expires_at IS NULL))
);

-- At most one pending consent per owner; a new start replaces it. A callback
-- marks it consumed before talking to Google and deletes it in the same
-- transaction that stores the connection, so disconnecting, deleting the
-- account or starting again while the exchange is in flight leaves nothing to
-- attach the grant to. Only digests of the state and browser nonce are kept.
CREATE TABLE calendar_oauth_states (
  user_id text PRIMARY KEY REFERENCES application_users(id) ON DELETE CASCADE,
  state_digest bytea NOT NULL UNIQUE CHECK (octet_length(state_digest) = 32),
  nonce_digest bytea NOT NULL CHECK (octet_length(nonce_digest) = 32),
  verifier bytea NOT NULL CHECK (octet_length(verifier) BETWEEN 30 AND 512),
  can_send boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CONSTRAINT calendar_oauth_state_lifetime CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '15 minutes'
    AND (consumed_at IS NULL OR consumed_at >= created_at)
  )
);
