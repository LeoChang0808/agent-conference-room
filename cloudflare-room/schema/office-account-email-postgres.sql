-- Synthetic Email OTP login tables, mirroring account_email_challenges and
-- account_email_limits of the D1 migrations. Apply after
-- office-account-read-postgres.sql to a dedicated synthetic database; nothing
-- applies it automatically. Only .invalid addresses and keyed digests of codes
-- are stored. A generation is one signed browser value's login attempt.
CREATE TABLE account_synthetic.account_email_generations (
  environment text NOT NULL CHECK (environment = 'test'),
  browser_hash text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  challenge_id text,
  prior_hash text CHECK (prior_hash ~ '^[0-9a-f]{64}$'),
  expires_at bigint NOT NULL,
  claimed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (environment, browser_hash),
  CHECK (NOT claimed OR challenge_id IS NOT NULL)
);

CREATE TABLE account_synthetic.account_email_challenges (
  environment text NOT NULL CHECK (environment = 'test'),
  email text COLLATE "C" NOT NULL CHECK (email ~ '\.invalid$'),
  browser_hash text NOT NULL,
  challenge_id text NOT NULL,
  otp_hash text NOT NULL CHECK (otp_hash ~ '^[0-9a-f]{64}$'),
  expires_at bigint NOT NULL,
  ready boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  consumed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (environment, email)
);

CREATE TABLE account_synthetic.account_email_limits (
  environment text NOT NULL CHECK (environment = 'test'),
  event_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('send', 'verify')),
  email text COLLATE "C" NOT NULL,
  source text NOT NULL,
  window_id bigint NOT NULL,
  PRIMARY KEY (environment, event_id)
);
CREATE INDEX account_email_limit_window ON account_synthetic.account_email_limits (environment, window_id, action);
