DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  song_title TEXT,
  song_artist TEXT,
  video_id TEXT,
  video_title TEXT,
  created_at INTEGER NOT NULL
);
