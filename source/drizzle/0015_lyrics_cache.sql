CREATE TABLE lyrics_cache (
  song_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  lines_json TEXT NOT NULL,
  translated INTEGER NOT NULL DEFAULT 0,
  instrumental INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
