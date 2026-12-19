ALTER TABLE messages ADD COLUMN song_audio_blob_key text;
--> statement-breakpoint
CREATE TABLE settings (
  id integer PRIMARY KEY,
  voice text,
  ment_volume real,
  song_volume real,
  autoplay integer,
  pin integer
);
