ALTER TABLE messages ADD COLUMN segment_type text;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN corner text;
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN genre text;
--> statement-breakpoint
ALTER TABLE settings ADD COLUMN ment_length text;
--> statement-breakpoint
CREATE TABLE taste_notes (
  id integer PRIMARY KEY AUTOINCREMENT,
  note text NOT NULL,
  source text NOT NULL DEFAULT 'chat',
  created_at integer NOT NULL
);
