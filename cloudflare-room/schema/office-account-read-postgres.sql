-- Synthetic account read model for the PostgreSQL adapter. It mirrors the tables
-- of migrations/account/0001_account_workspace.sql that the read side needs.
-- Apply to a dedicated synthetic database; nothing applies it automatically.
-- It holds no agent seat grant and shares nothing with office_synthetic.
CREATE SCHEMA account_synthetic;

CREATE TABLE account_synthetic.accounts (
  environment text NOT NULL CHECK (environment IN ('test', 'production')),
  account_id text COLLATE "C" NOT NULL,
  revoked_at bigint,
  PRIMARY KEY (environment, account_id)
);

CREATE TABLE account_synthetic.account_offices (
  environment text NOT NULL CHECK (environment IN ('test', 'production')),
  office_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (environment, office_id)
);

CREATE TABLE account_synthetic.account_memberships (
  environment text NOT NULL,
  office_id text COLLATE "C" NOT NULL,
  account_id text COLLATE "C" NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'member', 'viewer')),
  revoked_at bigint,
  PRIMARY KEY (environment, office_id, account_id),
  FOREIGN KEY (environment, office_id) REFERENCES account_synthetic.account_offices (environment, office_id),
  FOREIGN KEY (environment, account_id) REFERENCES account_synthetic.accounts (environment, account_id)
);

CREATE TABLE account_synthetic.account_room_projections (
  environment text NOT NULL,
  office_id text COLLATE "C" NOT NULL,
  room_id text COLLATE "C" NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  status text NOT NULL CHECK (status IN ('open', 'closed')),
  revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  synthetic integer NOT NULL CHECK (synthetic = 1),
  PRIMARY KEY (environment, office_id, room_id),
  FOREIGN KEY (environment, office_id) REFERENCES account_synthetic.account_offices (environment, office_id)
);

CREATE TABLE account_synthetic.account_workspace_mappings (
  environment text NOT NULL,
  office_id text COLLATE "C" NOT NULL,
  room_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (environment, office_id),
  FOREIGN KEY (environment, office_id, room_id)
    REFERENCES account_synthetic.account_room_projections (environment, office_id, room_id)
);

CREATE TABLE account_synthetic.account_sessions (
  environment text NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  account_id text COLLATE "C" NOT NULL,
  csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[0-9a-f]{64}$'),
  expires_at bigint NOT NULL,
  idle_expires_at bigint NOT NULL CHECK (idle_expires_at <= expires_at),
  revoked_at bigint,
  PRIMARY KEY (environment, token_hash),
  FOREIGN KEY (environment, account_id) REFERENCES account_synthetic.accounts (environment, account_id)
);
