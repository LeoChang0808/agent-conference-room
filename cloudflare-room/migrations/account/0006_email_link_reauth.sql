CREATE TABLE account_email_link_challenges (
  environment TEXT NOT NULL CHECK (environment = 'test'),
  link_hash TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('existing', 'incoming')),
  email TEXT NOT NULL,
  nonce TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_by TEXT,
  PRIMARY KEY (environment, link_hash, slot),
  FOREIGN KEY (environment, link_hash) REFERENCES account_links (environment, link_hash) ON DELETE CASCADE
) STRICT;
