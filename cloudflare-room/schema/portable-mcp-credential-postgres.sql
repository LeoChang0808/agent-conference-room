CREATE SCHEMA IF NOT EXISTS office_mcp_synthetic;

CREATE TABLE office_mcp_synthetic.credentials (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  binding jsonb NOT NULL UNIQUE CHECK (
    jsonb_typeof(binding) = 'object' AND binding @> '{"environment":"test"}'
  ),
  issued_at_ms bigint NOT NULL CHECK (issued_at_ms >= 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms - issued_at_ms BETWEEN 1 AND 3600000),
  revoked boolean NOT NULL DEFAULT false
);
