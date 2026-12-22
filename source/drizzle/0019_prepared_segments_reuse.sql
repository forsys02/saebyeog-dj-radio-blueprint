CREATE TABLE prepared_segments (
  device_id TEXT PRIMARY KEY,
  segment_key TEXT NOT NULL,
  segment_json TEXT NOT NULL,
  genre TEXT NOT NULL,
  voice TEXT,
  ment_length TEXT NOT NULL,
  topic TEXT,
  pending_request_id INTEGER,
  context_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
