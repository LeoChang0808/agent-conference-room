-- Dot's decisions on the owner's task requests (src/office-room-task-request-triage.mjs, N3).
-- Apply after office-account-task-request-postgres.sql, in the same database, with
-- migrateTaskRequestTriage; nothing applies it automatically. One row per decided request:
-- "accepted" with the 1 to 3 task IDs created in the same transaction, or "declined" with a
-- short reason for Dot's records. A decision is never changed. Neither database role has any
-- right on this table; they reach it only through the reviewed SECURITY DEFINER functions.
CREATE TABLE account_synthetic.account_task_request_decisions (
  environment text NOT NULL CHECK (environment = 'test'),
  request_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('accepted', 'declined')),
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  task_ids text[] NOT NULL,
  reason text NOT NULL,
  decided_by text NOT NULL CHECK (decided_by = 'dot'),
  decided_at bigint NOT NULL CHECK (decided_at > 0),
  PRIMARY KEY (environment, request_id),
  CONSTRAINT account_task_request_decisions_shape CHECK (
    (decision = 'accepted' AND cardinality(task_ids) BETWEEN 1 AND 3 AND reason = '') OR
    (decision = 'declined' AND cardinality(task_ids) = 0 AND char_length(reason) BETWEEN 1 AND 400)),
  FOREIGN KEY (environment, request_id) REFERENCES account_synthetic.account_task_requests (environment, request_id)
)
