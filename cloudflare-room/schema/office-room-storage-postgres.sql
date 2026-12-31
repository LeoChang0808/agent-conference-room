-- Synthetic v2 room storage for the PostgreSQL adapter. Test environment only.
-- Apply to a dedicated synthetic database; nothing applies it automatically.
CREATE SCHEMA office_synthetic;

-- One row per room. A transaction locks it, which serialises writers of a room.
CREATE TABLE office_synthetic.room_anchors (
  environment text NOT NULL CHECK (environment = 'test'),
  office_id text NOT NULL,
  room_id text NOT NULL,
  PRIMARY KEY (environment, office_id, room_id)
);

-- `record` is the logical name within the room. `json` keeps the written text,
-- so key order and escapes come back unchanged. JSON null is not SQL NULL.
CREATE TABLE office_synthetic.room_records (
  environment text NOT NULL,
  office_id text NOT NULL,
  room_id text NOT NULL,
  record text COLLATE "C" NOT NULL,
  value json NOT NULL,
  PRIMARY KEY (environment, office_id, room_id, record),
  FOREIGN KEY (environment, office_id, room_id)
    REFERENCES office_synthetic.room_anchors (environment, office_id, room_id)
);
