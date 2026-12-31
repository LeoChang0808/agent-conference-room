-- Synthetic Google login state, mirroring account_google_logins and
-- account_login_admissions of the D1 migrations. Apply after
-- office-account-read-postgres.sql to a dedicated synthetic database; nothing
-- applies it automatically. Browser, state and prior session are digests. The
-- PKCE verifier and nonce exist only while a state waits for its callback.
CREATE TABLE account_synthetic.account_oidc_logins (
  environment text NOT NULL CHECK (environment = 'test'),
  browser_hash text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  state_hash text CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  prior_hash text CHECK (prior_hash ~ '^[0-9a-f]{64}$'),
  client_id text,
  redirect_uri text,
  nonce text,
  verifier text,
  expires_at bigint NOT NULL,
  claimed boolean NOT NULL DEFAULT false,
  consumed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (environment, browser_hash),
  CHECK ((nonce IS NULL) = (verifier IS NULL)),
  CHECK (nonce IS NULL OR (state_hash IS NOT NULL AND NOT claimed)),
  CHECK (NOT consumed OR claimed),
  CHECK (NOT claimed OR state_hash IS NOT NULL)
);
CREATE INDEX account_oidc_logins_expiry ON account_synthetic.account_oidc_logins (environment, expires_at);

CREATE TABLE account_synthetic.account_oidc_admissions (
  environment text NOT NULL CHECK (environment = 'test'),
  admission_id text NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (environment, admission_id)
);
CREATE INDEX account_oidc_admissions_expiry ON account_synthetic.account_oidc_admissions (environment, expires_at);
