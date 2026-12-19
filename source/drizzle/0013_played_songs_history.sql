CREATE TABLE played_songs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  artist TEXT NOT NULL DEFAULT '',
  song_key TEXT NOT NULL,
  video_id TEXT,
  source TEXT,
  device_id TEXT,
  played_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO played_songs (title, artist, song_key, video_id, source, device_id, played_at)
SELECT
  song_title,
  COALESCE(song_artist, ''),
  lower(trim(COALESCE(song_artist, ''))) || '|' || lower(trim(song_title)),
  video_id,
  'history',
  device_id,
  created_at
FROM messages
WHERE role = 'dj'
  AND song_title IS NOT NULL
  AND trim(song_title) <> ''
ORDER BY id ASC;
