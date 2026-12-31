-- Apply only to a disposable synthetic database. No runtime auto-migration.
CREATE SCHEMA office_quota_synthetic;

CREATE TABLE office_quota_synthetic.readings (
  environment text NOT NULL CHECK (environment = 'test'),
  office_id text NOT NULL CHECK (office_id ~ '^office-syn-[A-Za-z0-9._-]{1,64}$'),
  workspace text NOT NULL CHECK (workspace IN ('personal', 'company')),
  account_id text NOT NULL CHECK (account_id ~ '^account-syn-[A-Za-z0-9._-]{1,64}$'),
  connection_id text NOT NULL CHECK (connection_id ~ '^connection-syn-[A-Za-z0-9._-]{1,64}$'),
  provider text NOT NULL CHECK (provider ~ '^provider-syn-[A-Za-z0-9._-]{1,64}$'),
  seat text NOT NULL CHECK (seat IN ('dot', 'claude', 'grok')),
  billing text NOT NULL CHECK (billing IN ('subscription', 'api', 'dot')),
  pool_id text NOT NULL CHECK (pool_id ~ '^pool-syn-[A-Za-z0-9._-]{1,64}$'),
  window_id text NOT NULL CHECK (window_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('official', 'lead_self_report', 'manual_snapshot')),
  reading jsonb NOT NULL CHECK (jsonb_typeof(reading) = 'object' AND octet_length(reading::text) <= 1024),
  PRIMARY KEY (environment, office_id, workspace, account_id, connection_id, provider, seat, billing, pool_id, window_id, source_kind)
);
