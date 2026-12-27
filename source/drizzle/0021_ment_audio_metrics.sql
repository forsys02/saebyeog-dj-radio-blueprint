CREATE TABLE ment_audio_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  voice TEXT,
  text_len INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  first_sound_ms INTEGER,
  first_chunk_ms INTEGER,
  max_gap_ms INTEGER,
  total_ms INTEGER,
  failed_chunks INTEGER NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT 'ok',
  created_at INTEGER NOT NULL
);
