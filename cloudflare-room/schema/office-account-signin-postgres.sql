-- Synthetic sign-in tables. Apply after office-account-read-postgres.sql, to the
-- same dedicated synthetic database; nothing applies it automatically.
-- It mirrors account_identities and account_creations of the D1 migrations and
-- adds the ledger of used identity proofs. No raw proof, token or code is stored.
CREATE TABLE account_synthetic.account_identities (
  environment text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('google', 'email')),
  issuer text COLLATE "C" NOT NULL,
  subject text COLLATE "C" NOT NULL,
  account_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (environment, provider, issuer, subject),
  FOREIGN KEY (environment, account_id) REFERENCES account_synthetic.accounts (environment, account_id)
);

CREATE TABLE account_synthetic.account_creations (
  environment text NOT NULL CHECK (environment = 'test'),
  account_id text COLLATE "C" NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (environment, account_id)
);
CREATE INDEX account_creations_window ON account_synthetic.account_creations (environment, created_at);
CREATE INDEX account_memberships_account ON account_synthetic.account_memberships (environment, account_id);

CREATE TABLE account_synthetic.account_sign_ins (
  environment text NOT NULL CHECK (environment = 'test'),
  proof_hash text NOT NULL CHECK (proof_hash ~ '^[0-9a-f]{64}$'),
  token_hash text NOT NULL,
  account_id text COLLATE "C" NOT NULL,
  proof_expires_at bigint NOT NULL,
  PRIMARY KEY (environment, proof_hash),
  FOREIGN KEY (environment, token_hash) REFERENCES account_synthetic.account_sessions (environment, token_hash)
);
