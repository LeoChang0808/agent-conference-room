CREATE TABLE account_google_link_auth (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  state_hash TEXT NOT NULL,
  link_hash TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  browser_hash TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('existing', 'incoming')),
  client_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (environment, state_hash),
  FOREIGN KEY (environment, link_hash) REFERENCES account_links (environment, link_hash) ON DELETE CASCADE
) STRICT;
CREATE INDEX account_google_link_auth_parent ON account_google_link_auth (environment, link_hash);
