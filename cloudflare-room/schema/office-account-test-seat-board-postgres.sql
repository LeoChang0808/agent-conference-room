-- Real-seat Test owner board binding. Apply after office-account-read-postgres.sql
-- and office-room-storage-postgres.sql, in the same database; nothing applies it
-- automatically and nothing here issues an account, seat or grant.
-- One row lets the owners of one Account office read the task board of exactly
-- one real-seat Test room (office-test-*/room-test-*), and one real-seat room is
-- bound to at most one Account office. No synthetic room can be bound.
-- A table created before the room key is upgraded only by migrateTestSeatBoard
-- (src/office-account-test-seat-setup.mjs), which refuses existing duplicates.
CREATE TABLE account_synthetic.account_test_seat_rooms (
  environment text NOT NULL CHECK (environment = 'test'),
  account_office_id text COLLATE "C" NOT NULL,
  office_id text COLLATE "C" NOT NULL CHECK (office_id ~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$'),
  room_id text COLLATE "C" NOT NULL CHECK (room_id ~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'),
  PRIMARY KEY (environment, account_office_id),
  CONSTRAINT account_test_seat_rooms_room_key UNIQUE (environment, office_id, room_id),
  FOREIGN KEY (environment, account_office_id) REFERENCES account_synthetic.account_offices (environment, office_id)
)
