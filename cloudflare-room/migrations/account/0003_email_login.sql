CREATE TABLE account_email_challenges (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  email TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  challenge_id TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (environment, email)
) STRICT;

CREATE TABLE account_email_limits (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  event_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('send', 'verify')),
  email TEXT NOT NULL,
  source TEXT NOT NULL,
  window INTEGER NOT NULL,
  PRIMARY KEY (environment, event_id)
) STRICT;
CREATE INDEX account_email_limit_window ON account_email_limits (environment, window, action);
