-- Owner task requests for the real-seat Test room (src/office-account-task-request.mjs).
-- Apply after office-account-read-postgres.sql and office-account-test-seat-board-postgres.sql,
-- in the same database, with migrateTaskRequests; nothing applies it automatically.
-- A row is a request the office's owner wrote for its bound real-seat room. It is only
-- ever "pending" here: nothing in this schema starts work, calls a provider, assigns a
-- seat or issues a grant. The least-privilege Account role has no right on this table;
-- it reaches it only through the two reviewed SECURITY DEFINER functions.
CREATE TABLE account_synthetic.account_task_requests (
  environment text NOT NULL CHECK (environment = 'test'),
  request_id uuid NOT NULL,
  account_office_id text COLLATE "C" NOT NULL,
  office_id text COLLATE "C" NOT NULL CHECK (office_id ~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$'),
  room_id text COLLATE "C" NOT NULL CHECK (room_id ~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'),
  account_id text COLLATE "C" NOT NULL,
  request_key text COLLATE "C" NOT NULL CHECK (request_key ~ '^[A-Za-z0-9_-]{16,64}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  description text NOT NULL CHECK (char_length(description) <= 2000),
  status text NOT NULL CHECK (status = 'pending'),
  created_at bigint NOT NULL CHECK (created_at > 0),
  PRIMARY KEY (environment, request_id),
  CONSTRAINT account_task_requests_key UNIQUE (environment, account_office_id, account_id, request_key),
  FOREIGN KEY (environment, account_office_id) REFERENCES account_synthetic.account_test_seat_rooms (environment, account_office_id),
  FOREIGN KEY (environment, account_office_id, account_id) REFERENCES account_synthetic.account_memberships (environment, office_id, account_id)
);
CREATE INDEX account_task_requests_room ON account_synthetic.account_task_requests (environment, office_id, room_id, status)
