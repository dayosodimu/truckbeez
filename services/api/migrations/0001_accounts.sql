-- Driver accounts (FR-M-01, BR-3). See docs/sdlc/07-database-design.md.
-- Tokens and codes are stored as hashes only.

CREATE TABLE users (
  id          uuid PRIMARY KEY,
  -- Validated by the shared truckProfileSchema on write and on read. Metric.
  truck       jsonb,
  -- Set when this account was joined into another; it can't be opened any more.
  joined_into uuid REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (joined_into IS NULL OR (joined_into <> id AND truck IS NULL))
);

CREATE TABLE auth_identities (
  provider     text NOT NULL CHECK (provider IN ('phone', 'email')),
  provider_sub text NOT NULL,
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- One phone or email opens exactly one account.
  PRIMARY KEY (provider, provider_sub)
);
CREATE INDEX auth_identities_user ON auth_identities (user_id); -- the ways into one account

CREATE TABLE auth_challenges (
  id            text PRIMARY KEY,
  purpose       text NOT NULL CHECK (purpose IN ('signIn', 'join', 'recovery')),
  provider      text NOT NULL,
  provider_sub  text NOT NULL,
  code_hash     text NOT NULL,
  attempts      integer NOT NULL,
  expires_at    timestamptz NOT NULL,
  user_id       uuid REFERENCES users (id) ON DELETE CASCADE,
  lost_provider text,
  lost_sub      text
);
CREATE INDEX auth_challenges_expiry ON auth_challenges (expires_at); -- purge

CREATE TABLE auth_tickets (
  hash          text PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('signup', 'join')),
  provider      text NOT NULL,
  provider_sub  text NOT NULL,
  expires_at    timestamptz NOT NULL,
  user_id       uuid REFERENCES users (id) ON DELETE CASCADE,
  other_user_id uuid REFERENCES users (id) ON DELETE CASCADE,
  trucks        text,
  CHECK (kind = 'signup' OR (user_id IS NOT NULL AND other_user_id IS NOT NULL AND trucks IS NOT NULL))
);
CREATE INDEX auth_tickets_expiry ON auth_tickets (expires_at); -- purge

CREATE TABLE sessions (
  hash       text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);      -- sign out everywhere
CREATE INDEX sessions_expiry ON sessions (expires_at); -- purge

CREATE TABLE auth_sends (
  provider     text NOT NULL,
  provider_sub text NOT NULL,
  sent_at      timestamptz NOT NULL
);
CREATE INDEX auth_sends_contact ON auth_sends (provider, provider_sub, sent_at); -- hourly cap
CREATE INDEX auth_sends_time ON auth_sends (sent_at);                            -- purge

CREATE TABLE account_recoveries (
  reference             text PRIMARY KEY,
  lost_provider         text NOT NULL,
  lost_sub              text NOT NULL,
  new_provider          text NOT NULL,
  new_sub               text NOT NULL,
  -- NULL when no account matched.
  user_id               uuid REFERENCES users (id) ON DELETE SET NULL,
  cancel_hash           text NOT NULL UNIQUE,
  created_at            timestamptz NOT NULL,
  ready_at              timestamptz NOT NULL,
  status                text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  signed_in_during_hold boolean NOT NULL,
  notices_failed        boolean NOT NULL,
  reviewer              text,
  closed_at             timestamptz
);
CREATE INDEX account_recoveries_pending ON account_recoveries (user_id) WHERE status = 'pending'; -- checked on every sign-in
