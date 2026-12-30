CREATE TABLE account_creations (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (environment, account_id)
) STRICT;
CREATE INDEX account_creations_window ON account_creations (environment, created_at);
CREATE INDEX account_memberships_account ON account_memberships (environment, account_id);
