CREATE TABLE prepared_segments_new (
  device_id TEXT NOT NULL,
  queue_slot INTEGER NOT NULL DEFAULT 0,
  segment_key TEXT NOT NULL,
  segment_json TEXT NOT NULL,
  genre TEXT NOT NULL,
  voice TEXT,
  ment_length TEXT NOT NULL,
  topic TEXT,
  pending_request_id INTEGER,
  context_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, queue_slot)
);
--> statement-breakpoint
INSERT INTO prepared_segments_new (device_id, queue_slot, segment_key, segment_json, genre, voice, ment_length, topic, pending_request_id, context_at, created_at)
SELECT device_id, 0, segment_key, segment_json, genre, voice, ment_length, topic, pending_request_id, context_at, created_at FROM prepared_segments;
--> statement-breakpoint
DROP TABLE prepared_segments;
--> statement-breakpoint
ALTER TABLE prepared_segments_new RENAME TO prepared_segments;
