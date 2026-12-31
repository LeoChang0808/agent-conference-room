-- Synthetic shared login admission for the Google and Email login methods.
-- Apply after office-account-read-postgres.sql to a dedicated synthetic
-- database; nothing applies it automatically. Browsers are digests only.
-- A slot counts for LOGIN_MS from its admission; a generation binds one
-- browser value to one method until it expires.
CREATE TABLE account_synthetic.account_login_admissions (
  environment text NOT NULL CHECK (environment = 'test'),
  admission_id text NOT NULL CHECK (admission_id ~ '^[A-Za-z0-9-]{1,64}$'),
  method text NOT NULL CHECK (method IN ('google', 'email')),
  browser_hash text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  expires_at bigint NOT NULL CHECK (expires_at > 0),
  PRIMARY KEY (environment, admission_id)
);
CREATE INDEX account_login_admissions_expiry ON account_synthetic.account_login_admissions (environment, expires_at);

CREATE TABLE account_synthetic.account_login_generations (
  environment text NOT NULL CHECK (environment = 'test'),
  browser_hash text NOT NULL CHECK (browser_hash ~ '^[0-9a-f]{64}$'),
  method text NOT NULL CHECK (method IN ('google', 'email')),
  expires_at bigint NOT NULL CHECK (expires_at > 0),
  PRIMARY KEY (environment, browser_hash)
);
CREATE INDEX account_login_generations_expiry ON account_synthetic.account_login_generations (environment, expires_at);
