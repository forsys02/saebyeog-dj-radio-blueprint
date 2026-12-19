ALTER TABLE messages ADD COLUMN segment_key TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_segment_key_unique ON messages (segment_key);
--> statement-breakpoint
ALTER TABLE messages ADD COLUMN client_request_id TEXT;
--> statement-breakpoint
CREATE UNIQUE INDEX messages_client_request_id_unique ON messages (client_request_id);
--> statement-breakpoint
CREATE TABLE broadcast_state (
  id integer PRIMARY KEY,
  version integer NOT NULL DEFAULT 0,
  playback_revision integer NOT NULL DEFAULT 0,
  epoch integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'idle',
  phase text NOT NULL DEFAULT 'idle',
  leader_id text,
  leader_label text,
  leader_seen_at integer,
  current_message_id integer,
  current_segment_json text,
  phase_started_at integer,
  paused_position_ms integer,
  duration_ms integer,
  resume_segment_json text,
  resume_message_id integer,
  resume_position_ms integer,
  resume_status text,
  pending_segment_json text,
  pending_base_message_id integer,
  pending_epoch integer,
  pending_created_at integer,
  generation_token text,
  generation_kind text,
  generation_owner text,
  generation_started_at integer,
  generation_seen_at integer,
  updated_at integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE broadcast_clients (
  instance_id text PRIMARY KEY,
  label text NOT NULL,
  joined integer NOT NULL DEFAULT 0,
  last_seen_at integer NOT NULL,
  joined_at integer
);
--> statement-breakpoint
CREATE TABLE chat_requests (
  user_message_id integer PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending',
  dj_message_id integer,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
