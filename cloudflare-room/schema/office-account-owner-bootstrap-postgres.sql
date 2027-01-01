-- One-time local claim codes for the owner-only bootstrap session of the real-seat
-- Test owner board (src/office-account-owner-bootstrap.mjs). Apply after
-- office-account-read-postgres.sql, in the same database, with migrateOwnerBootstrap;
-- nothing applies it automatically. Only the SHA-256 of a code is stored. A claim
-- lives at most five minutes and is consumed once; consuming it creates the session.
CREATE TABLE account_synthetic.account_session_claims (
  environment text NOT NULL CHECK (environment = 'test'),
  claim_hash text NOT NULL CHECK (claim_hash ~ '^[0-9a-f]{64}$'),
  office_id text COLLATE "C" NOT NULL,
  account_id text COLLATE "C" NOT NULL,
  session_ms bigint NOT NULL CHECK (session_ms BETWEEN 3600000 AND 28800000 AND session_ms % 3600000 = 0),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  consumed_at bigint,
  PRIMARY KEY (environment, claim_hash),
  CONSTRAINT account_session_claims_window CHECK (expires_at > created_at AND expires_at <= created_at + 300000),
  FOREIGN KEY (environment, office_id, account_id) REFERENCES account_synthetic.account_memberships (environment, office_id, account_id)
)
