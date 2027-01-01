-- Optional MCP Events records (package G). Synthetic Test only, default off.
-- One JSON value per key; the MCP Events modules own every key and its shape.
-- Signing secrets are stored sealed (AES-256-GCM, key held by the server), never in clear.
CREATE SCHEMA IF NOT EXISTS office_mcp_events;
CREATE TABLE IF NOT EXISTS office_mcp_events.records (
  key text PRIMARY KEY CHECK (key ~ '^[A-Za-z0-9:._-]{1,255}$'),
  value json NOT NULL
);
