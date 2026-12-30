import {
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export const messages = sqliteTable("messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // dj(방송 멘트) | user(청취자) | pd(채팅창에서 답하는 PD)
  role: text("role", { enum: ["dj", "user", "pd"] }).notNull(),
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
  // 같은 구간을 재시도로 다시 공개해도 멘트가 한 번만 기록되게 하는 키.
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

// 미리 준비해 둔 다음·다다음 멘트+곡 구간(v80 큐 2칸). 곡 재생
// 중에 프리페치가 완성되면 기기별·칸(queue_slot 0=다음,
// 1=다다음)별로 한 행씩 보관해, 방송을 종료했다가 다시
// 시작해도(앱을 다시 열어도) 설정이 그대로면 새로 만들지 않고
// 바로 이어 튼다. 앞 칸이 재생 확정되면 뒤 칸 행이 0번으로
// 승격돼 FIFO 순서가 유지된다. 주제·장르·목소리·멘트 길이가
// 바뀌거나, 준비 뒤 채팅이 들어오거나, 실제로 재생되면 지운다.
export const preparedSegments = sqliteTable(
  "prepared_segments",
  {
    deviceId: text("device_id").notNull(),
    queueSlot: integer("queue_slot").notNull().default(0),
    segmentKey: text("segment_key").notNull(),
    // 구간 전체(segmentSchema 형태) JSON. 음성·전곡은 blob 키로
    // 들고 있어 꺼낼 때 URL만 새로 발급받는다.
    segmentJson: text("segment_json").notNull(),
    genre: text("genre").notNull(),
    // null이면 목소리 끄기 상태로 준비된 구간이다.
    voice: text("voice"),
    mentLength: text("ment_length").notNull(),
    topic: text("topic"),
    // PD 접수 신청곡 구간이면 그 접수 id. 접수가 바뀌면 옛
    // 준비분을 신청곡 구간으로 착각해 쓰지 않게 대조한다.
    pendingRequestId: integer("pending_request_id"),
    // 생성이 시작돼 맥락을 읽은 시각(ms). 그 뒤 채팅이 들어왔으면
    // 준비분 멘트가 그 흐름을 모르므로 낡은 것으로 본다.
    contextAt: integer("context_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.deviceId, table.queueSlot] })],
);

// PD가 채팅에서 접수한 신청곡 대기열. 지금 곡을 끊지 않고,
// 다음 멘트 구간이 이 순서대로 신청곡을 이어 튼다. 구간이 실제로
// 공개될 때(insertDj) 해당 행이 done으로 바뀐다.
export const pendingRequests = sqliteTable("pending_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  deviceId: text("device_id"),
  title: text("title").notNull(),
  artist: text("artist").notNull().default(""),
  // 접수한 청취자 원문. 멘트 맥락과 중복 접수 판단에 쓴다.
  text: text("text").notNull().default(""),
  // 접수한 채팅의 requestId. 재시도 시 같은 접수 결과를 돌려준다.
  sourceRequestId: text("source_request_id"),
  status: text("status", { enum: ["pending", "done", "failed"] })
    .notNull()
    .default("pending"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 멘트 소재 풀. 날씨·뉴스·이슈를 매 구간 수집하지 않고 한 번
// 수집·정제해 서너 건을 넣어 두고, 외부 코너가 올 때마다 하나씩
// 꺼내 쓴다. used_at이 찍힌 소재는 다시 쓰지 않고, expires_at이
// 지난 소재(날씨 3시간·뉴스/이슈 18시간)는 버린다. 풀이 비면
// 그때만 다시 수집한다.
export const mentMaterials = sqliteTable("ment_materials", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // weather | news | issue
  kind: text("kind").notNull(),
  category: text("category").notNull().default(""),
  // 정제된 소재 한 줄(날씨 요약 또는 헤드라인).
  summary: text("summary").notNull(),
  source: text("source").notNull().default(""),
  topicKey: text("topic_key").notNull().unique(),
  fetchedAt: integer("fetched_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
});

// 소재 장부. 실제로 방송에 나간 멘트의 소재를 한 줄씩 남겨,
// 같은 사연·장면·헤드라인·날씨를 다시 꺼내지 않게 한다.
// 프리페치만 되고 버려진 구간은 여기 오지 않는다.
export const mentTopics = sqliteTable("ment_topics", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  angle: text("angle").notNull().default(""),
  topicKey: text("topic_key").notNull().default(""),
  summary: text("summary").notNull(),
  segmentKey: text("segment_key").unique(),
  deviceId: text("device_id"),
  createdAt: integer("created_at").notNull(),
});

// 멘트 오디오 계측(v75). 첫 소리까지 시간·청크 간격·실패를
// 한 줄씩 남겨 설정에서 최근 평균·실패율을 본다. kind:
// playback(클라이언트 재생) | synthesis(서버 전체 합성) |
// chunk(서버 청크 합성). 멘트 본문은 저장하지 않는다.
export const mentAudioMetrics = sqliteTable("ment_audio_metrics", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  voice: text("voice"),
  textLen: integer("text_len").notNull().default(0),
  chunkCount: integer("chunk_count").notNull().default(0),
  firstSoundMs: integer("first_sound_ms"),
  firstChunkMs: integer("first_chunk_ms"),
  maxGapMs: integer("max_gap_ms"),
  totalMs: integer("total_ms"),
  failedChunks: integer("failed_chunks").notNull().default(0),
  cacheHit: integer("cache_hit").notNull().default(0),
  outcome: text("outcome").notNull().default("ok"),
  createdAt: integer("created_at").notNull(),
});
