CREATE TABLE account_login_admissions (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  admission_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (environment, admission_id)
) STRICT;
CREATE INDEX account_login_admissions_expiry ON account_login_admissions (environment, expires_at);
