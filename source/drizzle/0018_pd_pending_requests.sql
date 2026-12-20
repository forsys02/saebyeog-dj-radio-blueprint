CREATE TABLE pending_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  source_request_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
