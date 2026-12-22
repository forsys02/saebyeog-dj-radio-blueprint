CREATE TABLE ment_materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  topic_key TEXT NOT NULL UNIQUE,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
--> statement-breakpoint
CREATE TABLE ment_topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  angle TEXT NOT NULL DEFAULT '',
  topic_key TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL,
  segment_key TEXT UNIQUE,
  device_id TEXT,
  created_at INTEGER NOT NULL
);
