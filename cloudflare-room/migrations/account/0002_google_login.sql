CREATE TABLE account_google_logins (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  browser_hash TEXT NOT NULL,
  state_hash TEXT,
  nonce TEXT,
  verifier TEXT,
  prior_hash TEXT,
  expires_at INTEGER NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1)),
  session_hash TEXT,
  PRIMARY KEY (environment, browser_hash)
) STRICT;
CREATE INDEX account_google_logins_expiry ON account_google_logins (environment, expires_at);
