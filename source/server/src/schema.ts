import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["dj", "user"] }).notNull(),
  text: text("text").notNull(),
  songTitle: text("song_title"),
  songArtist: text("song_artist"),
  videoId: text("video_id"),
  videoTitle: text("video_title"),
  audioBlobKey: text("audio_blob_key"),
  voice: text("voice"),
  previewUrl: text("preview_url"),
  artworkUrl: text("artwork_url"),
  songAudioBlobKey: text("song_audio_blob_key"),
  // 구간 타입(로테이션 판단)과 시간대 코너. 다음 구간이 같은 틀을
  // 반복하지 않도록 최근 타입을 보고 고른다.
  segmentType: text("segment_type"),
  corner: text("corner"),
  genre: text("genre"),
  // 두 기기가 같은 구간을 동시에 공개해도 멘트가 한 번만 기록되게 하는 키.
  segmentKey: text("segment_key").unique(),
  // 채팅 재시도/동시 전송이 같은 사용자 메시지를 두 번 만들지 않게 하는 키.
  clientRequestId: text("client_request_id").unique(),
  // 멘트를 만든 기기. 기록은 양쪽에 보이지만 선곡 맥락(최근 곡·
  // 채팅)은 기기별로 갈라 서로 간섭하지 않게 한다.
  deviceId: text("device_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const savedSongs = sqliteTable("saved_songs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  artist: text("artist").notNull(),
  videoId: text("video_id").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 최근 재생한 곡 목록. 방송 기록(messages)과 따로 저장해 기록을
// 지워도 남고, 기기가 달라도 같은 목록을 본다. 선곡할 때 최근
// 50곡(중복 제거 기준) 안의 곡은 다시 고르지 않는다.
export const playedSongs = sqliteTable("played_songs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  artist: text("artist").notNull().default(""),
  // 가수|제목 정규화 키. 표기 흔들림(공백·문장부호·괄호 병기)을
  // 흡수해 같은 곡인지 비교하는 데 쓴다.
  songKey: text("song_key").notNull(),
  videoId: text("video_id"),
  // broadcast(선곡) | request(신청곡) | direct(직접 재생) | history(기존 기록 이관)
  source: text("source"),
  deviceId: text("device_id"),
  playedAt: integer("played_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 가사 캐시. 한 번 찾은 가사(한국어 번역 포함)를 곡 키로 저장해
// 다음에 가사 버튼을 누르면 외부 조회·번역 없이 바로 뜬다.
export const lyricsCache = sqliteTable("lyrics_cache", {
  songKey: text("song_key").primaryKey(),
  title: text("title").notNull(),
  artist: text("artist").notNull().default(""),
  linesJson: text("lines_json").notNull(),
  translated: integer("translated").notNull().default(0),
  // 가사 출처 음원의 길이(초). 실제 재생 음원과 길이가 다르면
  // 싱크 가사 시각을 비율로 보정하는 기준이다.
  sourceDurationSec: real("source_duration_sec"),
  instrumental: integer("instrumental").notNull().default(0),
  createdAt: integer("created_at").notNull().default(0),
});

// 청취자 설정(목소리·볼륨·토글) 한 행. 새로고침해도 유지되도록
// localStorage가 아니라 서버에 저장한다.
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  voice: text("voice"),
  mentVolume: real("ment_volume"),
  songVolume: real("song_volume"),
  autoplay: integer("autoplay"),
  pin: integer("pin"),
  genre: text("genre"),
  mentLength: text("ment_length"),
  // 화면 구성: studio(PC 2단) | mobile(모바일 폭 고정)
  layout: text("layout"),
  // 청취자가 잡아준 방송 주제. 해제/변경 전까지 모든 선곡이 이 방향을 따른다.
  topic: text("topic"),
});

// 청취자 취향 메모리. 채팅에서 드러난 선호를 한 줄씩 쌓아 선곡과
// 멘트에 가끔 반영한다. 설정 팝업에서 보고 지울 수 있다.
export const tasteNotes = sqliteTable("taste_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  note: text("note").notNull(),
  source: text("source").notNull().default("chat"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 멀티기기 싱크용 방송 예고 한 행. 먼저 듣고 있는 기기(호스트)가
// 현재 멘트/곡과 발사 시각(서버 epoch ms), 준비된 다음 멘트와 그
// 예고 발사 시각을 기록하고 하트비트로 갱신한다. 다른 기기는 이
// 기록이 있으면 상단 싱크 버튼을 띄우고, 누르면 같은 위치부터
// 따라 재생한다. 호스트가 아닌 기기의 독립 재생은 막지 않는다.
// playback_revision은 호스트 예고 순서(늦게 도착한 옛 예고 무시)다.
export const broadcastState = sqliteTable("broadcast_state", {
  id: integer("id").primaryKey(),
  version: integer("version").notNull().default(0),
  playbackRevision: integer("playback_revision").notNull().default(0),
  epoch: integer("epoch").notNull().default(0),
  status: text("status", { enum: ["idle", "live", "paused"] })
    .notNull()
    .default("idle"),
  phase: text("phase", { enum: ["idle", "ment", "song", "waiting"] })
    .notNull()
    .default("idle"),
  leaderId: text("leader_id"),
  leaderLabel: text("leader_label"),
  leaderSeenAt: integer("leader_seen_at"),
  currentMessageId: integer("current_message_id"),
  currentSegmentJson: text("current_segment_json"),
  phaseStartedAt: integer("phase_started_at"),
  pausedPositionMs: integer("paused_position_ms"),
  durationMs: integer("duration_ms"),
  resumeSegmentJson: text("resume_segment_json"),
  resumeMessageId: integer("resume_message_id"),
  resumePositionMs: integer("resume_position_ms"),
  resumeStatus: text("resume_status"),
  pendingSegmentJson: text("pending_segment_json"),
  // 준비된 다음 멘트의 예고 발사 시각(서버 epoch ms). 싱크 기기는
  // 이 시각에 맞춰 멘트를 시작하거나, 늦으면 그 위치로 점프한다.
  pendingStartsAt: integer("pending_starts_at"),
  pendingBaseMessageId: integer("pending_base_message_id"),
  pendingEpoch: integer("pending_epoch"),
  pendingCreatedAt: integer("pending_created_at"),
  generationToken: text("generation_token"),
  generationKind: text("generation_kind"),
  generationOwner: text("generation_owner"),
  generationStartedAt: integer("generation_started_at"),
  generationSeenAt: integer("generation_seen_at"),
  updatedAt: integer("updated_at").notNull().default(0),
});

// 지금 페이지를 열어 둔 기기들. 진행 기기가 나가면 다른 수신
// 기기가 이어받고, 아무도 없으면 방송을 접는 판단에 쓴다.
export const broadcastClients = sqliteTable("broadcast_clients", {
  instanceId: text("instance_id").primaryKey(),
  label: text("label").notNull(),
  joined: integer("joined").notNull().default(0),
  lastSeenAt: integer("last_seen_at").notNull(),
  joinedAt: integer("joined_at"),
});

// 동시 채팅의 DJ 답장 순서. 먼저 보낸 채팅의 답장이 먼저 방송에
// 오르고, 뒤 채팅은 그 다음에 생성돼 멘트가 겹쳐 공개되지 않는다.
export const chatRequests = sqliteTable("chat_requests", {
  userMessageId: integer("user_message_id").primaryKey(),
  requestId: text("request_id").notNull().unique(),
  status: text("status", { enum: ["pending", "processing", "done", "failed"] })
    .notNull()
    .default("pending"),
  djMessageId: integer("dj_message_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});
