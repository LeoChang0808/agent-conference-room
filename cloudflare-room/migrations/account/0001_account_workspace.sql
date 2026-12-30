CREATE TABLE accounts (
  environment TEXT NOT NULL CHECK (environment IN ('test', 'production')),
  account_id TEXT NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (environment, account_id)
) STRICT;

CREATE TABLE account_identities (
  environment TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('google', 'email')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (environment, provider, issuer, subject),
  FOREIGN KEY (environment, account_id) REFERENCES accounts (environment, account_id)
) STRICT;

CREATE TABLE account_offices (
  environment TEXT NOT NULL CHECK (environment IN ('test', 'production')),
  office_id TEXT NOT NULL,
  PRIMARY KEY (environment, office_id)
) STRICT;

CREATE TABLE account_memberships (
  environment TEXT NOT NULL,
  office_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
  revoked_at INTEGER,
  PRIMARY KEY (environment, office_id, account_id),
  FOREIGN KEY (environment, office_id) REFERENCES account_offices (environment, office_id),
  FOREIGN KEY (environment, account_id) REFERENCES accounts (environment, account_id)
) STRICT;

CREATE TABLE account_room_projections (
  environment TEXT NOT NULL,
  office_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  synthetic INTEGER NOT NULL CHECK (synthetic = 1),
  PRIMARY KEY (environment, office_id, room_id),
  FOREIGN KEY (environment, office_id) REFERENCES account_offices (environment, office_id)
) STRICT;

CREATE TABLE account_workspace_mappings (
  environment TEXT NOT NULL,
  office_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  PRIMARY KEY (environment, office_id),
  FOREIGN KEY (environment, office_id, room_id)
    REFERENCES account_room_projections (environment, office_id, room_id)
) STRICT;

CREATE TABLE account_sessions (
  environment TEXT NOT NULL,
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  account_id TEXT NOT NULL,
  csrf_hash TEXT NOT NULL CHECK (length(csrf_hash) = 64 AND csrf_hash NOT GLOB '*[^0-9a-f]*'),
  expires_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL CHECK (idle_expires_at <= expires_at),
  revoked_at INTEGER,
  PRIMARY KEY (environment, token_hash),
  FOREIGN KEY (environment, account_id) REFERENCES accounts (environment, account_id)
) STRICT;
