CREATE TABLE account_links (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  link_hash TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  account_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_hash TEXT,
  PRIMARY KEY (environment, link_hash),
  UNIQUE (environment, consumed_hash),
  FOREIGN KEY (environment, account_id) REFERENCES accounts (environment, account_id),
  FOREIGN KEY (environment, session_hash) REFERENCES account_sessions (environment, token_hash)
) STRICT;
CREATE INDEX account_links_expiry ON account_links (environment, expires_at);

CREATE TABLE account_link_proofs (
  environment TEXT NOT NULL,
  link_hash TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('existing', 'incoming')),
  provider TEXT NOT NULL CHECK (provider IN ('google', 'email')),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (environment, link_hash, slot),
  FOREIGN KEY (environment, link_hash) REFERENCES account_links (environment, link_hash) ON DELETE CASCADE
) STRICT;
