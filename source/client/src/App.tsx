import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type FormEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Msg = ApiResponse<typeof api, "getState">["messages"][number];
type Segment = NonNullable<ApiResponse<typeof api, "nextSegment">["segment"]>;
// 기기 ID. 기기마다 따로 재생하므로, 선곡 맥락(채팅·구간 타입)을
// 기기별로 가르는 데 쓴다. 최근 재생 목록은 기기 공통이다.
// 새로고침해도 같은 기기로 이어진다.
function makeInstanceId(): string {
  try {
    const saved = storageGet("radio-device-id");
    if (saved) return saved;
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    storageSet("radio-device-id", id);
    return id;
  } catch {
    return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}
function storageGet(k:string){try{return localStorage.getItem(k)}catch{return null}}
function storageSet(k:string,v:string){try{localStorage.setItem(k,v)}catch{}}
function storageRemove(k:string){try{localStorage.removeItem(k)}catch{}}
function deviceLabel(): string {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? "휴대폰" : "PC";
}

// v84~v86: 여자 릴리·아리아·지피코크·텐더웨이브·트랭퀼소서(분홍),
// 남자 마일스·헬리오·빈센트(하늘색). 피콜로·멜로디는 새벽에
// 경기할 목소리라 제거했고, 저장돼 있던 기기는 릴리로 전환된다.
const SERVER_VOICES = [
  { id: "lily", label: "릴리", gender: "female" },
  { id: "aria", label: "아리아", gender: "female" },
  { id: "zippy", label: "지피코크", gender: "female" },
  { id: "tender", label: "텐더웨이브", gender: "female" },
  { id: "saucer", label: "트랭퀼소서", gender: "female" },
  { id: "miles", label: "마일스", gender: "male" },
  { id: "helio", label: "헬리오", gender: "male" },
  { id: "vincent", label: "빈센트", gender: "male" },
] as const;
const TOPIC_SUGGESTIONS = [
  "굿모닝팝스처럼 팝송 가사로 영어 공부하며 곡 틀기",
  "클래식 역사 알려주며 해당 곡 틀기",
  "배철수처럼 팝송 히스토리 얘기하며 틀기",
  "오늘의 생각할 거리 얘기하며 믹스곡 틀기",
  "재즈 거장 한 명씩 소개하며 대표곡 틀기",
  "영화 OST 장면 떠올리며 틀기",
  "80·90년대 가요 추억 소환하며 틀기",
  "비 오는 날, 새벽 드라이브처럼 날씨·시간에 맞는 곡 틀기",
  "가사 속 시 같은 문장 읽어주며 틀기",
  "빌보드 1위곡 연도별 히스토리 틀기",
  "한 아티스트의 인생 따라가며 틀기",
  "세계 여행하듯 나라별 음악 틀기",
  "잠들기 전 잔잔한 피아노·보사노바 틀기",
  "록 전설들의 라이브 명장면 얘기하며 틀기",
  "한국 인디 숨은 명곡 소개하며 틀기",
  "뮤지컬·오페라 줄거리 알려주며 틀기",
  "샘플링 원곡과 리메이크, 커버 버전 비교하며 틀기",
  "오늘 날짜에 태어난 뮤지션 곡 틀기",
  "명반 한 장 통째로 해설하며 틀기",
  "라디오 사연 읽어주며 신청곡 틀기",
] as const;
type ServerVoice = (typeof SERVER_VOICES)[number]["id"];
// 기기 음성(기계소리)은 없다. 서버 목소리만 쓰고, 실패하면
// 멘트 없이 곡으로 넘어간다.
type VoiceChoice = ServerVoice | "off";

const GENRES = [
  { id: "mix", label: "🎲 믹스" },
  { id: "kpop", label: "K-POP" },
  { id: "pop", label: "POP" },
  { id: "classic", label: "Classic" },
  { id: "jazz", label: "재즈" },
  { id: "indie", label: "인디" },
  { id: "ost", label: "OST" },
] as const;
type Genre = (typeof GENRES)[number]["id"];

const MENT_LENGTHS = [
  { id: "short", label: "짧게", desc: "1문장 소개만" },
  { id: "normal", label: "보통", desc: "2~3문장" },
  { id: "long", label: "길게", desc: "4~6문장 사연" },
] as const;
type MentLength = (typeof MENT_LENGTHS)[number]["id"];

// 미리 준비해 둔 다음 멘트+곡과, 준비할 때의 선곡 기준. 방송을
// 종료해도 준비분은 버리지 않고 들고 있다가, 다음 방송 시작 때
// 주제·장르(팝송 등)·목소리·멘트 길이가 전부 그대로일 때만
// 새로 만들지 않고 바로 이어 튼다. 하나라도 바뀌면 폐기한다.
interface PreparedCriteria {
  topic: string | null;
  genre: Genre;
  voiceChoice: VoiceChoice;
  mentLength: MentLength;
}
interface PreparedEntry {
  segment: Segment;
  criteria: PreparedCriteria;
  // 준비한 시각. 날씨·뉴스·화제 멘트는 3시간 지나면 낡아 버린다.
  preparedAt: number;
}
function samePreparedCriteria(
  a: PreparedCriteria,
  b: PreparedCriteria,
): boolean {
  return (
    a.topic === b.topic &&
    a.genre === b.genre &&
    a.voiceChoice === b.voiceChoice &&
    a.mentLength === b.mentLength
  );
}

// 화면 구성 두 가지. studio: 넓은 화면에서 왼쪽 플레이어·오른쪽 멘트
// 피드의 2단 스튜디오. mobile: PC에서도 휴대폰 폭(430px)으로 가운데 고정.
// 휴대폰에서는 둘 다 한 단으로 보인다.
const LAYOUTS = [
  {
    id: "studio",
    label: "PC 2단 스튜디오",
    desc: "왼쪽 플레이어 · 오른쪽 멘트 피드",
  },
  {
    id: "mobile",
    label: "모바일 사이즈 고정",
    desc: "PC에서도 휴대폰 폭으로 가운데 고정",
  },
] as const;
type LayoutChoice = (typeof LAYOUTS)[number]["id"];

// 구간 타입 표시 이름 (서버 로테이션과 같은 키)
const SEGMENT_LABELS: Record<string, string> = {
  plain: "짧은 소개",
  story: "곡 이야기",
  artist: "가수 한 줄",
  daily: "일상에서 건지기",
  lyric: "가사 한 구절",
  listener: "청취자 취향",
  weather: "날씨 코너",
  news: "뉴스 한 줄",
  issue: "오늘의 화제",
  season: "날짜와 계절",
  corner: "시간대 코너",
  request: "신청곡",
  chat: "채팅 답장",
};

function voiceLabel(choice: VoiceChoice): string {
  if (choice === "off") return "끄기";
  return SERVER_VOICES.find((v) => v.id === choice)?.label ?? choice;
}

interface Song {
  title: string;
  artist: string;
  videoId: string | null;
  altVideoIds?: string[];
  // 멜론 TOP100 방식: Apple Music 30초 미리듣기(폴백 채널)
  previewUrl?: string | null;
  artworkUrl?: string | null;
  // 냥튜브 방식: 서버가 다운로드한 전곡 음원(소리만 모드 기본 채널)
  songAudioUrl?: string | null;
  // 서버 다운로드가 이미 실패로 끝난 곡은 다시 기다리지 않는다.
  downloadFailed?: boolean;
}

// 곡 없는 채팅 답장 멘트 뒤에 돌아갈 재생 위치.
interface ResumeState {
  song: Song;
  positionSec: number;
}

function localTimeLabel(): string {
  const now = new Date();
  return now.toLocaleString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

// 멘트 음성 최소 길이 검사 기준. 화면 멘트의 영어 병기 괄호는
// 음성으로 읽지 않으므로, 원문 글자 수로 기준을 잡으면 비틀즈처럼
// 병기가 많은 긴 멘트의 정상 음성까지 잘린 파일로 오판해 곡으로
// 건너뛸 수 있다. 실제로 읽는 글자 수 기준으로만 본다.
function expectedMentMinSec(text: string): number {
  const speechLength = text
    .replace(/\s*[(\[（【][^()\[\]（）【】]*[A-Za-z][^()\[\]（）【】]*[)\]）】]/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
  return Math.max(2, speechLength / 14);
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

type LyricLineData = ApiResponse<typeof api, "getLyrics">["lines"][number];

// 가사 출처 음원과 실제 재생 음원의 길이 차이 보정.
// - 2초 이내: 그대로
// - 10초 이내(v51): 끝 기준 역산. 각 줄 시각에 (실제 길이 -
//   원본 길이)를 더해 곡 끝을 맞추고 줄 간격은 원본 그대로
//   유지한다(비율로 늘이거나 줄이지 않음). 원본이 길면 그만큼
//   앞당기고, 짧으면 그만큼 늦춘다. 0 아래·곡 끝 너머는 클램프.
// - 10초 초과: 다른 버전일 가능성이 커서, 차이를 인트로/아웃트로
//   길이에 비례해 나눠 첫 줄·마지막 줄을 앵커로 affine 보정한다.
//   단순 비율만 쓰면 긴 인트로 버전의 첫 줄이 실제 보컬보다
//   한참 늦게 켜져 흐르기가 멈춘 것처럼 보인다. 그래도 어긋날
//   수 있어 패널에 작게 알린다(수동 ±0.5초 버튼은 되살리지 않음).
// - 45초 초과 또는 비율 0.75~1.33 밖: 싱크를 믿을 수 없어
//   색칠 없이 일반 가사로만 보여준다.
function lyricTiming(
  lines: LyricLineData[],
  actualDur: number,
  sourceDur: number | null,
): {
  map: (t: number) => number;
  mismatchSec: number | null;
  unreliable: boolean;
  // 10초 이내 차이를 끝 기준 역산으로 맞춘 경우(안내 문구용).
  endAligned: boolean;
} {
  const identity = (t: number) => t;
  if (!(actualDur > 60) || !sourceDur || !(sourceDur > 60)) {
    return { map: identity, mismatchSec: null, unreliable: false, endAligned: false };
  }
  const diff = sourceDur - actualDur;
  const mismatchSec = Math.abs(diff);
  if (mismatchSec <= 2) {
    return { map: identity, mismatchSec, unreliable: false, endAligned: false };
  }
  const ratio = actualDur / sourceDur;
  if (mismatchSec > 45 || ratio < 0.75 || ratio > 1.33) {
    return { map: identity, mismatchSec, unreliable: true, endAligned: false };
  }
  if (mismatchSec <= 10) {
    // 끝 기준 역산: 오프셋만 이동해 마지막 줄이 곡 끝에 맞고
    // 줄 간격은 원본 그대로다. 첫 줄이 0 아래로 가면 0으로,
    // 마지막 줄이 곡 끝을 넘으면 곡 끝으로 클램프한다.
    const offset = actualDur - sourceDur;
    return {
      map: (t) => Math.min(actualDur, Math.max(0, t + offset)),
      mismatchSec,
      unreliable: false,
      endAligned: true,
    };
  }
  const timed = lines.filter(
    (line): line is LyricLineData & { t: number } =>
      line.t !== null && line.text !== "",
  );
  const first = timed[0]?.t;
  const last = timed[timed.length - 1]?.t;
  if (first === undefined || last === undefined || last <= first) {
    return { map: (t) => t * ratio, mismatchSec, unreliable: false, endAligned: false };
  }
  const intro = Math.max(0, first);
  const outro = Math.max(0, sourceDur - last);
  const introShare = intro + outro > 0 ? intro / (intro + outro) : 0.5;
  const mappedFirst = Math.max(0, first - diff * introShare);
  const mappedOutro = Math.max(0, outro - diff * (1 - introShare));
  const mappedLast = Math.max(mappedFirst, actualDur - mappedOutro);
  const slope = (mappedLast - mappedFirst) / (last - first);
  if (!(slope >= 0.8 && slope <= 1.25)) {
    return { map: (t) => t * ratio, mismatchSec, unreliable: false, endAligned: false };
  }
  return {
    map: (t) => Math.max(0, mappedFirst + (t - first) * slope),
    mismatchSec,
    unreliable: false,
    endAligned: false,
  };
}

// YouTube 임베드 API(postMessage 명령·상태 수신)는 origin 파라미터가
// 부모 오리진과 맞아야 동작한다. 샌드박스 프레임에서는 origin이 "null"이라
// 그대로 넣으면 오히려 API가 막히므로, 실제 http(s) 오리진일 때만 넣는다.
const EMBED_ORIGIN =
  typeof window !== "undefined" && window.location.origin.startsWith("http")
    ? window.location.origin
    : "";

// 방송 버전. 설정 팝업 제목 옆에 표시되며, 기능을 고칠 때마다
// 설계도 버전과 함께 하나씩 올린다.
const APP_VERSION = "v90";

// 설정 최하단 초대 광고 바로 위 배포주소 카드. 친구가 이 주소를
// 자기 Muse에게 주고 설치를 부탁할 수 있게 눈에 보이게 둔다.
const RADIO_BLUEPRINT_URL =
  "https://forsys02.github.io/saebyeog-dj-radio-blueprint/";
const RADIO_REPO_URL =
  "https://github.com/forsys02/saebyeog-dj-radio-blueprint";

// 설정의 「라디오 브라우저로 열기 (블투제어)」 링크 (v79 단순화).
// 우회 기술(intent/googlechrome/open.html 경유/폴백 버튼 쌍)은
// 2026-12-30 사용자 지시로 전부 제거했다. 단순 링크로 뮤즈 내장
// 브라우저에서 열리면, 점점점 메뉴로 삼성브라우저 등 외부
// 브라우저로 넘기는 것은 사용자가 한다.
const RADIO_BROWSER_URL =
  "https://muse.ai/library/artifacts/saebyeog-dj-radio";

// 오디오 포커스 획득(v72). 방송 시작·재생 재개 탭(사용자 제스처)
// 안에서 동기적으로 불러, 첫 멘트 생성을 기다리는 동안에도 다른
// 플레이어/카플레이가 멈추고 이 라디오가 지금 재생 중으로 잡히게
// 한다. 웹에서 가능한 범위는 여기까지다:
// - navigator.audioSession.type="playback" (iOS 사파리·카플레이:
//   독점 재생 카테고리라 다른 앱 소리를 멈춘다)
// - MediaSession 메타데이터 + playbackState="playing"을 제스처
//   안에서 먼저 세운다(안드로이드 크롬·블루투스·차량 화면이
//   이 세션을 지금 재생으로 본다). 곡 제목은 아래 메타데이터
//   이펙트가 곧바로 실제 곡으로 갈아 끼운다.
// 핸들러는 nexttrack 하나만 유지한다. play/pause 핸들러를
// 재도입하면 브라우저 기본 재생/일시정지를 가로채 배경재생이
// 깨졌던 이력(2026-12-18 롤백)이 있어 넣지 않는다. 무음 루프도
// 만들지 않는다. 실제 소리는 시작 제스처 안의 오프닝 배경음과
// unlockAudio의 요소 재생이 이어받는다.
function claimAudioFocus() {
  try {
    const audioSession = (
      navigator as Navigator & { audioSession?: { type: string } }
    ).audioSession;
    if (audioSession) audioSession.type = "playback";
  } catch {
    // 미지원 브라우저에서는 조용히 무시한다.
  }
  try {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: "새벽 DJ 라디오",
      artist: "새벽 DJ",
      album: "새벽 DJ 라디오",
    });
    navigator.mediaSession.playbackState = "playing";
  } catch {
    // 메타데이터 실패가 재생을 막으면 안 된다.
  }
}

// 저장 판정용 곡 표기 정규화(서버 normalizeSongPart와 같은 규칙).
// 같은 곡이라도 공식 음원·MV·Topic 등 videoId가 달라질 수 있어,
// 저장 여부는 videoId만이 아니라 제목·가수로도 대조한다.
function normalizeSongPart(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/i, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function savedSongKey(artist: string, title: string): string {
  return `${normalizeSongPart(artist)}|${normalizeSongPart(title)}`;
}

function isSameSavedSong(
  a: { title: string; artist: string; videoId?: string | null },
  b: { title: string; artist: string; videoId?: string | null },
): boolean {
  if (a.videoId && b.videoId && a.videoId === b.videoId) return true;
  const titleA = normalizeSongPart(a.title);
  const titleB = normalizeSongPart(b.title);
  if (!titleA || !titleB) return false;
  const artistA = normalizeSongPart(a.artist);
  const artistB = normalizeSongPart(b.artist);
  const artistCompatible =
    !artistA ||
    !artistB ||
    artistA === artistB ||
    artistA.includes(artistB) ||
    artistB.includes(artistA);
  if (!artistCompatible) return false;
  if (titleA === titleB) return true;
  return (
    Math.min(titleA.length, titleB.length) >= 3 &&
    (titleA.includes(titleB) || titleB.includes(titleA))
  );
}

// YouTube 플레이어 상태 코드
const YT_ENDED = 0;
const YT_PLAYING = 1;
const YT_PAUSED = 2;
const YT_BUFFERING = 3;
const YT_CUED = 5;

export function App() {
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ["state"], queryFn: () => api.getState({}) });
  const messages: Msg[] = state.data?.messages ?? [];
  const savedSongs = state.data?.savedSongs ?? [];
  const canSaveSongs = state.data?.canSaveSongs ?? true;
  const tasteNotes = state.data?.tasteNotes ?? [];
  // 최근 재생한 곡(최신순 최대 50곡). 이 목록 안의 곡은 선곡에서
  // 다시 고르지 않는다. 직접 신청한 곡만 예외다.
  const recentPlayed = state.data?.recentPlayed ?? [];
  const [tasteInput, setTasteInput] = useState("");
  // 청취자가 잡아준 방송 주제. localStorage는 첫 화면 캐시이고,
  // 실제 기준은 서버에 저장돼 앱을 다시 열어도 이어받는다.
  const [topic, setTopicState] = useState<string | null>(() =>
    storageGet("radio-topic"),
  );
  const [topicInput, setTopicInput] = useState("");
  const [showTopicPicker, setShowTopicPicker] = useState(false);
  useEffect(() => {
    if (topic) storageSet("radio-topic", topic);
    else storageRemove("radio-topic");
  }, [topic]);
  // 저장 직후 서버 재조회가 끝나기 전에도 버튼이 즉시 바뀌게
  // 낙관적 상태를 들고 있는다. 재조회가 끝나면 걷어낸다.
  const [savedOverrides, setSavedOverrides] = useState<
    Record<string, boolean>
  >({});
  const isSavedSong = (song: {
    title: string;
    artist: string;
    videoId?: string | null;
  }): boolean => {
    const key = savedSongKey(song.artist, song.title);
    if (key in savedOverrides) return savedOverrides[key] ?? false;
    if (song.videoId && `vid:${song.videoId}` in savedOverrides) {
      return savedOverrides[`vid:${song.videoId}`] ?? false;
    }
    return savedSongs.some((s) => isSameSavedSong(song, s));
  };
  const [showSaved, setShowSaved] = useState(false);
  // 목소리·방송 종류(장르)는 상단 버튼 하나로 합치고 팝업에서 고른다.
  // 모바일에서 칩 두 줄이 멘트 공간을 잡아먹던 문제 해결.
  const [showSettings, setShowSettings] = useState(false);
  // 설정 맨 아래 제작자 초대코드 복사 상태. 터치 한 번으로 복사되고
  // 잠시 뒤 원래 안내로 돌아간다.
  const [inviteCopyState, setInviteCopyState] = useState<
    "idle" | "copied" | "failed"
  >("idle");
  const inviteCopyTimerRef = useRef<number | null>(null);
  // 배포주소 복사 상태. 초대코드와 따로 둬 서로 피드백이 섞이지 않는다.
  const [blueprintCopyState, setBlueprintCopyState] = useState<
    "idle" | "copied" | "failed"
  >("idle");
  const blueprintCopyTimerRef = useRef<number | null>(null);
  // 가사: 평소에는 보이지 않고, 곡 행 저장 버튼 왼쪽 가사 버튼을
  // 눌렀을 때만 멘트 피드 자리에 눈으로만 표시한다. DJ 멘트 음성으로
  // 읽지 않으며, 재생 동작은 건드리지 않는다. 새로고침하면
  // 다시 숨은 상태로 시작한다(저장하지 않음).
  const [showLyrics, setShowLyrics] = useState(false);
  // 설정 팝업·가사 패널 뒤로가기 가드. 열 때 history 항목을 하나
  // 쌓아 두면 휴대폰 백 버튼/브라우저 뒤로가기가 앱을 빠져나가
  // 노래를 끊는 대신 그 항목만 소비하고, popstate에서 맨 위
  // 오버레이만 닫는다(설정이 가사 위에 있으면 설정 먼저, 다음
  // 백 버튼에 가사). ✕·바깥 탭·Esc·패널 안 동작으로 닫을 때는
  // 쌓은 항목을 history.back()으로 걷어내 다음 뒤로가기가 한 번
  // 헛돌지 않게 한다. 방송 재생/큐 상태는 건드리지 않는다.
  type OverlayKind = "settings" | "lyrics";
  const overlayOpenRef = useRef<Record<OverlayKind, boolean>>({
    settings: false,
    lyrics: false,
  });
  // 지금 쌓아 둔 history 항목의 표식. 항목이 없으면 null.
  const overlayTokenRef = useRef<Record<OverlayKind, string | null>>({
    settings: null,
    lyrics: null,
  });
  // 쌓은 순서. 맨 뒤가 화면 맨 위 오버레이라 백 버튼이 먼저 닫는다.
  const overlayStackRef = useRef<OverlayKind[]>([]);
  const overlaySeqRef = useRef(0);
  // 우리가 닫으면서 호출한 history.back()의 popstate를 기다리는 중.
  // 이 popstate는 사용자의 뒤로가기가 아니므로 오버레이를 다시
  // 닫지 않고, 닫자마자 다시 연 경우에만 가드 항목을 다시 쌓는다.
  const overlayClosingPopRef = useRef(false);
  const pushOverlayHistory = (kind: OverlayKind) => {
    const token = `${kind}-${Date.now()}-${++overlaySeqRef.current}`;
    overlayTokenRef.current[kind] = token;
    overlayStackRef.current.push(kind);
    const prev =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    window.history.pushState(
      {
        ...prev,
        [kind === "settings" ? "radioSettings" : "radioLyrics"]: token,
      },
      "",
    );
  };
  const setOverlayVisible = (kind: OverlayKind, visible: boolean) => {
    if (kind === "settings") setShowSettings(visible);
    else setShowLyrics(visible);
  };
  const openOverlay = (kind: OverlayKind) => {
    if (overlayOpenRef.current[kind]) return;
    overlayOpenRef.current[kind] = true;
    setOverlayVisible(kind, true);
    // 직전 닫기의 history.back()가 아직 처리 중이면 지금 쌓은
    // 항목이 그 뒤로가기에 지워진다. 쌓는 건 popstate 쪽에서 한다.
    if (!overlayClosingPopRef.current) pushOverlayHistory(kind);
  };
  // 화면 버튼(✕·바깥 탭·Esc·토글)으로 닫기. 맨 위 항목일 때만
  // history.back()으로 걷어낸다. 아래 항목이면(설정 팝업이 가사를
  // 덮은 상태에선 닿을 수 없는 경로) 항목을 남겨 둬도 다음
  // 뒤로가기가 그 항목만 소비하고 아무것도 닫지 않는다.
  const closeOverlay = (kind: OverlayKind) => {
    if (!overlayOpenRef.current[kind]) return;
    overlayOpenRef.current[kind] = false;
    setOverlayVisible(kind, false);
    const token = overlayTokenRef.current[kind];
    overlayTokenRef.current[kind] = null;
    const stack = overlayStackRef.current;
    const idx = stack.lastIndexOf(kind);
    if (idx >= 0) stack.splice(idx, 1);
    if (!token || overlayClosingPopRef.current) return;
    if (idx === stack.length) {
      overlayClosingPopRef.current = true;
      window.history.back();
    }
  };
  const openSettings = () => openOverlay("settings");
  const closeSettings = () => closeOverlay("settings");
  // 인앱 WebView에서 Clipboard API가 막힐 수 있어 임시
  // textarea + execCommand 폴백까지 둔다.
  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      ta.remove();
      return copied;
    }
  };
  // 제작자 초대코드 복사.
  const copyInviteCode = async () => {
    const copied = await copyText("TGT4YH");
    setInviteCopyState(copied ? "copied" : "failed");
    if (inviteCopyTimerRef.current !== null) {
      window.clearTimeout(inviteCopyTimerRef.current);
    }
    inviteCopyTimerRef.current = window.setTimeout(() => {
      setInviteCopyState("idle");
      inviteCopyTimerRef.current = null;
    }, 2500);
  };
  // 배포주소 복사.
  const copyBlueprintUrl = async () => {
    const copied = await copyText(RADIO_BLUEPRINT_URL);
    setBlueprintCopyState(copied ? "copied" : "failed");
    if (blueprintCopyTimerRef.current !== null) {
      window.clearTimeout(blueprintCopyTimerRef.current);
    }
    blueprintCopyTimerRef.current = window.setTimeout(() => {
      setBlueprintCopyState("idle");
      blueprintCopyTimerRef.current = null;
    }, 2500);
  };
  const openLyrics = () => openOverlay("lyrics");
  const closeLyrics = () => closeOverlay("lyrics");
  useEffect(() => {
    const onPopState = () => {
      if (overlayClosingPopRef.current) {
        // 우리가 닫으면서 부른 back()의 도착. 그 사이 다시 열었거나
        // 다른 오버레이를 연 상태면 사라진 가드 항목을 다시 쌓아
        // 백 버튼을 막는다(가사 먼저, 설정이 그 위).
        overlayClosingPopRef.current = false;
        (["lyrics", "settings"] as OverlayKind[]).forEach((kind) => {
          if (overlayOpenRef.current[kind] && !overlayTokenRef.current[kind]) {
            pushOverlayHistory(kind);
          }
        });
        return;
      }
      // 사용자의 뒤로가기. 맨 위 오버레이만 닫고 방송·노래는
      // 그대로 둔다. 쌓았던 항목은 이 뒤로가기가 이미 소비했으므로
      // back()을 또 부르지 않는다.
      const top = overlayStackRef.current[overlayStackRef.current.length - 1];
      if (!top) return;
      overlayStackRef.current.pop();
      overlayOpenRef.current[top] = false;
      overlayTokenRef.current[top] = null;
      setOverlayVisible(top, false);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
    // pushOverlayHistory·setOverlayVisible은 ref와 setState만 읽는
    // 안정적인 동작이라 의존성에서 뺀다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 설정을 열 때 글자 입력칸으로 포커스가 넘어가면 모바일 키보드가
  // 저절로 열린다. 입력칸을 직접 누르거나 Tab으로 이동한 경우에만
  // 포커스를 허용하고, 그 밖의 자동 포커스는 바로 뗀다.
  const settingsInputIntentAtRef = useRef(0);
  // 설정 팝업 스크롤 영역. 열릴 때는 항상 맨 위(방송 설정 제목·
  // DJ 목소리)부터 보여야 한다. 자동 포커스가 중간 입력칸으로
  // 스크롤시켜 놓으면 blur만으로는 위치가 돌아오지 않으므로,
  // 열릴 때와 자동 포커스를 뗄 때 맨 위로 되돌린다.
  const settingsScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollSettingsToTop = () => {
    if (settingsScrollRef.current) settingsScrollRef.current.scrollTop = 0;
  };
  const markSettingsInputIntent = () => {
    settingsInputIntentAtRef.current = Date.now();
  };
  const guardSettingsInputFocus = (e: ReactFocusEvent<HTMLInputElement>) => {
    if (Date.now() - settingsInputIntentAtRef.current > 1000) {
      e.currentTarget.blur();
      // 브라우저가 포커스된 입력칸으로 스크롤한 뒤에 도착할 수
      // 있어, 다음 프레임과 잠시 뒤 한 번 더 맨 위로 맞춘다.
      scrollSettingsToTop();
      requestAnimationFrame(scrollSettingsToTop);
      window.setTimeout(scrollSettingsToTop, 80);
    }
  };

  // broadcasting = 이 기기에서 방송이 켜져 있는 상태. 기기마다
  // 따로 재생되며, 다른 기기 실행 상태와 간섭하지 않는다.
  // 멘트 기록만 공유돼 양쪽 피드에 보인다.
  const [broadcasting, setBroadcasting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playerLabel, setPlayerLabel] = useState("대기 중");
  const [speaking, setSpeaking] = useState(false);
  // 멘트 일시정지: 재생/일시정지 버튼은 지금 실제로 나가는 소리를
  // 멈춘다. 멘트 중이면 멘트 위치를 얼려 두고, 다시 누르면 그
  // 위치부터 이어진다(곡으로 넘어가지 않는다).
  const [mentPaused, setMentPausedState] = useState(false);
  const mentPausedRef = useRef(false);
  const mentPauseStartedAtRef = useRef(0);
  const setMentPaused = useCallback((v: boolean) => {
    mentPausedRef.current = v;
    setMentPausedState(v);
  }, []);
  // 멘트가 지금 어느 채널로 나가는지. WebAudio는 AudioContext를
  // suspend해 얼리고, <audio> 폴백은 요소 자체를 pause한다.
  const mentChannelRef = useRef<"webaudio" | "element" | null>(null);
  // 지금 세대 멘트 재생이 실제로 진행 중인지. 기록 멘트 다시 듣기·
  // 목소리 미리듣기가 방송 멘트를 끊으면 방송 구간이 그 멘트가
  // 끝날 때까지 기다렸다가 자기 멘트를 다시 틀게 하는 기준이다.
  const mentActiveRef = useRef(false);
  // <audio> 폴백 멘트를 일시정지 중에 준비만 해 둔 경우, 재개
  // 순간 실제로 play를 시작하는 콜백.
  const mentPendingBeginRef = useRef<(() => void) | null>(null);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [showVideo, setShowVideo] = useState(false);
  const [current, setCurrent] = useState<Song | null>(null);
  // 가사 버튼을 누른 곡. 피드 곡 행의 저장 버튼 왼쪽 가사 버튼으로
  // 그 곡 가사를 멘트 자리에 띄운다.
  const [lyricsTarget, setLyricsTarget] = useState<{
    title: string;
    artist: string;
  } | null>(null);
  const [lyrics, setLyrics] = useState<{
    key: string;
    data: ApiResponse<typeof api, "getLyrics">;
  } | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsRetry, setLyricsRetry] = useState(0);
  const lyricsCacheRef = useRef(
    new Map<string, ApiResponse<typeof api, "getLyrics">>(),
  );
  const lyricsScrollRef = useRef<HTMLDivElement | null>(null);
  // 청취자가 가사를 직접 스크롤하면 잠시 자동 따라가기를 멈춘다.
  const lyricsManualUntilRef = useRef(0);
  // 재생 중인 곡 가사는 뒤에서 미리 받아 캐시만 데워 둔다. 표시는
  // 가사 버튼을 눌렀을 때만 하고, 미리 받기는 화면에 아무것도
  // 띄우지 않는다. 버튼을 누르는 순간 바로 뜨게 하기 위해서다.
  const lyricsWarmedRef = useRef(new Set<string>());
  // 가사 싱크 전용 시계. 재생바(progress)는 1초 단위라 가사 줄이
  // 늦게 따라가므로, 가사가 열려 있을 때만 실제 재생 위치
  // (audio.currentTime)를 100ms마다 직접 읽는다.
  const [lyricPos, setLyricPos] = useState(0);
  // 가사 흐르기 stop: 켜면 자동 스크롤(따라가기)과 현재 줄 강조를
  // 그 자리에 얼리고 직접 스크롤해 볼 수 있다. 곡 재생은 그대로다.
  // 다시 켜면(흐르기 재개) 현재 재생 위치 줄로 복귀해 따라간다.
  const [lyricsFlowStopped, setLyricsFlowStopped] = useState(false);
  // stop 순간의 현재 줄. stop 중에는 강조도 이 줄에 얼려 둬서
  // 스크롤뿐 아니라 강조 이동까지 멈춘 것으로 보이게 한다.
  const [lyricsFrozenIdx, setLyricsFrozenIdx] = useState(-1);
  // v52 수동 싱크 오프셋(초). stop 상태에서 「여기부터흐르기」를
  // 누르면 동결 줄이 그 순간의 현재 줄이 되도록 잡는다. 곡 키와
  // 함께 들고 있어 같은 곡 재생 동안 패널을 닫았다 열어도
  // 유지되고, 곡이 바뀌면 초기화된다. 「흐르기」 재개도 초기화.
  const [lyricsManualOffset, setLyricsManualOffset] = useState<{
    key: string;
    sec: number;
  } | null>(null);
  // 자동 스크롤 이펙트가 재렌더 타이밍과 무관하게 stop을 보게
  // 하는 동기 거울. 토글 순간 바로 갱신된다.
  const lyricsFlowStoppedRef = useRef(false);
  // 패널을 새로 열거나 곡이 바뀐 첫 스크롤은 부드럽게 흘러가지
  // 않고 현재 줄로 즉시 점프한다. 어느 곡까지 초기화했는지와
  // 직전 활성 줄·stop 상태를 기억해 점프/부드러운 이동을 가른다.
  const lyricsScrollInitKeyRef = useRef("");
  const lyricsPrevActiveRef = useRef(-999);
  const lyricsPrevFlowStoppedRef = useRef(false);
  // 실제 길이와 10초 넘게 다른 가사를 이미 그 길이로 다시
  // 찾아본 곡. 같은 길이로 열 때마다 재검색하지 않되, 길이가
  // 달라지면(다른 음원) 다시 찾는다.
  const lyricsDurationAttemptRef = useRef(new Map<string, number>());
  // autoplay=false는 일시정지 중에 화면 보기로 바꿀 때 쓴다. 영상을
  // 그 위치에 띄워만 두고, 재생 버튼을 눌러야 소리와 함께 움직인다.
  const [embed, setEmbed] = useState<{
    id: string;
    nonce: number;
    startSec: number;
    autoplay?: boolean;
  } | null>(null);
  const [progress, setProgress] = useState({ cur: 0, dur: 0 });
  const [chatText, setChatText] = useState("");
  // 모바일 키보드 높이. 인앱 WebView에서는 키보드가 올라와도
  // h-dvh가 줄지 않아 입력창이 키보드에 가려 글자가 겹쳤다
  // (2026-12-19 지적). visualViewport로 키보드가 차지한 만큼
  // 화면 아래를 비워 입력창이 키보드 위에 보이게 한다.
  // v44: 그 여백만큼 피드 자리가 줄 때 피드가 최소 높이로
  // 강제돼 입력창 위로 넘치던 겹침까지 함께 막는다. 루트에
  // --kb-inset을 내려 theme.css가 키보드 열림 컴팩트 모드
  // (플레이어 영역 높이 캡, 시각적 클립만)로 피드 자리를
  // 보장하고, 피드 자체는 min-h-0 + overflow-hidden으로
  // 어떤 높이에서도 입력창을 침범하지 않는다.
  const [keyboardInset, setKeyboardInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      const inset = Math.round(
        window.innerHeight - vv.height - vv.offsetTop,
      );
      // 주소창 접힘 같은 작은 변화는 키보드로 보지 않는다.
      setKeyboardInset(
        inset > 80
          ? Math.min(inset, Math.round(window.innerHeight * 0.6))
          : 0,
      );
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  const [previewing, setPreviewing] = useState(false);
  // 멘트/노래 볼륨. 멘트 음성이 곡보다 작게 들려 기본값을 멘트 쪽으로
  // 올려 맞추고, 멘트는 150%까지 부스트할 수 있다.
  const [mentVolume, setMentVolume] = useState(() => {
    const saved = Number(storageGet("radio-ment-volume"));
    return Number.isFinite(saved) && saved > 0 ? Math.min(1.5, saved) : 1.25;
  });
  const [songVolume, setSongVolume] = useState(() => {
    const saved = Number(storageGet("radio-song-volume"));
    return Number.isFinite(saved) && saved > 0 ? Math.min(1, saved) : 0.65;
  });
  // 소리 켜기가 자동재생 정책에 막히면 플레이어 위에 탭 버튼을 띄운다.
  const [needSoundTap, setNeedSoundTapState] = useState(false);
  const needSoundTapRef = useRef(false);
  const setNeedSoundTap = useCallback((v: boolean) => {
    needSoundTapRef.current = v;
    setNeedSoundTapState(v);
  }, []);
  // 다음·다다음 멘트 프리페치 큐 상태 표시 (헤더 "다음 멘트 …" 뒤에 붙는다)
  const [nextMentState, setNextMentState] = useState("");
  // 다음곡 추천 준비 중 표시. 준비되는 동안 현재 곡은 계속 재생된다.
  const [nextPreparing, setNextPreparing] = useState(false);
  // 지금 멘트 중인 구간을 피드에 먼저 올린 임시 행. 프리페치 구간은
  // 기록 저장(revealSegment)과 피드 재조회가 끝나기 전에 멘트 재생이
  // 시작돼, 서버가 느리면 소리만 먼저 나가고 글자가 늦게 올라왔다.
  // 멘트 시작 순간 이 행으로 글자를 먼저 보여주고, 실제 기록이
  // 도착하면 같은 텍스트를 보고 걷어낸다.
  const [pendingMent, setPendingMent] = useState<Msg | null>(null);
  // 내가 쓴 채팅의 낙관적 말풍선. 전송 즉시 피드에 먼저 붙이고,
  // 화면에 실제로 그려진 뒤에야 PD 응답 준비를 시작한다. 서버
  // 기록이 같은 clientRequestId로 도착하면 그쪽으로 교체된다.
  const [optimisticChats, setOptimisticChats] = useState<Msg[]>([]);
  // "PD가 읽고 있어요…" 표시. 내 말풍선이 페인트된 뒤에만 켠다.
  const [pdReading, setPdReading] = useState(false);
  // 연달아 보낸 채팅의 순차 처리 큐와 남은 개수. 각 글은 먼저
  // 표시되고 PD 답장은 보낸 순서를 지킨다.
  const chatQueueRef = useRef<Promise<void>>(Promise.resolve());
  const chatQueueCountRef = useRef(0);
  const optimisticSeqRef = useRef(0);
  // 방송국이라 자동재생(멘트 뒤 곡 시작)과 연속재생(곡 끝나면 다음
  // 멘트+곡)은 항상 ON이다. 토글 없이 상시 동작한다.
  const [genre, setGenre] = useState<Genre>(() => {
    const saved = storageGet("radio-genre");
    return GENRES.some((g) => g.id === saved) ? (saved as Genre) : "mix";
  });
  const [mentLength, setMentLength] = useState<MentLength>(() => {
    const saved = storageGet("radio-ment-length");
    return MENT_LENGTHS.some((m) => m.id === saved) ? (saved as MentLength) : "normal";
  });
  const [layout, setLayout] = useState<LayoutChoice>(() =>
    storageGet("radio-layout") === "mobile" ? "mobile" : "studio",
  );
  const [voiceChoice, setVoiceChoice] = useState<VoiceChoice>(() => {
    const saved = storageGet("radio-voice-choice");
    // 옛 저장값 "device"(기기 음성)는 버리고 기본 목소리로 간다.
    if (
      saved === "off" ||
      SERVER_VOICES.some((v) => v.id === saved)
    ) {
      return saved as VoiceChoice;
    }
    return storageGet("radio-voice") === "off" ? "off" : "lily";
  });

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const playerStateRef = useRef(-1);
  const timeRef = useRef({ cur: 0, dur: 0 });
  const mutedRef = useRef(false);
  const candidatesRef = useRef<string[]>([]);
  const loadedIdRef = useRef<string | null>(null);
  const currentSongRef = useRef<Song | null>(null);
  const watchdogRef = useRef<number[]>([]);
  const userPausedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // 채팅 입력 포커스 여부와 직전 키보드 높이. 키보드가 열리고
  // 닫히는 동안 피드 맨 아래(마지막 멘트)가 입력창 위에
  // 보이도록 다시 고정하는 판단에 쓴다(v44).
  const chatFocusedRef = useRef(false);
  const prevKeyboardInsetRef = useRef(0);
  // 다음 멘트 프리페치 큐 2칸(v80 세마포어 2): [0]=다음,
  // [1]=다다음 멘트·곡 쌍. 멘트 첫 소리·곡 재생 시작과 동시에
  // 준비를 시작해, 곡이 끝나는 시점에 멘트가 바로 이어지고
  // 다음곡을 연달아 눌러도 다다음까지 즉시 전환된다. 생성은
  // 한 번에 하나씩 순서대로 채운다(앞 칸 완성 뒤 뒤 칸 시작).
  // 그래야 뒤 칸 선곡이 앞 칸 곡을 피할 수 있고, 멘트-곡 쌍의
  // FIFO 순서가 완성 순서와 무관하게 보장된다. 앞 칸을 소비하면
  // 뒤 칸(완성분·생성 중 모두)이 앞으로 당겨지고, 빈 뒤 칸을
  // 다시 채운다. 준비한 시점의 선곡 기준(주제·장르·목소리·멘트
  // 길이)을 함께 들고 있어, 기준이 바뀌면 옛 기준으로 준비된
  // 멘트·곡을 꺼내 쓰지 않고 2칸 전부 폐기한다. 방송 종료만으로는
  // 버리지 않는다. 다음 방송 시작 때 기준이 그대로면 준비된
  // 멘트·곡을 바로 이어 튼다(서버 DB 보관분도 같은 규칙이라 앱을
  // 다시 열어도 이어진다).
  const prefetchQueueRef = useRef<(PreparedEntry | null)[]>([null, null]);
  // 채팅이 들어와 준비분을 새 맥락으로 다시 만드는 동안 남겨 두는
  // 옛 준비분. 재생성이 곡 종료 전에 끝나면 새 준비분이 이걸
  // 대체하고, 못 끝나면 곡 종료 전환을 늦추지 않게 이걸 쓴다.
  const fallbackPrefetchRef = useRef<PreparedEntry | null>(null);
  // PD 답장 대기 중에는 다음 멘트를 새로 준비하지 않는다. PD가
  // 신청곡을 접수하거나 주제를 고정하면 다음 멘트가 그 방향으로
  // 만들어져야 하는데, 답장 전에 준비를 시작하면 옛 방향 구간이
  // 먼저 잡혀 신청곡·주제가 한 곡 뒤로 밀린다. 이미 준비된
  // 구간은 일반 대화 답장이면 그대로 쓰고, 접수·주제 변경이면
  // 답장 도착 시점에 버린다.
  const chatPendingRef = useRef(false);
  // PD 접수·주제 변경 세대. 구간 생성 중에 PD가 신청곡을 접수하거나
  // 주제를 바꾸면, 생성 중이던 옛 방향 구간을 버리고 다시 만든다.
  const pdSeqRef = useRef(0);
  const prefetchPromiseQueueRef = useRef<(Promise<Segment | null> | null)[]>([
    null,
    null,
  ]);
  // 세대 토큰: 사용자 개입(다음곡/채팅/종료/목소리 변경 등)으로 버려진
  // 프리페치가 뒤늦게 도착해 방송에 끼어드는 것을 막는다.
  const prefetchGenRef = useRef(0);
  // 칸별 마지막 실패 시각. 앞 칸은 기존 8초, 뒤 칸은 8.5초
  // 뒤에 다시 시도한다(뒤 칸 실패가 앞 칸 전환을 늦추지 않게
  // 간격을 조금 더 둔다).
  const prefetchFailAtRef = useRef<number[]>([0, 0]);
  // 큐 상태로 헤더 문구를 다시 계산한다. 다음 준비 완료 뒤에는
  // 다다음 준비 중/완료까지 보여준다.
  const refreshNextMentState = useCallback(() => {
    const [front, back] = prefetchQueueRef.current;
    const [frontPromise, backPromise] = prefetchPromiseQueueRef.current;
    if (front && back) {
      setNextMentState("준비 완료"); 
    } else if (front) {
      setNextMentState("준비 완료");
    } else if (
      frontPromise ||
      backPromise ||
      // 앞 칸 소비 직후 뒤 칸 채우기가 시작되기 전 짧은 틈에도
      // 준비 중인 것으로 보여준다.
      (broadcastingRef.current &&
        (phaseRef.current === "ment" || phaseRef.current === "song"))
    ) {
      setNextMentState("준비 중");
    } else {
      setNextMentState("");
    }
  }, []);
  // 앞 칸 완성 직후 뒤 칸 채우기를 깨우는 자기 참조.
  const startPrefetchRef = useRef<((force?: boolean) => void) | null>(null);
  // v45: 곡 timeupdate(미디어 이벤트)에서 다음 구간 준비를 다시
  // 깨우는 마지막 시각. 화면 꺼짐에서는 인터벌 안전망이
  // 스로틀링되지만 timeupdate는 곡이 흐르는 한 계속 온다.
  const lastBgKickAtRef = useRef(0);
  // 프리페치된 멘트 음성은 미리 디코딩해 둔다. 곡 종료 시점에
  // fetch+디코딩 지연 없이 바로 멘트가 시작된다.
  const mentBufferCacheRef = useRef(new Map<string, Promise<AudioBuffer | null>>());
  // 전곡 음원 준비 캐시. 곡이 정해지는 순간(프리페치 완료·구간 도착·
  // 채팅 답장 도착) 다운로드 호출과 바이트 받기를 시작해, 멘트가
  // 끝나는 시점에는 재생만 하면 되게 한다. videoId 단위로 공유해
  // 같은 곡을 두 번 부르지 않는다.
  const songPrepRef = useRef(new Map<string, Promise<string | null>>());
  const songBlobUrlRef = useRef(new Map<string, string>());
  const songPreloadingRef = useRef(new Set<string>());
  const endedTimerRef = useRef<number | null>(null);
  const justUnmutedAtRef = useRef(0);
  // 플레이어가 postMessage에 응답했는지. 핸드셰이크 반복 전송의 종료 조건.
  const playerReadyRef = useRef(false);
  // 미리듣기 오디오 채널 (멜론 방식). 유튜브 임베드와 동시에 울리지 않는다.
  const songAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewModeRef = useRef(false);
  // 지금 오디오 채널이 전곡인지 30초 미리듣기인지(라벨·폴백 판단)
  const fullSongRef = useRef(false);
  // 미리듣기로 떨어진 곡은 끝나는 시점에 전곡이 준비됐으면 전곡으로
  // 이어 튼다. 같은 재생에서 두 번 승격하지 않게 곡을 기억한다.
  const previewUpgradeDoneRef = useRef<string | null>(null);
  // 전곡 준비(비동기 다운로드) 중 곡이 바뀌면 늦게 도착한 재생을 버린다.
  const playTokenRef = useRef(0);
  const showVideoRef = useRef(false);
  // 다음곡 준비 세대. 종료/채팅/다른 곡 재생 등 개입 시 준비를 취소한다.
  const nextPreparingRef = useRef(false);
  const nextPrepGenRef = useRef(0);
  // 이 기기 방송 진행 상태. 다른 기기와 공유하지 않는다.
  const instanceIdRef = useRef(makeInstanceId());
  const deviceLabelRef = useRef(deviceLabel());
  const broadcastingRef = useRef(false);
  // 이 기기 방송 단계: idle | ment | song | paused
  const phaseRef = useRef<"idle" | "ment" | "song" | "paused">("idle");
  const currentSegmentRef = useRef<Segment | null>(null);
  const mentPhaseStartRef = useRef(0);
  const mentRunRef = useRef(0);
  // 방송 조작 세대 토큰. 시작/종료를 연속으로 누르거나 생성 중에
  // 종료→재시작하면, 이전 조작으로 만들어지던 멘트 구간이 뒤늦게
  // 도착해 새 방송에 끼어들 수 있다. 마지막 조작만 유효하게 한다.
  // intentSeq: 청취자 조작(시작·다음곡·채팅·직접 재생·종료) 세대.
  // fetchSeq: 구간 생성(fetchAndRun) 세대. 곡 종료 자동 전환은
  // intentSeq를 올리지 않아, 생성 중이던 채팅 답장이 무효가 되지 않는다.
  const intentSeqRef = useRef(0);
  const fetchSeqRef = useRef(0);
  // 청취자가 직접 누른 곡(기록 곡 재생·멘트 뒤 곡) 보호. 다른
  // 기기에서는 전곡 음원이 로컬에 없어 준비가 늦고, 소리가 나기
  // 전에 오류·종료로 다음 멘트로 넘어가면 누른 곡이 무시되고
  // 방송 시작을 누른 것처럼 새 멘트부터 나왔다. 소리가 실제로
  // 날 때까지는 자동 전환하지 않고 한 번 더 시도한다.
  const directPlayRef = useRef<{
    key: string;
    sounded: boolean;
    retried: boolean;
  } | null>(null);
  const markDirectSounded = useCallback(() => {
    const guard = directPlayRef.current;
    const cur = currentSongRef.current;
    if (!guard || !cur) return;
    if (guard.key === (cur.videoId ?? cur.title)) guard.sounded = true;
  }, []);
  const pendingSeekRef = useRef(0);
  const localOverrideRef = useRef(false);
  const runSegmentRef = useRef<
    | ((
        segment: Segment,
        opts?: {
          resume?: ResumeState | null;
          forceMent?: boolean;
        },
      ) => Promise<void>)
    | null
  >(null);
  // 준비해 둔(또는 준비 중인) 다음 멘트를 버린다. 진행 중인 생성은
  // 세대 토큰이 바뀌어 도착해도 방송에 쓰이지 않는다.
  const discardPrefetch = useCallback(() => {
    // 폐기 시 큐 2칸 전부 버린다. 진행 중인 생성은 세대 토큰이
    // 바뀌어 도착해도 방송에 쓰이지 않는다.
    prefetchGenRef.current += 1;
    prefetchQueueRef.current = [null, null];
    fallbackPrefetchRef.current = null;
    prefetchPromiseQueueRef.current = [null, null];
    prefetchFailAtRef.current = [0, 0];
    setNextMentState("");
    setBusy((prev) => (prev.startsWith("다음 멘트 준비") ? "" : prev));
  }, []);

  const cancelNextPrep = useCallback(() => {
    nextPrepGenRef.current += 1;
    nextPreparingRef.current = false;
    setNextPreparing(false);
  }, []);

  // 멘트 음성: WebAudio로 재생한다. 클릭 시점에 AudioContext를 깨워 두면
  // 멘트 생성이 끝나고 한참 뒤에 재생해도 자동재생 제한에 걸리지 않는다.
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mentSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const mentGainRef = useRef<GainNode | null>(null);
  const mentVolumeRef = useRef(mentVolume);
  mentVolumeRef.current = mentVolume;
  const songVolumeRef = useRef(songVolume);
  songVolumeRef.current = songVolume;
  const mentElRef = useRef<HTMLAudioElement | null>(null);
  // 멘트 재생 세대. stopMentAudio가 올리고, playMentAudio는 시작
  // 시점 세대를 붙잡아 둔다. 음성을 받아 오는 동안 새 멘트/종료가
  // 끼어들면 옛 세대의 늦은 콜백(버퍼 시작·요소 play 재시도)이
  // 이전 멘트를 다시 틀지 못하게 막는 가드다.
  const mentGenRef = useRef(0);
  const mentResolveRef = useRef<(() => void) | null>(null);
  // 멘트 재생 중 AudioContext가 멈췄는지 감시하는 인터벌.
  const mentWatchRef = useRef<number | null>(null);
  // 오프닝 배경음: 방송 시작 클릭 후 첫 멘트 음성이 나오기 전
  // 공백 구간에만 낮은 볼륨으로 깔리는 부드러운 패드. 멘트(또는
  // 곡)가 실제로 소리 나는 순간 페이드아웃한다. 멘트와 같은
  // AudioContext에서 합성하므로 미디어 엘리먼트·무음 루프·
  // MediaSession을 새로 만들지 않아 백그라운드 재생을 건드리지
  // 않는다.
  const introPadRef = useRef<{
    ctx: AudioContext;
    gain: GainNode;
    nodes: OscillatorNode[];
    timer: number;
    safety: number;
    gen: number;
  } | null>(null);
  const introPadGenRef = useRef(0);
  // 자막쉐어 우회: 첫 터치 한 번으로 잠금을 풀고, 이후에는 같은
  // AudioContext·같은 <audio> 요소만 재사용해 연속 재생이 이어진다.
  const audioUnlockedRef = useRef(false);
  // 곡 재생 시도 세대. 무음 폴백/언뮤트 타이머가 다음 곡에 끼어들지 않게 한다.
  const songPlaySeqRef = useRef(0);
  // 무음 재생이 시작되는 순간(playing 이벤트) 언뮤트를 재시도하는 콜백.
  const pendingFastUnmuteRef = useRef<(() => void) | null>(null);
  const previewCacheRef = useRef(new Map<string, string>());

  const liveRef = useRef({ broadcasting, voiceChoice, playing, genre, mentLength, topic });
  liveRef.current = { broadcasting, voiceChoice, playing, genre, mentLength, topic };

  useEffect(() => storageSet("radio-genre", genre), [genre]);
  useEffect(() => storageSet("radio-layout", layout), [layout]);
  const mentLengthFirstRef = useRef(true);
  useEffect(() => {
    storageSet("radio-ment-length", mentLength);
    if (mentLengthFirstRef.current) {
      mentLengthFirstRef.current = false;
      return;
    }
    // 길이가 바뀌면 준비해 둔 다음 멘트는 옛 길이로 쓴 것이라 버린다.
    discardPrefetch();
    cancelNextPrep();
  }, [mentLength, discardPrefetch, cancelNextPrep]);
  useEffect(() => {
    storageSet("radio-voice-choice", voiceChoice);
    // 목소리가 바뀌면 준비해 둔 멘트 음성이 옛 목소리라 버린다.
    // 곡이 재생 중이면 인터벌 안전망이 새 목소리로 다시 준비한다.
    discardPrefetch();
    cancelNextPrep();
  }, [voiceChoice, discardPrefetch, cancelNextPrep]);

  // v88: 미리듣기 음성은 앱을 열 때 자동으로 받지 않는다.
  // 공유 화면 첫 렌더가 특권 액션 승인 게이트와 얽혀 까만
  // 화면이 됐으므로, 설정을 열고 미리듣기를 누를 때만 받는다.

  // 재생은 기기별 독립이지만, 마지막 선곡 기준(주제·장르·목소리·
  // 멘트 길이)은 서버에 저장해 앱을 다시 열어도 이어받는다.
  // localStorage만으로는 재시작 때 저장소가 비면 기준이 사라져
  // 잡아 둔 주제와 다른 곡이 나갔다.
  const criteriaAdoptedRef = useRef(false);
  const criteriaDirtyRef = useRef(false);
  // 첫 렌더 시점의 저장 상태. 마운트 효과들이 기본값을 localStorage에
  // 먼저 써 버리므로, 복원 판단은 효과 실행 전 값으로 해야 한다.
  // 안 그러면 저장소가 비었던 기기가 기본값(믹스·주제 없음)을
  // "기존 기기 값"으로 착각해 서버의 마지막 기준을 덮어쓴다.
  const [initialCriteriaStorage] = useState(() => ({
    marker: storageGet("radio-criteria-synced"),
    hasLocal: [
      "radio-topic",
      "radio-genre",
      "radio-voice-choice",
      "radio-ment-length",
    ].some((k) => storageGet(k) !== null),
  }));
  const persistCriteria = useCallback(
    (patch: {
      genre?: Genre;
      topic?: string | null;
      voice?: string;
      mentLength?: MentLength;
    }) => {
      void api.saveCriteria(patch).catch(() => undefined);
    },
    [],
  );
  const adoptCriteria = useCallback(
    (prefs: ApiResponse<typeof api, "getState">["prefs"]) => {
      if (criteriaAdoptedRef.current) return;
      criteriaAdoptedRef.current = true;
      const { marker, hasLocal } = initialCriteriaStorage;
      if (criteriaDirtyRef.current || (!marker && hasLocal)) {
        // 이 기기 값이 기존 진실이거나 방금 바꾼 값이면 서버에 올려
        // 둔다. 옛 서버 값이 지금 기준을 덮지 않게 한다.
        persistCriteria({
          genre: liveRef.current.genre,
          topic: liveRef.current.topic,
          voice: liveRef.current.voiceChoice,
          mentLength: liveRef.current.mentLength,
        });
      } else if (prefs) {
        let changed = false;
        if (prefs.topic !== liveRef.current.topic) {
          setTopicState(prefs.topic);
          liveRef.current.topic = prefs.topic;
          changed = true;
        }
        if (
          prefs.genre &&
          GENRES.some((g) => g.id === prefs.genre) &&
          prefs.genre !== liveRef.current.genre
        ) {
          setGenre(prefs.genre as Genre);
          liveRef.current.genre = prefs.genre as Genre;
          changed = true;
        }
        // 옛 저장값 "device"(기기 음성)는 기본 목소리로 바꿔
        // 서버에도 다시 저장한다. 기계소리는 다시 나오지 않는다.
        const prefsVoice = prefs.voice === "device" ? "lily" : prefs.voice;
        if (
          prefsVoice &&
          (prefsVoice === "off" ||
            SERVER_VOICES.some((v) => v.id === prefsVoice)) &&
          prefsVoice !== liveRef.current.voiceChoice
        ) {
          setVoiceChoice(prefsVoice as VoiceChoice);
          liveRef.current.voiceChoice = prefsVoice as VoiceChoice;
        }
        if (prefs.voice === "device") {
          persistCriteria({ voice: liveRef.current.voiceChoice });
        }
        if (
          prefs.mentLength &&
          MENT_LENGTHS.some((m) => m.id === prefs.mentLength) &&
          prefs.mentLength !== liveRef.current.mentLength
        ) {
          setMentLength(prefs.mentLength as MentLength);
          liveRef.current.mentLength = prefs.mentLength as MentLength;
        }
        if (changed) discardPrefetch();
      }
      storageSet("radio-criteria-synced", "1");
    },
    [discardPrefetch, persistCriteria, initialCriteriaStorage],
  );
  useEffect(() => {
    if (state.data) adoptCriteria(state.data.prefs);
  }, [state.data, adoptCriteria]);
  // 방송 시작·다음곡·채팅 전에 기준 복원이 끝났는지 보장한다.
  // 복원 전에 기본값(믹스·주제 없음)으로 첫 곡을 고르면 저장된
  // 기준까지 덮어써 버린다.
  const ensureCriteria = useCallback(async () => {
    if (criteriaAdoptedRef.current) return;
    try {
      const data = await queryClient.fetchQuery({
        queryKey: ["state"],
        queryFn: () => api.getState({}),
      });
      adoptCriteria(data.prefs);
    } catch {
      criteriaAdoptedRef.current = true;
    }
  }, [adoptCriteria, queryClient]);

  const selectVoice = (v: VoiceChoice) => {
    criteriaDirtyRef.current = true;
    setVoiceChoice(v);
    persistCriteria({ voice: v });
  };

  const selectMentLength = (next: MentLength) => {
    criteriaDirtyRef.current = true;
    setMentLength(next);
    persistCriteria({ mentLength: next });
  };

  // 화면 구성은 기기별이라 이 기기에만 저장한다.
  const selectLayout = (next: LayoutChoice) => {
    setLayout(next);
  };

  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    [queryClient],
  );

  const serverVoice = useCallback((): ServerVoice | undefined => {
    const c = liveRef.current.voiceChoice;
    return c === "off" ? undefined : c;
  }, []);

  // ---------- 음성 멘트 ----------
  const ensureAudioCtx = useCallback((): AudioContext | null => {
    if (!audioCtxRef.current) {
      const AC =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AC) return null;
      audioCtxRef.current = new AC();
    }
    return audioCtxRef.current;
  }, []);

  // 멘트 음성을 미리 받아 디코딩해 둔다(곡 재생 중에). 곡이 끝나는
  // 시점에 fetch/디코딩 지연 없이 멘트가 바로 시작된다.
  const preloadMentAudio = useCallback((url: string, cacheKey?: string | null) => {
    // blob URL은 호출 때마다 새로 발급될 수 있어, 캐시는
    // 안정적인 blob 키로 잡는다. URL로 잡으면 미리 받아 둔
    // 버퍼를 못 찾아 멘트 시작이 늦어진다.
    const key = cacheKey || url;
    if (mentBufferCacheRef.current.has(key)) return;
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const pending: Promise<AudioBuffer | null> = fetch(url, {
      signal: AbortSignal.timeout(12000),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`audio fetch ${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => ctx.decodeAudioData(bytes))
      .catch(() => null)
      .then((buffer) => {
        // v45: 실패(null)는 캐시에 남기지 않는다. 남겨 두면 곡
        // 재생 중에 다시 받아 둘 기회가 없어, 곡 종료 시점에
        // fetch+디코딩을 처음부터 하며 멘트 시작이 늦어진다.
        if (!buffer && mentBufferCacheRef.current.get(key) === pending) {
          mentBufferCacheRef.current.delete(key);
        }
        return buffer;
      });
    mentBufferCacheRef.current.set(key, pending);
    // 캐시는 최근 몇 개만 유지한다.
    while (mentBufferCacheRef.current.size > 4) {
      const oldest = mentBufferCacheRef.current.keys().next().value;
      if (oldest === undefined) break;
      mentBufferCacheRef.current.delete(oldest);
    }
  }, []);

  // 멘트 청크 합성 클라이언트 single-flight/캐시(v75). 프리페치
  // 중 미리 합성한 청크와 멘트 재생 때 요구하는 청크가 같은
  // 텍스트+목소리면 한 번만 부르고, 완성된 청크 음성은 미리
  // 디코딩해 둬 청크 간격을 줄인다. 실패는 캐시에 남기지 않아
  // 재생 차례에 다시 시도할 수 있다.
  const mentChunkUrlCacheRef = useRef(
    new Map<string, Promise<string | null>>(),
  );
  const synthesizeMentChunkClient = useCallback(
    (chunk: string, voice: ServerVoice): Promise<string | null> => {
      const key = `${voice}\n${chunk}`;
      const existing = mentChunkUrlCacheRef.current.get(key);
      if (existing) return existing;
      let promise!: Promise<string | null>;
      promise = api
        .synthesizeMentAudio({ text: chunk, voice, mode: "chunk" })
        .then((r) => {
          if (r.audioUrl) preloadMentAudio(r.audioUrl);
          return r.audioUrl;
        })
        .catch(() => null)
        .then((url) => {
          if (!url && mentChunkUrlCacheRef.current.get(key) === promise) {
            mentChunkUrlCacheRef.current.delete(key);
          }
          return url;
        });
      mentChunkUrlCacheRef.current.set(key, promise);
      while (mentChunkUrlCacheRef.current.size > 24) {
        const oldest = mentChunkUrlCacheRef.current.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        mentChunkUrlCacheRef.current.delete(oldest);
      }
      return promise;
    },
    [preloadMentAudio],
  );

  // 프리페치 구간이 도착하면 곡이 흐르는 동안 멘트 청크를 전부
  // 병렬 합성·디코딩해 둔다. 구간 반환이 전체 합성을 기다리지
  // 않으므로(v75), 이 준비가 곡 종료 시점 첫 소리를 보장한다.
  const prepareMentChunks = useCallback(
    (segment: Segment) => {
      if (segment.audioUrl || !segment.mentChunks.length) return;
      const voice =
        segment.voice && SERVER_VOICES.some((v) => v.id === segment.voice)
          ? (segment.voice as ServerVoice)
          : serverVoice();
      if (!voice) return;
      segment.mentChunks.forEach((chunk, i) => {
        const known = segment.mentChunkAudioUrls[i];
        if (known) {
          preloadMentAudio(known);
          return;
        }
        void synthesizeMentChunkClient(chunk, voice).then((url) => {
          if (url) segment.mentChunkAudioUrls[i] = url;
        });
      });
    },
    [preloadMentAudio, serverVoice, synthesizeMentChunkClient],
  );

  // 전곡 음원 바이트를 미리 받아 objectURL로 들고 있는다. 멘트 끝난
  // 뒤에 src를 걸고 네트워크 버퍼링을 기다리는 틈을 없앤다. 다 받기
  // 전에 재생 시점이 오면 원본 URL로 스트리밍 재생한다(기다리지 않음).
  const preloadSongBytes = useCallback((url: string) => {
    if (songBlobUrlRef.current.has(url) || songPreloadingRef.current.has(url)) {
      return;
    }
    songPreloadingRef.current.add(url);
    fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`song fetch ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        songBlobUrlRef.current.set(url, URL.createObjectURL(blob));
        while (songBlobUrlRef.current.size > 3) {
          const oldest = songBlobUrlRef.current.keys().next().value;
          if (oldest === undefined || oldest === url) break;
          const stale = songBlobUrlRef.current.get(oldest);
          songBlobUrlRef.current.delete(oldest);
          if (stale && songAudioRef.current?.src !== stale) {
            URL.revokeObjectURL(stale);
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        songPreloadingRef.current.delete(url);
      });
  }, []);

  const playableSongUrl = useCallback(
    (url: string) => songBlobUrlRef.current.get(url) ?? url,
    [],
  );

  // 전곡 준비 시작/공유. 곡이 정해진 즉시 부르는 것이 원칙이다.
  // 프리페치 구간이면 현재 곡 재생 중에, 구간/채팅 답장이 도착하면
  // 멘트가 나가기 전에 호출돼 멘트 시간만큼 다운로드가 앞당겨진다.
  //
  // 한 후보만 붙잡고 기다리면 그 영상 다운로드가 늦거나 실패할 때
  // 멘트가 다 끝나도 전곡이 없어 30초 미리듣기로 떨어진다(실측:
  // 프리페치+멘트 시간을 다 쓰고도 준비 안 됨). 그래서 첫 후보가
  // 8초 안에 안 끝나면 다음 후보를 겹쳐 시작하고(헤지), 실패하면
  // 즉시 다음 후보로 넘어간다. retry면 전부 실패해도 한 번 더
  // 돌린다. 멘트 시간 안에 어느 후보든 하나만 성공하면 전곡이다.
  const prepareSongAudio = useCallback(
    (
      videoId: string | null | undefined,
      knownUrl?: string | null,
      altVideoIds?: string[] | null,
      opts?: { retry?: boolean },
    ): Promise<string | null> | null => {
      if (knownUrl) {
        preloadSongBytes(knownUrl);
        if (videoId && !songPrepRef.current.has(videoId)) {
          songPrepRef.current.set(videoId, Promise.resolve(knownUrl));
        }
        return Promise.resolve(knownUrl);
      }
      if (!videoId) return null;
      const existing = songPrepRef.current.get(videoId);
      if (existing) return existing;
      const candidates = [videoId, ...(altVideoIds ?? [])]
        .filter((id, i, arr) => id && arr.indexOf(id) === i)
        .slice(0, 3);
      const attempt = (id: string): Promise<string | null> =>
        api
          .getSongAudio({ videoId: id })
          .then((r) => r.audioUrl)
          .catch(() => null);
      const hedgedRound = (): Promise<string | null> =>
        new Promise<string | null>((resolve) => {
          let settled = false;
          let pending = 0;
          const launched = new Array<boolean>(candidates.length).fill(false);
          const launch = (i: number) => {
            if (settled || i >= candidates.length || launched[i]) return;
            launched[i] = true;
            pending += 1;
            const id = candidates[i];
            if (!id) return;
            // 이 후보가 늦으면 다음 후보를 겹쳐 시작한다. 먼저
            // 성공한 쪽을 쓴다.
            const hedgeTimer = window.setTimeout(() => launch(i + 1), 8000);
            void attempt(id).then((url) => {
              window.clearTimeout(hedgeTimer);
              pending -= 1;
              if (settled) return;
              if (url) {
                settled = true;
                resolve(url);
                return;
              }
              const next = launched.findIndex((done) => !done);
              if (next !== -1) launch(next);
              else if (pending === 0) {
                settled = true;
                resolve(null);
              }
            });
          };
          launch(0);
        });
      let promise!: Promise<string | null>;
      promise = (async (): Promise<string | null> => {
        let url = await hedgedRound();
        if (!url && opts?.retry) {
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
          url = await hedgedRound();
        }
        if (url) {
          preloadSongBytes(url);
        } else if (songPrepRef.current.get(videoId) === promise) {
          // 실패는 캐시에 남기지 않는다. 다음에 직접 재생하면 다시 시도한다.
          songPrepRef.current.delete(videoId);
        }
        return url;
      })();
      songPrepRef.current.set(videoId, promise);
      while (songPrepRef.current.size > 8) {
        const oldest = songPrepRef.current.keys().next().value;
        if (oldest === undefined || oldest === videoId) break;
        songPrepRef.current.delete(oldest);
      }
      return promise;
    },
    [preloadSongBytes],
  );

  // 다음·다다음 멘트 준비 시작(v80 큐 2칸). v75부터 멘트 첫
  // 소리가 나가는 순간(곡 재생 시작보다 멘트 길이만큼 일찍)
  // 시작하고, 곡 재생 시작·1초 인터벌이 안전망으로 같은 함수를
  // 부른다. 빈 칸 중 가장 앞 칸 하나만 채우고, 생성은 한 번에
  // 하나만 돈다(앞 칸 완성 뒤 뒤 칸). 멘트 단계에서는 지금
  // 구간에 곡이 있을 때만 다음을 준비한다(곡 없는 채팅 답장 뒤
  // 복귀 곡과 겹치지 않게).
  const startPrefetch = useCallback(
    (force = false) => {
      if (!broadcastingRef.current) return;
      if (phaseRef.current === "ment") {
        if (!currentSegmentRef.current?.songTitle) return;
      } else if (phaseRef.current !== "song") {
        return;
      }
      if (nextPreparingRef.current) return;
      // PD 답장이 신청곡 접수·주제 변경일 수 있어, 답장이 올
      // 때까지는 옛 방향으로 다음 멘트를 새로 준비하지 않는다.
      if (chatPendingRef.current) return;
      // 선곡 기준 복원이 끝나기 전에는 기본값으로 다음 멘트를
      // 만들지 않는다. 복원이 끝나면 안전망이 다시 시작한다.
      if (!criteriaAdoptedRef.current) {
        void ensureCriteria();
        return;
      }
      // 생성 중이면 겹치지 않는다. 완성 핸들러가 뒤 칸 채우기를
      // 다시 깨운다.
      if (prefetchPromiseQueueRef.current.some(Boolean)) return;
      const slot = prefetchQueueRef.current[0] ? 1 : 0;
      if (prefetchQueueRef.current[slot]) return;
      // 실패 쿨다운: 앞 칸 8초(강제 호출은 우회), 뒤 칸 8.5초
      // (강제 호출도 우회하지 않는다. 뒤 칸 재시도는 안전망이
      // 8.5초 뒤에 맡는다).
      const cooldownMs = slot === 1 ? 8500 : 8000;
      if (
        Date.now() - (prefetchFailAtRef.current[slot] ?? 0) < cooldownMs &&
        !(force && slot === 0)
      ) {
        return;
      }
      const gen = prefetchGenRef.current;
      const criteriaAtStart: PreparedCriteria = {
        topic: liveRef.current.topic,
        genre: liveRef.current.genre,
        voiceChoice: liveRef.current.voiceChoice,
        mentLength: liveRef.current.mentLength,
      };
      let promise!: Promise<Segment | null>;
      promise = (async (): Promise<Segment | null> => {
        // 이 생성이 지금 큐 몇 번 칸에 속하는지. 앞 칸 소비로
        // 뒤 칸 생성이 앞으로 당겨지면 칸 번호도 따라간다.
        const mySlot = () =>
          prefetchPromiseQueueRef.current.indexOf(promise);
        try {
          const avoid: string[] = [];
          const cur = currentSongRef.current;
          if (cur?.title) avoid.push(`${cur.artist} - ${cur.title}`);
          // 뒤 칸 선곡은 앞 칸 곡과 겹치지 않게 앞 칸 곡도 피한다.
          const frontEntry = prefetchQueueRef.current[0];
          if (slot === 1 && frontEntry?.segment.songTitle) {
            avoid.push(
              `${frontEntry.segment.songArtist} - ${frontEntry.segment.songTitle}`,
            );
          }
          const result = await api.nextSegment({
            instanceId: instanceIdRef.current,
            label: deviceLabelRef.current,
            localTime: localTimeLabel(),
            hour: new Date().getHours(),
            prefetch: true,
            intent: "advance",
            // 서버 보관 칸도 위치와 같은 0/1. 앞 칸이 재생 확정되면
            // 서버가 뒤 칸 보관분을 0번으로 승격한다.
            queueSlot: slot,
            voice:
              criteriaAtStart.voiceChoice === "off"
                ? undefined
                : criteriaAtStart.voiceChoice,
            genre: criteriaAtStart.genre,
            mentLength: criteriaAtStart.mentLength,
            topic: criteriaAtStart.topic,
            avoidSongs: avoid,
          });
          const segment = result.segment;
          // 설정 변경·채팅·직접 재생 등으로 버려진 준비만 거른다.
          // 방송 종료만으로는 버리지 않는다. 종료 뒤에 완성돼도
          // 준비분으로 들고 있다가 다음 방송 시작 때 기준이
          // 그대로면 바로 이어 튼다.
          if (gen !== prefetchGenRef.current) {
            return null;
          }
          // 준비하는 동안 주제·장르·목소리·멘트 길이가 바뀌었으면
          // 옛 기준으로 만든 멘트·곡은 폐기한다. 안전망이 새
          // 기준으로 다시 준비한다.
          if (
            !samePreparedCriteria(criteriaAtStart, {
              topic: liveRef.current.topic,
              genre: liveRef.current.genre,
              voiceChoice: liveRef.current.voiceChoice,
              mentLength: liveRef.current.mentLength,
            })
          ) {
            return null;
          }
          // 지금 재생 중인 구간이나 다른 칸 준비분과 같은 구간이면
          // 다시 잡지 않는다(같은 멘트·곡 반복 방지). 서버 보관분
          // 승격이 늦어 같은 구간이 돌아온 경우라, 쿨다운 뒤
          // 안전망이 다시 시도한다.
          const duplicate =
            !!segment.segmentKey &&
            (segment.segmentKey === currentSegmentRef.current?.segmentKey ||
              prefetchQueueRef.current.some(
                (entry) => entry?.segment.segmentKey === segment.segmentKey,
              ));
          if (duplicate) {
            const at = mySlot();
            if (at >= 0) prefetchFailAtRef.current[at] = Date.now();
            return null;
          }
          const at = mySlot();
          if (at < 0 || prefetchQueueRef.current[at]) return null;
          prefetchQueueRef.current[at] = {
            segment,
            criteria: criteriaAtStart,
            preparedAt: Date.now(),
          };
          // 새 맥락 준비분이 완성됐으니 옛 폴백은 버린다.
          fallbackPrefetchRef.current = null;
          if (segment.audioUrl) preloadMentAudio(segment.audioUrl, segment.audioBlobKey);
          // 전체 음성이 아직이면 청크를 곡 재생 중에 미리 합성·
          // 디코딩해 둔다(v75). 곡 종료 시 첫 청크가 바로 나간다.
          prepareMentChunks(segment);
          // 서버 다운로드가 실패로 끝났어도 여기서 다시 시도한다.
          // 현재 곡이 흐르는 동안 대체 후보까지 겹쳐 받아 두면
          // 멘트 뒤에 30초 미리듣기로 떨어지지 않는다.
          prepareSongAudio(segment.videoId, segment.songAudioUrl, segment.altVideoIds, {
            retry: true,
          });
          return segment;
        } catch {
          if (gen === prefetchGenRef.current) {
            const at = mySlot();
            if (at >= 0) prefetchFailAtRef.current[at] = Date.now();
          }
          return null;
        } finally {
          const at = mySlot();
          if (at >= 0) prefetchPromiseQueueRef.current[at] = null;
          refreshNextMentState();
          // 앞 칸이 완성됐으면 뒤 칸 채우기를 곧바로 이어간다.
          // 실패 쿨다운은 startPrefetch가 스스로 지킨다.
          if (
            gen === prefetchGenRef.current &&
            broadcastingRef.current &&
            prefetchQueueRef.current.some((entry) => !entry)
          ) {
            window.setTimeout(() => startPrefetchRef.current?.(), 0);
          }
        }
      })();
      prefetchPromiseQueueRef.current[slot] = promise;
      refreshNextMentState();
    },
    [
      ensureCriteria,
      preloadMentAudio,
      prepareMentChunks,
      prepareSongAudio,
      refreshNextMentState,
    ],
  );
  startPrefetchRef.current = startPrefetch;

  // 페이지 열 때 전곡을 미리 호출해 둔다. 마지막 곡과 저장한 곡은
  // 재생 버튼을 누르는 순간에야 다운로드를 시작하면 준비가 안 돼
  // 30초 미리듣기로 떨어지고, 잠시 뒤 다시 틀면 전곡이 되는 일이
  // 반복된다. 이미 받아 둔 곡은 서버 캐시 확인만으로 끝나 싸다.
  // 한 번에 몰아 받지 않고 차례로 받는다(최근 저장 6곡까지).
  const prewarmedRef = useRef(false);
  useEffect(() => {
    if (!state.data || prewarmedRef.current) return;
    prewarmedRef.current = true;
    const last = [...state.data.messages]
      .reverse()
      .find((m) => m.songTitle && m.videoId && !m.songAudioUrl);
    const ids: string[] = [];
    if (last?.videoId) ids.push(last.videoId);
    for (const s of state.data.savedSongs.slice(0, 6)) {
      if (!ids.includes(s.videoId)) ids.push(s.videoId);
    }
    if (ids.length === 0) return;
    void (async () => {
      for (const id of ids) {
        await prepareSongAudio(id)?.catch(() => null);
      }
    })();
    // 최초 데이터 도착 시 1회만. 이후 곡은 도착 시점에 준비된다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.data, prepareSongAudio]);

  // 멘트 폴백 오디오 요소도 하나만 만들어 계속 재사용한다. 곡마다
  // 새 요소를 만들면 첫 터치로 풀어 둔 잠금이 다시 걸릴 수 있다.
  const ensureMentAudio = useCallback((): HTMLAudioElement => {
    if (!mentElRef.current) {
      mentElRef.current = new Audio();
      mentElRef.current.preload = "auto";
    }
    return mentElRef.current;
  }, []);

  // 자막쉐어 우회 핵심: 사용자 터치 시점에 오디오를 깨워 둔다.
  // 방송 시작 클릭이 그 1회 터치이고, 이후 멘트·곡은 같은
  // AudioContext와 같은 <audio> 요소를 재사용해 추가 터치 없이 이어진다.
  const unlockAudio = useCallback(() => {
    const unlockSrc =
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
    const unlockEl = (el: HTMLAudioElement, volume: number) => {
      // 실제 곡/멘트가 실려 재생 중이거나 일시정지 상태면 건드리지 않는다.
      // 무음 파일로 갈아끼웠다가 뒤늦게 pause하면 방금 시작한 소리까지 멈춘다.
      const idle =
        el.paused && (!el.src || el.src.startsWith("data:audio/wav") || el.ended);
      if (!idle) {
        if (!el.paused && !el.muted) audioUnlockedRef.current = true;
        return;
      }
      el.muted = false;
      el.volume = volume;
      el.src = unlockSrc;
      el.play()
        .then(() => {
          audioUnlockedRef.current = true;
          if (el.src.startsWith("data:audio/wav")) el.pause();
        })
        .catch(() => undefined);
    };
    const songAudio = ensureSongAudioRef.current?.();
    if (songAudio) unlockEl(songAudio, songVolumeRef.current);
    // 멘트를 일시정지해 둔 동안에는 잠금 해제가 멘트를 깨우면
    // 안 된다. 화면 아무 곳이나 눌러도 멘트는 멈춘 채로 있고,
    // 재개는 재생 버튼이 명시적으로 한다.
    if (mentPausedRef.current) return;
    unlockEl(ensureMentAudio(), Math.min(1, mentVolumeRef.current));
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    if (ctx.state !== "running") {
      void ctx
        .resume()
        .then(() => {
          if (ctx.state === "running") audioUnlockedRef.current = true;
        })
        .catch(() => undefined);
    } else if (ctx.state === "running") {
      audioUnlockedRef.current = true;
    }
    try {
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      /* 무시 */
    }
  }, [ensureAudioCtx, ensureMentAudio]);

  // 오프닝 배경음 페이드아웃. delaySec 뒤부터 fadeSec 동안 접는다.
  // gen을 주면 그 세대의 패드일 때만 접는다(종료→재시작한 새
  // 패드를 옛 시작 처리가 끄지 않게).
  const stopIntroPad = useCallback(
    (fadeSec = 0.9, delaySec = 0, gen?: number) => {
      const pad = introPadRef.current;
      if (!pad) return;
      if (gen !== undefined && pad.gen !== gen) return;
      introPadRef.current = null;
      window.clearInterval(pad.timer);
      window.clearTimeout(pad.safety);
      const ctx = pad.ctx;
      const now = ctx.currentTime;
      const startAt = now + Math.max(0, delaySec);
      const fade = Math.max(0.05, fadeSec);
      try {
        const cur = pad.gain.gain.value;
        pad.gain.gain.cancelScheduledValues(now);
        pad.gain.gain.setValueAtTime(cur, now);
        pad.gain.gain.setValueAtTime(cur, startAt);
        pad.gain.gain.exponentialRampToValueAtTime(0.0001, startAt + fade);
      } catch {
        /* 이미 접힌 패드 */
      }
      for (const node of pad.nodes) {
        try {
          node.stop(startAt + fade + 0.1);
        } catch {
          /* 이미 멈춤 */
        }
      }
      window.setTimeout(
        () => {
          try {
            pad.gain.disconnect();
          } catch {
            /* 무시 */
          }
        },
        (Math.max(0, delaySec) + fade + 0.4) * 1000,
      );
    },
    [],
  );

  // 오프닝 배경음 시작(v57). 방송 시작 클릭(또는 대기 중 PD 요청
  // 전송) 제스처 안에서 오디오를 깨워 두고, 멘트 생성 공백을
  // 보통 라디오 방송 시작 전의 밝은 오프닝음으로 메운다: 장조
  // 코드 진행(C→G→Am→F) 위를 맑은 아르페지오가 또르르 오르내리고
  // 낮은 루트음이 받쳐 주는, 방송국 시그널 같은 결이다.
  // v55~v56의 낮고 어두운 패드는 적응이 안 된다는 청취자 의견으로
  // 교체했다. 밝되 시끄럽지 않게: 마스터는 v56(0.15)보다 살짝
  // 낮은 0.11로 잡고(높은 음은 같은 크기라도 더 크게 들린다),
  // 음 하나하나는 짧게 울리고 잦아드는 플럭이라 피크가 튀지 않으며,
  // 5.2kHz 로우패스로 쏘는 고역을 눌러 둔다. 멘트/곡이 시작되면
  // 기존 stopIntroPad 페이드아웃으로 부드럽게 접힌다. 반환값은
  // 패드 세대(0이면 시작 못 함).
  const startIntroPad = useCallback((): number => {
    stopIntroPad(0.15);
    const level =
      0.11 * Math.min(1.1, Math.max(0, songVolumeRef.current / 0.65));
    if (level <= 0.001) return 0;
    const ctx = ensureAudioCtx();
    if (!ctx) return 0;
    void ctx.resume().catch(() => undefined);
    const gen = ++introPadGenRef.current;
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0, now);
    // 오프닝 시그널답게 빠르게 차오르되, 툭 튀지 않게 0.7초.
    master.gain.linearRampToValueAtTime(level, now + 0.7);
    master.connect(ctx.destination);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 5200;
    filter.Q.value = 0.3;
    filter.connect(master);
    // 옅은 홀 잔향. 직접음보다 훨씬 작게 섞어 공간감만 남긴다.
    try {
      const impulseSec = 1.9;
      const impulse = ctx.createBuffer(
        2,
        Math.floor(ctx.sampleRate * impulseSec),
        ctx.sampleRate,
      );
      for (let ch = 0; ch < 2; ch++) {
        const data = impulse.getChannelData(ch);
        for (let i = 0; i < data.length; i++) {
          data[i] =
            (Math.random() * 2 - 1) * Math.pow(1 - i / data.length, 2.8);
        }
      }
      const convolver = ctx.createConvolver();
      convolver.buffer = impulse;
      const wet = ctx.createGain();
      wet.gain.value = 0.13;
      filter.connect(convolver);
      convolver.connect(wet);
      wet.connect(master);
    } catch {
      /* 잔향 없이 직접음만으로 간다 */
    }
    const nodes: OscillatorNode[] = [];
    // 장조 진행. arp는 코드마다 여섯 음이 오르내리는 밝은 패턴,
    // root는 아래에서 받치는 낮은 음, pad는 코드 시작에 옅게
    // 깔리는 화음이다.
    const chords: { root: number; arp: number[]; pad: number[] }[] = [
      {
        root: 130.81,
        arp: [523.25, 659.25, 783.99, 1046.5, 783.99, 659.25],
        pad: [261.63, 329.63, 392.0],
      },
      {
        root: 98.0,
        arp: [493.88, 587.33, 783.99, 987.77, 783.99, 587.33],
        pad: [246.94, 293.66, 392.0],
      },
      {
        root: 110.0,
        arp: [523.25, 659.25, 880.0, 1046.5, 880.0, 659.25],
        pad: [261.63, 329.63, 440.0],
      },
      {
        root: 87.31,
        arp: [523.25, 698.46, 880.0, 1046.5, 880.0, 698.46],
        pad: [261.63, 349.23, 440.0],
      },
    ];
    // 음 하나: 삼각파 본음 + 한 옥타브 위 사인파를 살짝 얹어
    // 맑게 울리고 짧게 잦아드는 플럭. 어택은 부드럽게 둬
    // 또각거리는 소리가 나지 않게 한다.
    const pluck = (freq: number, velocity: number, pan: number) => {
      const t = ctx.currentTime;
      let destination: AudioNode = filter;
      try {
        const panner = ctx.createStereoPanner();
        panner.pan.value = pan;
        panner.connect(filter);
        destination = panner;
      } catch {
        /* 가운데로 간다 */
      }
      const parts: { type: OscillatorType; freq: number; gain: number; decay: number }[] = [
        { type: "triangle", freq, gain: velocity, decay: 1.15 },
        { type: "sine", freq: freq * 2, gain: velocity * 0.32, decay: 0.6 },
      ];
      for (const part of parts) {
        const osc = ctx.createOscillator();
        osc.type = part.type;
        osc.frequency.value = part.freq;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(part.gain, t + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + part.decay);
        osc.connect(gain);
        gain.connect(destination);
        osc.onended = () => {
          try {
            gain.disconnect();
          } catch {
            /* 무시 */
          }
        };
        osc.start(t);
        osc.stop(t + part.decay + 0.1);
      }
    };
    // 코드 시작의 낮은 루트음과 옅은 화음. 아르페지오 아래에
    // 깔려 방송 오프닝의 무게만 잡아 주고 앞으로 나오지 않는다.
    const chordBed = (chord: { root: number; pad: number[] }, durSec: number) => {
      const t = ctx.currentTime;
      const tones: { freq: number; gain: number }[] = [
        { freq: chord.root, gain: 0.3 },
        ...chord.pad.map((freq) => ({ freq, gain: 0.055 })),
      ];
      for (const tone of tones) {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.value = tone.freq;
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(tone.gain, t + 0.45);
        gain.gain.setValueAtTime(tone.gain, t + Math.max(0.5, durSec - 0.7));
        gain.gain.exponentialRampToValueAtTime(0.0001, t + durSec + 0.35);
        osc.connect(gain);
        gain.connect(filter);
        osc.onended = () => {
          try {
            gain.disconnect();
          } catch {
            /* 무시 */
          }
        };
        osc.start(t);
        osc.stop(t + durSec + 0.5);
      }
    };
    // 한 스텝 0.45초, 코드당 여섯 스텝(2.7초). 첫 음만 살짝
    // 또렷하게, 나머지는 고르게 작게 둬 시끄럽지 않게 한다.
    const stepSec = 0.45;
    const velocities = [0.52, 0.4, 0.44, 0.46, 0.38, 0.34];
    const pans = [-0.14, 0.05, 0.16, 0.08, -0.05, -0.14];
    let step = 0;
    const playStep = () => {
      if (introPadRef.current?.gen !== gen) return;
      const chord = chords[Math.floor(step / 6) % chords.length];
      if (!chord) return;
      const idx = step % 6;
      if (idx === 0) chordBed(chord, stepSec * 6);
      const freq = chord.arp[idx];
      if (freq) pluck(freq, velocities[idx] ?? 0.4, pans[idx] ?? 0);
      step += 1;
    };
    const timer = window.setInterval(playStep, stepSec * 1000);
    // 멘트 생성이 오래 걸리거나 실패해도 배경음이 영원히 돌지
    // 않게 상한을 둔다.
    const safety = window.setTimeout(() => {
      stopIntroPad(1.6, 0, gen);
    }, 90000);
    introPadRef.current = { ctx, gain: master, nodes, timer, safety, gen };
    // 첫 음은 방송 시작과 함께 바로 울린다(시그널의 첫 박).
    playStep();
    return gen;
  }, [ensureAudioCtx, stopIntroPad]);

  const stopMentAudio = useCallback((opts?: { keepPause?: boolean }) => {
    // 세대를 먼저 올려, 음성을 받아 오던 옛 멘트의 늦은 콜백이
    // 이 정리 뒤에 이전 멘트를 다시 틀지 못하게 한다.
    mentGenRef.current += 1;
    // 멘트를 접으면 일시정지 상태도 함께 접는다. 일시정지로
    // suspend해 둔 AudioContext를 그대로 두면 다음 멘트·오프닝
    // 배경음까지 얼어붙는다. 단, 멘트 구간 재생이 시작되는
    // 순간(keepPause)에는 청취자가 걸어 둔 일시정지를 유지한다.
    if (!opts?.keepPause && mentPausedRef.current) {
      setMentPaused(false);
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state !== "running") {
        void ctx.resume().catch(() => undefined);
      }
    }
    mentChannelRef.current = null;
    mentPendingBeginRef.current = null;
    if (mentWatchRef.current) {
      window.clearInterval(mentWatchRef.current);
      mentWatchRef.current = null;
    }
    const src = mentSourceRef.current;
    if (src) {
      mentSourceRef.current = null;
      src.onended = null;
      try {
        src.stop();
      } catch {
        /* 이미 끝남 */
      }
    }
    if (mentElRef.current) {
      const el = mentElRef.current;
      el.pause();
      el.onended = null;
      el.onerror = null;
      el.onloadedmetadata = null;
      el.oncanplay = null;
      el.onplaying = null;
      el.removeAttribute("src");
      // src 속성만 지우면 이미 실린 이전 멘트 음원이 요소 안에
      // 그대로 남아(currentSrc·readyState·duration이 옛 값),
      // 다음 멘트 시작 순간 옛 음원이 0.1초 새어 나올 수 있다.
      // 곡 요소(stopPreview)처럼 load()까지 불러 완전히 비운다.
      el.load();
    }
    mentResolveRef.current?.();
    mentResolveRef.current = null;
    mentActiveRef.current = false;
    setSpeaking(false);
  }, [setMentPaused]);

  // 멘트 일시정지/재개. WebAudio 멘트는 AudioContext를 suspend해
  // 재생 위치(currentTime)를 그대로 얼리고, <audio> 폴백 멘트는
  // 요소 pause로 위치를 지킨다. 아직 음성을 받는 중이면 상태만
  // 걸어 두고, 재생이 시작되는 쪽이 이 상태를 보고 멈춘 채로
  // 시작한다. 재개하면 얼려 둔 위치부터 이어진다.
  const pauseMent = useCallback(() => {
    if (mentPausedRef.current) return;
    setMentPaused(true);
    mentPauseStartedAtRef.current = Date.now();
    if (mentChannelRef.current === "element") {
      mentElRef.current?.pause();
    } else {
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state === "running") {
        void ctx.suspend().catch(() => undefined);
      }
      // 폴백 요소가 이미 소리를 내고 있으면 함께 멈춘다.
      const el = mentElRef.current;
      if (el && !el.paused && el.src && !el.src.startsWith("data:audio/wav")) {
        el.pause();
      }
    }
  }, [setMentPaused]);

  const resumeMent = useCallback(() => {
    if (!mentPausedRef.current) return;
    setMentPaused(false);
    // 멈춰 있던 시간만큼 멘트 시작 기준을 뒤로 밀어
    // 진행바가 일시정지 구간을 건너뛰지 않게 한다.
    if (mentPauseStartedAtRef.current > 0) {
      mentPhaseStartRef.current += Date.now() - mentPauseStartedAtRef.current;
      mentPauseStartedAtRef.current = 0;
    }
    const begin = mentPendingBeginRef.current;
    mentPendingBeginRef.current = null;
    if (begin) {
      begin();
      return;
    }
    if (mentChannelRef.current === "element") {
      const el = mentElRef.current;
      if (el && el.src && !el.ended) {
        void el.play().catch(() => undefined);
      }
      return;
    }
    const ctx = audioCtxRef.current;
    if (ctx && ctx.state !== "running") {
      void ctx.resume().catch(() => undefined);
    }
    const el = mentElRef.current;
    // 활성 멘트 채널이 없을 때(멘트 종료·정리 뒤) 요소에 남은
    // 음원을 재개로 착각해 이전 멘트를 다시 틀지 않는다.
    if (
      mentChannelRef.current !== null &&
      el &&
      el.paused &&
      el.src &&
      !el.src.startsWith("data:audio/wav") &&
      !el.ended
    ) {
      void el.play().catch(() => undefined);
    }
  }, [setMentPaused]);

  // 반환값: ok(재생됨) | blocked(자동재생 정책에 실제로 막힘) |
  // failed(음성 로딩·디코딩 등 다른 실패) | interrupted(다른 멘트·
  // 종료·다음곡에 밀려남). interrupted를 ok로 치면 방송 구간이
  // 멘트를 다 들은 것으로 착각하고 바로 곡으로 넘어간다. 막힘 안내 배지는
  // blocked일 때만 띄운다. 방송 시작 터치로 잠금을 풀어 둔 뒤의
  // 로딩 실패까지 "막혔어요 터치해 주세요"로 알리면, 이미 터치한
  // 청취자에게 엉뚱한 안내가 된다.
  const playMentAudio = useCallback(
    async (
      url: string,
      opts?: {
        cacheKey?: string | null;
        // 멘트 구간 재생이면 청취자가 걸어 둔 일시정지를 유지한
        // 채 시작한다(미리듣기·다시 듣기는 일시정지와 무관하다).
        respectPause?: boolean;
        // 재시도에서는 채널을 바꿔 본다. WebAudio가 조용히
        // 실패한 경우 요소 채널로, 그 반대도 마찬가지다.
        forceElement?: boolean;
        // 멘트 글자 수로 본 최소 길이(초). 이보다 훨씬 짧거나
        // 무음인 음성 파일은 잘린 것으로 보고 실패로 돌려,
        // 위쪽이 음성을 다시 만들어 멘트를 건너뛰지 않게 한다.
        expectedMinSec?: number;
        // 첫 소리가 실제로 나가는 순간 한 번 부른다(v75 계측·
        // 다음 구간 프리페치 조기 시작용).
        onSoundStart?: () => void;
        // 청크 체인 재생에서는 청크마다 진행바 길이를 갈아
        // 끼우지 않는다(전체 멘트 추정 길이를 유지).
        keepProgress?: boolean;
      },
    ): Promise<"ok" | "blocked" | "failed" | "interrupted"> => {
      stopMentAudio({ keepPause: !!opts?.respectPause });
      // 이 멘트의 세대. 받아 오는 동안 새 멘트/종료가 세대를
      // 올리면 이 호출은 조용히 물러난다(이전 멘트 재재생 방지).
      const gen = mentGenRef.current;
      const stale = () => gen !== mentGenRef.current;
      const settle = (
        v: "ok" | "blocked" | "failed" | "interrupted",
      ): "ok" | "blocked" | "failed" | "interrupted" => {
        if (!stale()) mentActiveRef.current = false;
        return v;
      };
      mentActiveRef.current = true;
      setSpeaking(true);
      // 일시정지 구간을 빼고 재는 안전 타이머. 멘트를 오래
      // 멈춰 둬도 타이머가 먼저 끝나 곡으로 넘어가지 않는다.
      const pauseAwareTimeout = (ms: number, fn: () => void): number => {
        let remaining = ms;
        let last = Date.now();
        const t = window.setInterval(() => {
          const now = Date.now();
          if (!mentPausedRef.current) remaining -= now - last;
          last = now;
          if (remaining <= 0) {
            window.clearInterval(t);
            fn();
          }
        }, 250);
        return t;
      };
      // 멘트는 항상 처음부터 재생한다. 음성을 받아 오고
      // 디코딩하는 데 걸린 시간만큼 시작 위치를 앞으로 당기면
      // 멘트 초반이 잘려 나간다. 로딩이 늦으면 시작이 늦어질
      // 뿐, 앞부분을 건너뛰지 않는다.
      // 곡 재생 중 몇 분 쉬던 AudioContext는 잠들어 있을 수 있다.
      // 깨운 직후 바로 첫 샘플을 내보내면 출력 스트림이 붙는
      // 동안 첫 음절이 먹힌다. 시작을 살짝 뒤로 예약해 스트림이
      // 먼저 돌게 한다(멘트 내용은 처음부터 그대로 나온다).
      let leadInSec = 0.06;
      let fallbackOffset: number | null = null;
      try {
        // v45: 화면이 꺼졌거나 홈으로 나간 상태(hidden)에서 멘트가
        // 시작되면 WebAudio를 건너뛰고 처음부터 <audio> 요소
        // 채널로 재생한다. 곡과 같은 미디어 요소 채널이라 화면
        // 꺼짐에도 OS가 재생을 유지하고, 멘트 종료(onended)도
        // 그대로 와서 다음 곡 전환이 이어진다. WebAudio는
        // AudioContext가 suspend돼 멘트가 무음으로 얼 수 있다.
        // 볼륨 상한 1.0(부스트 불가)은 감수한다. 멘트 일시정지
        // 중에는 청취자가 화면을 보고 있는 상태라 기존 경로 유지.
        if (opts?.forceElement) {
          throw new Error("force element channel");
        }
        if (
          document.visibilityState === "hidden" &&
          !mentPausedRef.current
        ) {
          throw new Error("hidden: element channel");
        }
        const ctx = ensureAudioCtx();
        if (!ctx) throw new Error("no AudioContext");
        if (ctx.state !== "running" && !mentPausedRef.current) {
          leadInSec = 0.18;
          await Promise.race([
            ctx.resume().catch(() => undefined),
            new Promise((r) => window.setTimeout(r, 1000)),
          ]);
          if (stale()) return "interrupted";
        }
        // AudioContext가 잠겨 있으면 기다리지 않고 곡과 같은
        // <audio> 채널로 바로 넘긴다. 이 채널은 방송 시작 터치로
        // 이미 풀려 있어 진행 기기에서도 멘트가 실제로 나온다.
        // 단, 멘트 일시정지로 suspend한 상태는 잠긴 게 아니다.
        // 소스를 예약해 두면 재개 순간 그 위치부터 이어진다.
        if (ctx.state !== "running" && !mentPausedRef.current) {
          throw new Error("audio locked");
        }
        let buffer: AudioBuffer | null = null;
        const cacheKey = opts?.cacheKey || url;
        const cached = mentBufferCacheRef.current.get(cacheKey);
        if (cached) {
          mentBufferCacheRef.current.delete(cacheKey);
          buffer = await Promise.race([
            cached,
            new Promise<null>((resolve) =>
              window.setTimeout(() => resolve(null), 8000),
            ),
          ]);
        }
        if (!buffer) {
          const res = await fetch(url, {
            signal: AbortSignal.timeout(12000),
          });
          if (!res.ok) throw new Error(`audio fetch ${res.status}`);
          const bytes = await res.arrayBuffer();
          buffer = await ctx.decodeAudioData(bytes);
        }
        // 받아 오는 동안 새 멘트/종료가 끼어들었으면 이 버퍼를
        // 시작하지 않는다. 시작하면 이전 멘트가 새 멘트 위에
        // 겹쳐 새어 나온다.
        if (stale()) return "interrupted";
        // 버퍼를 받는 동안 화면이 꺼졌으면 아직 아무것도 들리지
        // 않았으므로 처음부터 요소 채널로 넘긴다(v45).
        if (
          document.visibilityState === "hidden" &&
          !mentPausedRef.current
        ) {
          throw new Error("hidden: element channel");
        }
        const readyBuffer = buffer;
        // 잘리거나 무음인 음성 파일을 그대로 틀면 멘트가
        // 스킵된 것처럼 곡으로 넘어간다. 글자 수에 비해
        // 터무니없이 짧거나 피크가 거의 0이면 실패로 돌려
        // 위쪽이 음성을 다시 만들게 한다(요소 채널로 같은
        // 파일을 다시 틀어 봐야 같은 결과라 바로 실패다).
        if (
          opts?.expectedMinSec &&
          readyBuffer.duration < opts.expectedMinSec
        ) {
          throw new Error("ment audio too short");
        }
        let bufferPeak = 0;
        try {
          const ch = readyBuffer.getChannelData(0);
          const stride = Math.max(1, Math.floor(ch.length / 20000));
          for (let i = 0; i < ch.length; i += stride) {
            const v = Math.abs(ch[i] ?? 0);
            if (v > bufferPeak) bufferPeak = v;
          }
        } catch {
          bufferPeak = 1;
        }
        if (bufferPeak < 0.001) {
          throw new Error("ment audio silent");
        }
        await new Promise<void>((resolve, reject) => {
          const src = ctx.createBufferSource();
          src.buffer = readyBuffer;
          const gain = ctx.createGain();
          gain.gain.value = mentVolumeRef.current;
          mentGainRef.current = gain;
          // 출력 신호를 실제로 재는 분석기. AudioContext가
          // running인데 출력 경로가 죽어 무음으로 흐르는
          // 경우를 잡아 요소 채널로 넘긴다.
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 512;
          src.connect(gain);
          gain.connect(analyser);
          analyser.connect(ctx.destination);
          mentSourceRef.current = src;
          mentChannelRef.current = "webaudio";
          const startCtxTime = ctx.currentTime;
          let done = false;
          let safetyTimer = 0;
          // v45: 멘트 중 AudioContext가 OS에 의해 suspend/
          // interrupted 되면 onstatechange로 즉시 감지한다.
          // 250ms 인터벌 감시는 화면 꺼짐에서 타이머 스로틀링에
          // 걸려 멘트가 무음으로 얼어 있는 시간이 길어졌다.
          let stateHandler: (() => void) | null = null;
          const cleanup = () => {
            if (mentWatchRef.current) {
              window.clearInterval(mentWatchRef.current);
              mentWatchRef.current = null;
            }
            if (safetyTimer) window.clearInterval(safetyTimer);
            if (stateHandler && ctx.onstatechange === stateHandler) {
              ctx.onstatechange = null;
            }
            stateHandler = null;
          };
          const finish = () => {
            if (done) return;
            done = true;
            cleanup();
            if (mentSourceRef.current === src) mentSourceRef.current = null;
            mentResolveRef.current = null;
            resolve();
          };
          const stall = () => {
            if (done) return;
            done = true;
            cleanup();
            if (mentSourceRef.current === src) mentSourceRef.current = null;
            mentResolveRef.current = null;
            src.onended = null;
            try {
              src.stop();
            } catch {
              /* 이미 멈춤 */
            }
            // 실제로 들린 위치부터 <audio> 채널로 이어 튼다.
            fallbackOffset = Math.max(
              0,
              ctx.currentTime - startCtxTime - leadInSec,
            );
            reject(new Error("audio context stalled"));
          };
          mentResolveRef.current = finish;
          src.onended = finish;
          // suspend/interrupted 즉시 감지 → resume 시도 → 안 되면
          // 인터벌을 기다리지 않고 그 위치부터 요소 폴백(stall).
          // 청취자 일시정지로 suspend한 경우는 mentPaused가 먼저
          // 서 있어 건드리지 않는다.
          let recovering = false;
          stateHandler = () => {
            if (done || mentPausedRef.current || recovering) return;
            if (ctx.state === "running") return;
            recovering = true;
            const giveUp = window.setTimeout(() => {
              recovering = false;
              if (!done && !mentPausedRef.current && ctx.state !== "running") {
                stall();
              }
            }, 800);
            void ctx
              .resume()
              .then(() => {
                window.clearTimeout(giveUp);
                recovering = false;
                if (
                  !done &&
                  !mentPausedRef.current &&
                  ctx.state !== "running"
                ) {
                  stall();
                }
              })
              .catch(() => {
                window.clearTimeout(giveUp);
                recovering = false;
                if (!done && !mentPausedRef.current) stall();
              });
          };
          ctx.onstatechange = stateHandler;
          src.start(ctx.currentTime + leadInSec, 0);
          opts?.onSoundStart?.();
          if (phaseRef.current === "ment" && !opts?.keepProgress) {
            // 글자 수 추정치가 아니라 실제 음성 길이를 표시한다.
            setProgress({ cur: 0, dur: readyBuffer.duration });
          }
          // 첫 멘트 음성이 실제로 나가는 순간 오프닝 배경음을
          // 접는다. 살짝 먼저 시작해 멘트와 겹쳐 시끄럽지 않게 한다.
          stopIntroPad(1.4, Math.max(0, leadInSec - 0.2));
          // 재생 중 AudioContext가 OS에 의해 멈추면 소리 없이
          // 멘트 단계만 흘러간다. 감시해서 다른 채널로 넘긴다.
          let stalledChecks = 0;
          // 시작 후 4초 안에 출력 신호가 한 번도 안 잡히면
          // 무음으로 흐르는 것으로 보고 요소 채널로 넘긴다.
          // 멘트 볼륨을 거의 0으로 둔 경우는 청취자 선택이라
          // 건드리지 않는다.
          const levelData = new Float32Array(analyser.fftSize);
          let heardSignal = false;
          let silentChecks = 0;
          let progressChecks = 0;
          mentWatchRef.current = window.setInterval(() => {
            // 청취자 일시정지로 suspend한 상태는 멈춤 사고가 아니다.
            if (mentPausedRef.current) {
              stalledChecks = 0;
              silentChecks = 0;
              return;
            }
            if (ctx.state !== "running") {
              stalledChecks += 1;
              if (stalledChecks >= 3) stall();
              return;
            }
            stalledChecks = 0;
            progressChecks += 1;
            if (
              progressChecks >= 4 &&
              phaseRef.current === "ment" &&
              !opts?.keepProgress
            ) {
              progressChecks = 0;
              setProgress({
                cur: Math.min(
                  readyBuffer.duration,
                  Math.max(0, ctx.currentTime - startCtxTime - leadInSec),
                ),
                dur: readyBuffer.duration,
              });
            }
            if (!heardSignal && mentVolumeRef.current >= 0.02) {
              try {
                analyser.getFloatTimeDomainData(levelData);
                let sum = 0;
                for (const v of levelData) sum += v * v;
                const rms = Math.sqrt(sum / levelData.length);
                if (rms > 0.0005) heardSignal = true;
              } catch {
                heardSignal = true;
              }
              if (!heardSignal) {
                silentChecks += 1;
                if (silentChecks >= 16) stall();
              }
            }
          }, 250);
          safetyTimer = pauseAwareTimeout(
            leadInSec * 1000 + readyBuffer.duration * 1000 + 5000,
            finish,
          );
        });
        if (!stale()) {
          setSpeaking(false);
          mentChannelRef.current = null;
        }
        return settle("ok");
      } catch (err) {
        // 새 멘트/종료에 밀려난 세대면 요소 폴백으로 이전 멘트를
        // 다시 틀지 않고 조용히 물러난다.
        if (stale()) return "interrupted";
        // 파일 자체가 잘렸거나 무음이면 요소 채널로 같은
        // 파일을 틀어 봐야 멘트가 나오지 않는다. 바로 실패로
        // 돌려 위쪽이 음성을 다시 만들게 한다.
        if (
          err instanceof Error &&
          (err.message === "ment audio too short" ||
            err.message === "ment audio silent")
        ) {
          setSpeaking(false);
          mentChannelRef.current = null;
          return settle("failed");
        }
        // WebAudio가 안 되면 일반 오디오 요소로 한 번 더 시도한다.
        try {
          const audio = ensureMentAudio();
          audio.muted = false;
          // WebAudio가 멈춰 넘어온 경우에만 들린 위치부터 잇는다.
          const startOffset = fallbackOffset ?? 0;
          mentChannelRef.current = "element";
          const result = await new Promise<
            "ok" | "blocked" | "failed" | "interrupted"
          >((resolve) => {
            let done = false;
            let started = false;
            let progressTimer = 0;
            let waitTimer = 0;
            const finish = (
              v: "ok" | "blocked" | "failed" | "interrupted",
            ) => {
              if (done) return;
              done = true;
              // 새 멘트/종료에 밀려난 세대면 실패로 돌리지 않는다.
              // 실패로 돌리면 옛 speak 재시도가 새 멘트를 끊고
              // 이전 멘트를 다시 만든다.
              if (stale()) v = "interrupted";
              if (progressTimer) window.clearInterval(progressTimer);
              if (waitTimer) window.clearTimeout(waitTimer);
              audio.onplaying = null;
              mentResolveRef.current = null;
              mentPendingBeginRef.current = null;
              resolve(v);
            };
            mentResolveRef.current = () => finish("ok");
            audio.onended = () => {
              // 길이에 비해 너무 일찍 끝났으면 잘린 파일이거나
              // 재생이 끊긴 것이다. 성공으로 치지 않고 실패로
              // 돌려 음성을 다시 만들게 한다.
              if (
                Number.isFinite(audio.duration) &&
                audio.duration > 4 &&
                audio.currentTime < audio.duration * 0.6 &&
                audio.duration - audio.currentTime > 2
              ) {
                finish("failed");
                return;
              }
              finish("ok");
            };
            // 로딩 오류는 자동재생 막힘이 아니다. 막힘 안내를
            // 띄우지 않고 실패로 구분해 위쪽이 음성을 다시 만든다.
            audio.onerror = () => finish("failed");
            audio.volume = Math.min(1, mentVolumeRef.current);
            // 새 음원을 싣기 전에 요소를 완전히 비운다. 이전
            // 멘트 음원이 남아 있으면 src 교체 직후 readyState·
            // duration이 옛 값을 가리켜, play()가 이전 멘트를
            // 처음부터 0.1초 틀고 새 음원으로 끊기는 일이 생긴다.
            const previousSrc = audio.currentSrc;
            audio.pause();
            audio.removeAttribute("src");
            audio.load();
            audio.src = url;
            // currentSrc 문자열을 정확히 비교하면 안 된다. 요소는
            // document.baseURI 기준으로 src를 풀고, 게이트웨이·
            // 인앱 WebView에서는 location.href 기준 주소와 달라질
            // 수 있어, 새 음원이 다 실렸는데도 교체가 안 된 것으로
            // 보고 재시도 끝에 멘트를 건너뛰었다. 비우고 다시 실은
            // 뒤 도착한 loadedmetadata/canplay 이벤트 자체가 새
            // 음원의 증거이고, 주소 비교는 경로가 같은지 보는
            // 보조 수단으로만 쓴다.
            let resolvedPath = "";
            try {
              resolvedPath = decodeURIComponent(
                new URL(url, document.baseURI).pathname,
              );
            } catch {
              /* 경로 비교 없이 로딩 이벤트로 판단한다 */
            }
            const sameResource = () => {
              if (!audio.currentSrc || audio.currentSrc.startsWith("data:")) {
                return false;
              }
              if (audio.currentSrc === previousSrc && previousSrc) {
                // 같은 주소를 다시 트는 경우(같은 멘트 다시 듣기)는
                // 비우고 다시 실었으므로 새 재생이 맞다. 단 로딩
                // 이벤트 전에는 옛 readyState일 수 있어 아래에서
                // 이벤트를 기다린다.
                return false;
              }
              if (!resolvedPath) return audio.readyState >= 1;
              try {
                const currentPath = decodeURIComponent(
                  new URL(audio.currentSrc).pathname,
                );
                return (
                  currentPath === resolvedPath ||
                  currentPath.endsWith(resolvedPath) ||
                  resolvedPath.endsWith(currentPath)
                );
              } catch {
                return audio.readyState >= 1;
              }
            };
            let reloadTried = false;
            const armWait = () => {
              audio.onloadedmetadata = () => startFallback(false, true);
              audio.oncanplay = () => startFallback(false, true);
              if (waitTimer) window.clearTimeout(waitTimer);
              waitTimer = window.setTimeout(
                () => startFallback(true, false),
                3000,
              );
            };
            const startFallback = (
              fromTimeout = false,
              fromLoadEvent = false,
            ) => {
              if (started || done || stale()) return;
              const resourceReady =
                fromLoadEvent ||
                (audio.readyState >= 1 && sameResource());
              if (!resourceReady) {
                // 아직 새 음원이 실리지 않았다. 지금 틀면 이전
                // 멘트가 새어 나올 수 있으므로 메타데이터를
                // 기다리고, 타임아웃이면 한 번만 다시 실어 본다.
                if (!fromTimeout) {
                  armWait();
                  return;
                }
                if (!reloadTried) {
                  reloadTried = true;
                  audio.src = url;
                  audio.load();
                  armWait();
                  return;
                }
                // 다시 실은 뒤에도 주소 표기만 어긋나고 실제로는
                // 메타데이터까지 도착한 경우까지 실패로 돌리면
                // 멘트만 건너뛴다. 요소를 비우고 다시 실은 뒤의
                // readyState는 새 음원의 것이다.
                if (
                  !(
                    audio.readyState >= 1 &&
                    audio.currentSrc &&
                    !audio.currentSrc.startsWith("data:")
                  )
                ) {
                  finish("failed");
                  return;
                }
              }
              started = true;
              if (waitTimer) window.clearTimeout(waitTimer);
              audio.onloadedmetadata = null;
              audio.oncanplay = null;
              if (
                phaseRef.current === "ment" &&
                !opts?.keepProgress &&
                Number.isFinite(audio.duration) &&
                audio.duration > 0
              ) {
                setProgress({
                  cur: Math.min(startOffset, audio.duration),
                  dur: audio.duration,
                });
              }
              // 글자 수에 비해 터무니없이 짧은 파일은 잘린
              // 음성이다. 틀어 봐야 멘트가 스킵되므로 실패로
              // 돌려 다시 만들게 한다. 단, WebAudio에서 들린
              // 위치부터 잇는 경우(startOffset>0)는 남은
              // 길이가 짧은 게 정상이라 검사하지 않는다.
              if (
                startOffset === 0 &&
                opts?.expectedMinSec &&
                Number.isFinite(audio.duration) &&
                audio.duration > 0 &&
                audio.duration < opts.expectedMinSec
              ) {
                finish("failed");
                return;
              }
              if (Number.isFinite(audio.duration) && audio.duration > 0) {
                if (startOffset >= audio.duration - 0.05) {
                  finish("ok");
                  return;
                }
                try {
                  audio.currentTime = Math.min(
                    startOffset,
                    Math.max(0, audio.duration - 0.05),
                  );
                } catch {
                  /* seek 불가하면 처음부터 */
                }
              }
              const begin = () => {
                if (done || stale()) return;
                mentPendingBeginRef.current = null;
                if (Number.isFinite(audio.duration) && audio.duration > 0) {
                  pauseAwareTimeout(
                    Math.max(0, audio.duration - audio.currentTime) * 1000 +
                      8000,
                    () => {
                      // 안전 타이머가 끝났는데 재생 위치가 끝에
                      // 못 갔으면 무음으로 멈춰 있던 것이다.
                      // 성공으로 치면 멘트가 스킵된 채 곡으로
                      // 넘어가므로 실패로 돌린다.
                      finish(
                        audio.ended ||
                          audio.currentTime >= audio.duration - 1.5
                          ? "ok"
                          : "failed",
                      );
                    },
                  );
                } else {
                  pauseAwareTimeout(75000, () => finish("failed"));
                }
                stopIntroPad(1.2);
                let soundStarted = false;
                audio.onplaying = () => {
                  if (soundStarted || done || stale()) return;
                  soundStarted = true;
                  opts?.onSoundStart?.();
                };
                // 방송 시작 터치로 풀어 둔 요소라 보통 바로 재생된다.
                // 잠금 해제 play()와 겹쳐 한 번 거절돼도 짧게 쉬고
                // 한 번 더 시도하고, 그래도 NotAllowedError일 때만
                // 진짜 막힘으로 본다.
                const attemptPlay = (retriesLeft: number) => {
                  // 재시도 타이머가 새 멘트/종료 뒤에 도착하면
                  // 요소를 다시 틀지 않는다(이전 멘트 재재생 방지).
                  if (done || stale()) return;
                  audio.play().catch((err: unknown) => {
                    if (done || mentPausedRef.current) return;
                    const name =
                      err instanceof Error ? err.name : "";
                    // 잠금 해제 play()와 겹친 거절(NotAllowed)과
                    // 로딩 교체로 끊긴 재생(Abort)은 잠시 뒤
                    // 다시 틀면 보통 된다. 방송 시작 직후 첫
                    // 멘트에서 이 겹침이 생기면 멘트만 스킵되고
                    // 곡이 나왔으므로 몇 번 더 시도한다.
                    if (
                      (name === "NotAllowedError" ||
                        name === "AbortError") &&
                      retriesLeft > 0
                    ) {
                      window.setTimeout(
                        () => attemptPlay(retriesLeft - 1),
                        700,
                      );
                      return;
                    }
                    finish(
                      name === "NotAllowedError" ? "blocked" : "failed",
                    );
                  });
                };
                attemptPlay(4);
                // play()가 pending이거나, 재생 중인데 위치가
                // 나아가지 않으면(버퍼링 멈춤) 멘트가 무음으로
                // 흘러 스킵된다. 위치 진행을 확인해 한 번 더
                // 틀어 보고, 그래도 안 나아가면 실패로 돌려
                // 음성 재생성·채널 교체로 이어지게 한다.
                // 일시정지 구간은 세지 않는다.
                // 재생 도중 위치가 멈춰 서면 무음 멘트로 흘러
                // 스킵된다. 2초마다 진행을 재서 6초 넘게 안
                // 나아가면 한 번 더 틀고, 그래도 멈춰 있으면
                // 실패로 돌린다.
                let lastPos = audio.currentTime;
                let stuckChecks = 0;
                let stuckRetried = false;
                progressTimer = window.setInterval(() => {
                  if (done || stale() || audio.ended || mentPausedRef.current) {
                    stuckChecks = 0;
                    lastPos = audio.currentTime;
                    return;
                  }
                  if (audio.currentTime - lastPos >= 0.5) {
                    stuckChecks = 0;
                  } else if (!audio.paused) {
                    stuckChecks += 1;
                    if (stuckChecks >= 3 && !stuckRetried) {
                      stuckRetried = true;
                      stuckChecks = 0;
                      attemptPlay(2);
                    } else if (stuckChecks >= 3) {
                      finish("failed");
                      return;
                    }
                  }
                  lastPos = audio.currentTime;
                }, 2000);
                const beginAt = audio.currentTime;
                pauseAwareTimeout(3500, () => {
                  if (done || audio.ended) return;
                  if (audio.currentTime - beginAt >= 0.3) return;
                  attemptPlay(2);
                  pauseAwareTimeout(3000, () => {
                    if (done || audio.ended) return;
                    if (audio.currentTime - beginAt < 0.3) {
                      finish(
                        audio.paused ? "blocked" : "failed",
                      );
                    }
                  });
                });
              };
              // 멘트 일시정지 중이면 위치만 잡아 두고, 재개 버튼이
              // begin을 불러 그 위치부터 재생한다.
              if (mentPausedRef.current) {
                mentPendingBeginRef.current = begin;
              } else {
                begin();
              }
            };
            // readyState만 믿지 않는다. src 교체 직후에는 이전
            // 음원의 readyState가 남아 있을 수 있어, 새 음원
            // 로딩 이벤트가 오거나 주소 경로가 새 멘트와 맞을
            // 때만 시작한다(startFallback 안 검사).
            if (audio.readyState >= 1 && sameResource()) {
              startFallback();
            } else {
              armWait();
            }
          });
          if (!stale()) {
            setSpeaking(false);
            mentChannelRef.current = null;
          }
          return settle(result);
        } catch {
          if (!stale()) {
            setSpeaking(false);
            mentChannelRef.current = null;
          }
          return stale() ? "interrupted" : settle("failed");
        }
      }
    },
    [ensureAudioCtx, ensureMentAudio, stopIntroPad, stopMentAudio],
  );

  const speak = useCallback(
    async (
      text: string,
      audioUrl: string | null,
      _voiceError?: string | null,
      opts?: {
        cacheKey?: string | null;
        respectPause?: boolean;
        // v75 청크 계획과 프리페치 중 미리 합성한 청크 URL.
        // 전체 음성이 없으면 첫 청크부터 재생하고 나머지는
        // 병렬 합성해 이어 붙인다.
        chunks?: string[];
        chunkAudioUrls?: (string | null)[];
        onFirstSound?: () => void;
      },
    ): Promise<"ok" | "blocked" | "failed" | "interrupted"> => {
      const choice = liveRef.current.voiceChoice;
      if (choice === "off") return "ok";
      const speakStartedAt = Date.now();
      let firstSoundAt: number | null = null;
      let maxGapMs: number | null = null;
      let prevChunkEndedAt: number | null = null;
      const markSoundStart = () => {
        const now = Date.now();
        if (firstSoundAt === null) {
          firstSoundAt = now;
          opts?.onFirstSound?.();
        } else if (prevChunkEndedAt !== null) {
          const gap = now - prevChunkEndedAt;
          maxGapMs = maxGapMs === null ? gap : Math.max(maxGapMs, gap);
        }
      };
      const recordMetric = (
        outcome: "ok" | "failed" | "blocked" | "interrupted",
        chunkCount: number,
        failedChunks: number,
      ) => {
        void api
          .recordMentAudioMetric({
            voice: choice,
            textLen: text.length,
            chunkCount,
            firstSoundMs:
              firstSoundAt === null ? null : firstSoundAt - speakStartedAt,
            maxGapMs,
            totalMs: Date.now() - speakStartedAt,
            failedChunks,
            outcome,
          })
          .catch(() => undefined);
      };
      // 막힘 안내는 자동재생 정책에 실제로 막혔을 때만 띄운다.
      // 방송 시작 터치로 잠금을 풀어 둔 뒤의 로딩 실패는 터치
      // 안내가 아니라 음성을 다시 만들어 재생하는 쪽이 맞다.
      const handleBlocked = async () => {
        setNeedSoundTap(true);
        setNotice("멘트 음성 재생이 막혔어요. 화면을 한 번 눌러주세요.");
        // 소리가 막힌 동안에도 멘트 길이를 예상해 기다렸다가
        // 곡으로 넘어간다. 화면을 누르면 그 위치부터 다시 나온다.
        const waitSec = Math.min(35, Math.max(2, text.length / 7));
        await new Promise((resolve) =>
          window.setTimeout(resolve, waitSec * 1000),
        );
      };
      // 전체 음성이 없으면 청크 체인으로 튼다(v75). 청크 합성은
      // 전부 병렬로 시작하고 첫 청크가 준비되는 즉시 재생한다.
      // 기기 TTS로 대신 읽지 않으며, 청크가 재시도 뒤에도
      // 실패하면 남은 멘트를 건너뛰고 곡으로 넘어간다.
      if (!audioUrl) {
        let chunks = (opts?.chunks ?? []).filter(Boolean);
        if (!chunks.length) {
          chunks = await api
            .planMentAudio({ text })
            .then((r) => r.chunks.filter(Boolean))
            .catch(() => [] as string[]);
        }
        if (chunks.length) {
          const chunkPromises = chunks.map((chunk, i) => {
            const known = opts?.chunkAudioUrls?.[i];
            return known
              ? Promise.resolve<string | null>(known)
              : synthesizeMentChunkClient(chunk, choice);
          });
          let failedChunks = 0;
          if (!opts?.chunkAudioUrls?.[0]) {
            setNotice("멘트 음성을 만드는 중…");
          }
          for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i] ?? "";
            let url = await chunkPromises[i];
            if (!url) {
              setNotice("멘트 음성을 다시 만드는 중…");
              url = await synthesizeMentChunkClient(chunk, choice);
            }
            if (!url) {
              failedChunks += 1;
              break;
            }
            setNotice("");
            let result: "ok" | "blocked" | "failed" | "interrupted" =
              "failed";
            for (let attempt = 0; attempt < 2; attempt++) {
              result = await playMentAudio(url, {
                respectPause: opts?.respectPause,
                expectedMinSec: expectedMentMinSec(chunk),
                keepProgress: true,
                forceElement: attempt === 1,
                onSoundStart: markSoundStart,
              });
              if (result !== "failed" || attempt === 1) break;
              // 재생에 실패한 청크 파일은 버리고 다시 만들어
              // 채널을 바꿔 한 번 더 튼다.
              mentChunkUrlCacheRef.current.delete(`${choice}\n${chunk}`);
              setNotice("멘트 음성을 다시 만드는 중…");
              const remade = await synthesizeMentChunkClient(chunk, choice);
              if (!remade) break;
              url = remade;
              setNotice("");
            }
            if (result === "ok") {
              prevChunkEndedAt = Date.now();
              continue;
            }
            if (result === "interrupted") {
              recordMetric("interrupted", chunks.length, failedChunks);
              return "interrupted";
            }
            if (result === "blocked") {
              recordMetric("blocked", chunks.length, failedChunks);
              await handleBlocked();
              return "blocked";
            }
            failedChunks += 1;
            break;
          }
          if (failedChunks === 0) {
            setNeedSoundTap(false);
            setNotice("");
            recordMetric("ok", chunks.length, 0);
            return "ok";
          }
          setNotice(
            `${voiceLabel(choice)} 음성을 재생하지 못했어요. 곡으로 넘어가요.`,
          );
          recordMetric("failed", chunks.length, failedChunks);
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
          return "failed";
        }
      }
      // 멘트 음성이 한 번 실패했다고 바로 곡으로 넘어가면
      // 방송 시작 첫 멘트가 스킵된 것처럼 들린다. 음성을
      // 다시 만들고 채널을 바꿔 가며 몇 번 더 시도한 뒤에야
      // 곡으로 넘어간다(기계소리로 대신 읽지 않는다).
      const expectedMinSec = expectedMentMinSec(text);
      let url = audioUrl;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!url) {
          setNotice("멘트 음성을 다시 만드는 중…");
          try {
            const made = await api.synthesizeMentAudio({
              text,
              voice: choice,
            });
            url = made.audioUrl;
          } catch {
            url = null;
          }
          if (!url) {
            await new Promise((resolve) =>
              window.setTimeout(resolve, 1200),
            );
            continue;
          }
          setNotice("");
        }
        const result = await playMentAudio(url, {
          cacheKey: opts?.cacheKey,
          respectPause: opts?.respectPause,
          expectedMinSec,
          // 두 번째 시도부터는 요소 채널로 바꿔 본다.
          forceElement: attempt === 1,
          onSoundStart: markSoundStart,
        });
        if (result === "ok") {
          setNeedSoundTap(false);
          setNotice("");
          recordMetric("ok", 1, 0);
          return "ok";
        }
        if (result === "interrupted") {
          // 다른 멘트·종료·다음곡이 끼어든 것이다. 옛 재시도가
          // 새 멘트를 끊지 않게 그대로 물러나고, 방송 구간 쪽이
          // 자기 멘트를 다시 틀지 판단한다.
          recordMetric("interrupted", 1, 0);
          return "interrupted";
        }
        if (result === "blocked") {
          recordMetric("blocked", 1, 0);
          await handleBlocked();
          return "blocked";
        }
        // 실패한 파일은 버리고 다음 시도에서 새로 만든다.
        url = null;
        if (attempt < 2) {
          setNotice("멘트 음성을 다시 만드는 중…");
        }
      }
      setNotice(
        `${voiceLabel(choice)} 음성을 재생하지 못했어요. 곡으로 넘어가요.`,
      );
      recordMetric("failed", 1, 1);
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
      return "failed";
    },
    [playMentAudio, setNeedSoundTap, synthesizeMentChunkClient],
  );

  // ---------- 곡 재생 (YouTube 임베드 직접 사용, 외부 스크립트 없음) ----------
  const clearWatchdog = useCallback(() => {
    for (const t of watchdogRef.current) window.clearTimeout(t);
    watchdogRef.current = [];
  }, []);

  const sendCommand = useCallback((func: string, args: unknown[] = []) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(JSON.stringify({ event: "command", func, args }), "*");
  }, []);

  const handshake = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      JSON.stringify({ event: "listening", id: 1, channel: "widget" }),
      "*",
    );
  }, []);

  // 소리가 막혀 배지가 떠 있을 때, 화면 어디든 첫 터치 한 번으로
  // 소리를 켠다(자막쉐어 autoUnmuteOnUserAction). 특정 버튼을
  // 정확히 누를 필요가 없다.
  const tryUnmuteNow = useCallback(() => {
    // 멘트 일시정지 중에는 화면 터치가 멘트를 깨우지 않는다.
    if (mentPausedRef.current) return;
    // 멘트 소리가 막혀 있던 경우: 청취자는 아직 아무것도 못
    // 들었으므로, 지난 시간만큼 건너뛰지 않고 멘트 처음부터
    // 다시 튼다. (경과 시간으로 시작 위치를 당기면 초반이 잘린다.)
    const segment = currentSegmentRef.current;
    if (broadcastingRef.current && phaseRef.current === "ment" && segment) {
      setNeedSoundTap(false);
      setNotice("");
      void runSegmentRef.current?.(segment, {
        resume: null,
        // 목소리를 꺼 둔 채 기록 멘트로 연 방송이어도, 소리
        // 켜기 터치로 되살리는 멘트는 그대로 들려준다.
        forceMent: true,
      }).catch(() => undefined);
      return;
    }
    const songAudio = songAudioRef.current;
    if (previewModeRef.current && songAudio && songAudio.src) {
      userPausedRef.current = false;
      songAudio.muted = false;
      songAudio.volume = songVolumeRef.current;
      songAudio
        .play()
        .then(() => {
          setNeedSoundTap(false);
          setNotice("");
          setPlayerLabel(fullSongRef.current ? "재생 중 · 전곡" : "재생 중 · 미리듣기");
          startPrefetch(true);
        })
        .catch(() => undefined);
      return;
    }
    if (loadedIdRef.current) {
      userPausedRef.current = false;
      mutedRef.current = false;
      justUnmutedAtRef.current = 0;
      setNeedSoundTap(false);
      setNotice("");
      handshake();
      sendCommand("unMute");
      sendCommand("setVolume", [Math.round(songVolumeRef.current * 100)]);
      sendCommand("playVideo");
      setPlayerLabel("버퍼링 중…");
    }
  }, [handshake, sendCommand, setNeedSoundTap, startPrefetch]);
  const tryUnmuteNowRef = useRef(tryUnmuteNow);
  tryUnmuteNowRef.current = tryUnmuteNow;

  // 첫 인터랙션(어디든 click/touch/key) 한 번으로 잠금 해제, 소리가
  // 막혀 있으면 그 터치로 바로 언뮤트한다. 유튜브 iframe을 직접 눌러
  // 포커스가 넘어가면 blur로 잡아 언뮤트한다(자막쉐어와 동일).
  useEffect(() => {
    const onGesture = () => {
      const mutedSong =
        previewModeRef.current && !!songAudioRef.current?.muted;
      const mutedEmbed = !!loadedIdRef.current && mutedRef.current;
      if (needSoundTapRef.current || mutedSong || mutedEmbed) {
        unlockAudio();
        tryUnmuteNowRef.current();
      } else if (!audioUnlockedRef.current) {
        unlockAudio();
      }
    };
    const onBlur = () => {
      if (
        document.activeElement === iframeRef.current &&
        (needSoundTapRef.current || mutedRef.current)
      ) {
        tryUnmuteNowRef.current();
      }
    };
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("touchstart", onGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener("keydown", onGesture, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("touchstart", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [unlockAudio]);

  // 볼륨 슬라이더: 저장 + 재생 중인 소리에 즉시 반영한다.
  useEffect(() => {
    storageSet("radio-ment-volume", String(mentVolume));
    if (mentGainRef.current) mentGainRef.current.gain.value = mentVolume;
    if (mentElRef.current) {
      mentElRef.current.volume = Math.min(1, mentVolume);
    }
  }, [mentVolume]);
  useEffect(() => {
    storageSet("radio-song-volume", String(songVolume));
    if (songAudioRef.current) songAudioRef.current.volume = songVolume;
    if (loadedIdRef.current) {
      sendCommand("setVolume", [Math.round(songVolume * 100)]);
    }
  }, [songVolume, sendCommand]);

  // 지금 이 기기에서 재생 중인 곡 위치(초). 채널 전환·폴백 때
  // 같은 위치부터 이어 트는 기준이다.
  const localSongPositionSec = useCallback((): number => {
    if (previewModeRef.current && songAudioRef.current) {
      return songAudioRef.current.currentTime || 0;
    }
    return timeRef.current.cur || 0;
  }, []);

  const handleEndedRef2 = useRef<() => void>(() => undefined);
  const ensureSongAudio = useCallback((): HTMLAudioElement => {
    if (!songAudioRef.current) {
      const audio = new Audio();
      audio.preload = "auto";
      audio.volume = songVolumeRef.current;
      audio.ontimeupdate = () => {
        if (!previewModeRef.current) return;
        timeRef.current = {
          cur: audio.currentTime,
          dur: Number.isFinite(audio.duration) ? audio.duration : 0,
        };
        setProgress({ ...timeRef.current });
        // v45: 곡이 끝나기 60초 전인데 다음 구간 준비분/진행 중
        // 프리페치가 없으면, 타이머가 아니라 이 미디어 이벤트로
        // 강제 재시도한다(실패 게이트 우회). 화면 꺼짐에서는
        // 1초 인터벌 안전망이 스로틀링돼 프리페치 실패 재시도가
        // 곡 종료 뒤로 밀릴 수 있었다. 준비분이 있으면 멘트
        // 버퍼·전곡 바이트 프리로드도 함께 다시 깨운다(실패분은
        // 캐시에 남지 않아 재시도가 된다). 과호출 방지 15초 간격.
        if (
          broadcastingRef.current &&
          phaseRef.current === "song" &&
          Number.isFinite(audio.duration) &&
          audio.duration > 0
        ) {
          const remaining = audio.duration - audio.currentTime;
          if (
            remaining > 0 &&
            remaining <= 60 &&
            Date.now() - lastBgKickAtRef.current >= 15000
          ) {
            const readyEntries = prefetchQueueRef.current.filter(
              (entry): entry is PreparedEntry => !!entry,
            );
            if (
              readyEntries.length === 0 &&
              !prefetchPromiseQueueRef.current.some(Boolean)
            ) {
              lastBgKickAtRef.current = Date.now();
              startPrefetch(true);
            } else if (readyEntries.length > 0) {
              lastBgKickAtRef.current = Date.now();
              // 큐 2칸 모두 멘트 버퍼·전곡 바이트를 다시 깨운다.
              for (const ready of readyEntries) {
                if (ready.segment.audioUrl) {
                  preloadMentAudio(
                    ready.segment.audioUrl,
                    ready.segment.audioBlobKey,
                  );
                } else {
                  prepareMentChunks(ready.segment);
                }
                prepareSongAudio(
                  ready.segment.videoId,
                  ready.segment.songAudioUrl,
                  ready.segment.altVideoIds,
                  { retry: true },
                );
              }
              // 앞 칸만 차 있으면 뒤 칸 채우기도 함께 깨운다.
              if (readyEntries.length < 2) startPrefetch();
            }
          }
        }
      };
      audio.onloadedmetadata = () => {
        if (!previewModeRef.current) return;
        timeRef.current.dur = Number.isFinite(audio.duration)
          ? audio.duration
          : 0;
        if (pendingSeekRef.current > 0 && Number.isFinite(audio.duration)) {
          try {
            audio.currentTime = Math.min(
              pendingSeekRef.current,
              Math.max(0, audio.duration - 0.05),
            );
            timeRef.current.cur = audio.currentTime;
          } catch {
            /* seek 불가하면 처음부터 재생된다 */
          }
          pendingSeekRef.current = 0;
        }
        setProgress({ ...timeRef.current });
      };
      audio.onplaying = () => {
        if (!previewModeRef.current) return;
        playerStateRef.current = YT_PLAYING;
        setPlaying(true);
        if (audio.muted) {
          // 무음 폴백으로 출발한 상태. playing 순간 언뮤트를 재시도하고
          // (시네마 패턴), 그래도 막히면 배지를 유지해 첫 터치로 켠다.
          setPlayerLabel("소리 켜기 필요");
          setNeedSoundTap(true);
          pendingFastUnmuteRef.current?.();
          return;
        }
        for (const t of watchdogRef.current) window.clearTimeout(t);
        watchdogRef.current = [];
        setPlayerLabel(fullSongRef.current ? "재생 중 · 전곡" : "재생 중 · 미리듣기");
        setNeedSoundTap(false);
        markDirectSounded();
      };
      audio.onpause = () => {
        if (!previewModeRef.current || audio.ended) return;
        if (playerStateRef.current === YT_PLAYING) {
          playerStateRef.current = YT_PAUSED;
        }
        setPlaying(false);
        // 언뮤트 직후 정책이 멈춰 세운 경우 배지로 첫 터치를 받는다.
        if (!userPausedRef.current && needSoundTapRef.current) {
          setPlayerLabel("소리 켜기 필요");
        }
      };
      audio.onended = () => {
        if (!previewModeRef.current) return;
        previewModeRef.current = false;
        // 30초 미리듣기로 떨어졌던 곡이면, 그사이 전곡 다운로드가
        // 끝났는지 확인해 전곡으로 이어 튼다. 미리듣기만 듣고 다음
        // 곡으로 넘어가 버리는 일을 막는다.
        const song = currentSongRef.current;
        if (
          !fullSongRef.current &&
          song?.videoId &&
          previewUpgradeDoneRef.current !== song.videoId
        ) {
          const videoId = song.videoId;
          const token = playTokenRef.current;
          previewUpgradeDoneRef.current = videoId;
          setPlayerLabel("전곡 준비 중…");
          void (async () => {
            const prep = prepareSongAudio(videoId, song.songAudioUrl, song.altVideoIds, {
              retry: true,
            });
            const audioUrl = prep
              ? await Promise.race([
                  prep,
                  new Promise<null>((resolve) =>
                    window.setTimeout(() => resolve(null), 6000),
                  ),
                ])
              : null;
            if (token !== playTokenRef.current) return;
            if (audioUrl) {
              const ready = { ...song, songAudioUrl: audioUrl };
              currentSongRef.current = ready;
              setCurrent(ready);
              setNotice("");
              playSongAudioRef.current(
                ready,
                songBlobUrlRef.current.get(audioUrl) ?? audioUrl,
                true,
                Math.max(0, localSongPositionSec()),
              );
            } else if (
              broadcastingRef.current &&
              phaseRef.current === "song" &&
              song.videoId
            ) {
              // 미리듣기가 끝나도 곡은 계속 흐른다. 다음 곡으로
              // 넘기지 않고 같은 위치의 유튜브 채널로 이어 붙는다.
              candidatesRef.current = [song.videoId, ...(song.altVideoIds ?? [])];
              loadCandidateRef.current(0, Math.max(0, localSongPositionSec()));
            } else {
              handleEndedRef2.current();
            }
          })();
          return;
        }
        handleEndedRef2.current();
      };
      audio.onerror = () => {
        if (!previewModeRef.current) return;
        previewModeRef.current = false;
        const song = currentSongRef.current;
        const target = Math.max(0, localSongPositionSec());
        if (fullSongRef.current && song?.previewUrl && target < 25) {
          setNotice("전곡 음원을 못 틀어 미리듣기로 바꿔요.");
          playSongAudioRef.current(song, song.previewUrl, false, target);
        } else if (song?.videoId) {
          setNotice("음원을 못 틀어 유튜브로 바꿔요.");
          candidatesRef.current = [song.videoId, ...(song.altVideoIds ?? [])];
          loadCandidateRef.current(0, target);
        } else {
          setPlaying(false);
          setPlayerLabel("재생 불가");
          setNotice("이 곡을 재생하지 못했어요.");
        }
      };
      songAudioRef.current = audio;
    }
    return songAudioRef.current;
  }, [
    prepareSongAudio,
    localSongPositionSec,
    markDirectSounded,
    startPrefetch,
    preloadMentAudio,
    prepareMentChunks,
  ]);
  const ensureSongAudioRef = useRef(ensureSongAudio);
  ensureSongAudioRef.current = ensureSongAudio;

  const stopPreview = useCallback(() => {
    previewModeRef.current = false;
    songPlaySeqRef.current += 1;
    pendingFastUnmuteRef.current = null;
    const audio = songAudioRef.current;
    if (audio) {
      audio.pause();
      audio.muted = false;
      audio.removeAttribute("src");
      audio.load();
    }
  }, []);

  // 오디오 채널 재생: 전곡 음원이 기본, 30초 미리듣기는 폴백.
  const playSongAudio = useCallback(
    (
      _song: Song,
      url: string,
      isFull: boolean,
      startAtSec = 0,
      opts?: { paused?: boolean },
    ) => {
      // 곡 소리가 나기 시작하면 오프닝 배경음은 접는다(멘트 없이
      // 곡으로 바로 온 경우 포함). 패드가 없으면 아무 일도 없다.
      stopIntroPad(1.4);
      clearWatchdog();
      setEmbed(null);
      loadedIdRef.current = null;
      // 일시정지 중 소리만으로 바꾼 경우: 음원을 그 위치에 걸어만
      // 두고 재생은 하지 않는다. 재생 버튼이 이 요소를 이어 튼다.
      userPausedRef.current = !!opts?.paused;
      previewModeRef.current = true;
      fullSongRef.current = isFull;
      playerStateRef.current = -1;
      timeRef.current = { cur: Math.max(0, startAtSec), dur: 0 };
      setProgress({ cur: Math.max(0, startAtSec), dur: 0 });
      setPlaying(false);
      setNeedSoundTap(false);
      setPlayerLabel(opts?.paused ? "일시정지" : "버퍼링 중…");
      const audio = ensureSongAudio();
      const seq = ++songPlaySeqRef.current;
      pendingFastUnmuteRef.current = null;
      pendingSeekRef.current = Math.max(0, startAtSec);
      audio.muted = false;
      audio.volume = songVolumeRef.current;
      audio.playbackRate = 1;
      audio.src = url;
      audio.load();
      if (startAtSec > 0 && audio.readyState >= 1 && Number.isFinite(audio.duration)) {
        try {
          audio.currentTime = Math.min(startAtSec, Math.max(0, audio.duration - 0.05));
          pendingSeekRef.current = 0;
        } catch {
          /* 메타데이터 도착 시 다시 seek한다 */
        }
      }
      if (opts?.paused) return;
      // 시네마 패턴: 먼저 소리 있는 재생을 시도하고, 자동재생 정책에
      // 막히면 무음 재생으로 출발한 뒤 50ms 뒤 + playing 순간에
      // 언뮤트를 시도한다. 그래도 막히면 배지를 띄우고 화면 어디든
      // 첫 터치 한 번으로 소리를 켠다(자막쉐어).
      const fastUnmute = () => {
        if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
        if (!audio.muted) return;
        audio.muted = false;
        audio.volume = songVolumeRef.current;
        window.setTimeout(() => {
          if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
          if (userPausedRef.current || audio.ended) return;
          if (!audio.paused && !audio.muted) {
            pendingFastUnmuteRef.current = null;
            setNeedSoundTap(false);
            setNotice("");
            setPlayerLabel(
              fullSongRef.current ? "재생 중 · 전곡" : "재생 중 · 미리듣기",
            );
          } else {
            setPlaying(false);
            setPlayerLabel("소리 켜기 필요");
            setNeedSoundTap(true);
            setNotice("브라우저가 소리 자동재생을 막았어요. 화면을 한 번 눌러주세요.");
          }
        }, 350);
      };
      const attemptPlay = () => {
        if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
        if (pendingSeekRef.current > 0 && audio.readyState >= 1 && Number.isFinite(audio.duration)) {
          try {
            audio.currentTime = Math.min(
              pendingSeekRef.current,
              Math.max(0, audio.duration - 0.05),
            );
            pendingSeekRef.current = 0;
          } catch {
            /* 다음 폴링에서 다시 맞춘다 */
          }
        }
        audio.play().catch(() => {
        if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
        audio.muted = true;
        pendingFastUnmuteRef.current = fastUnmute;
        audio
          .play()
          .then(() => {
            if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
            setPlayerLabel("소리 켜기 필요");
            setNeedSoundTap(true);
            window.setTimeout(fastUnmute, 50);
          })
          .catch(() => {
            if (seq !== songPlaySeqRef.current || !previewModeRef.current) return;
            pendingFastUnmuteRef.current = null;
            setPlaying(false);
            setPlayerLabel("재생 대기 중");
            setNeedSoundTap(true);
            setNotice("자동재생이 막혔어요. 화면을 한 번 눌러주세요.");
          });
        });
      };
      attemptPlay();
      // 재생이 시작되지도, 오류가 나지도 않고 멈추는 경우를 잡는다.
      // 10초 안에 소리가 안 나면 다음 채널로 자동 전환한다.
      watchdogRef.current.push(
        window.setTimeout(() => {
          if (!previewModeRef.current || needSoundTapRef.current) return;
          if (!audio.paused && audio.muted) {
            // 무음으로만 흐르고 있으면 배지를 띄워 첫 터치로 켠다.
            setPlayerLabel("소리 켜기 필요");
            setNeedSoundTap(true);
            setNotice("브라우저가 소리 자동재생을 막았어요. 화면을 한 번 눌러주세요.");
            return;
          }
          if (!audio.paused && audio.currentTime > 0) return;
          const song = currentSongRef.current;
          const target = Math.max(0, localSongPositionSec());
          if (fullSongRef.current && song?.previewUrl && target < 25) {
            setNotice("전곡 재생이 시작되지 않아 미리듣기로 바꿔요.");
            playSongAudioRef.current(song, song.previewUrl, false, target);
          } else if (song?.videoId) {
            setNotice("음원 재생이 시작되지 않아 유튜브로 바꿔요.");
            candidatesRef.current = [song.videoId, ...(song.altVideoIds ?? [])];
            loadCandidateRef.current(0, target);
          } else {
            setPlaying(false);
            setPlayerLabel("재생 대기 중");
            setNeedSoundTap(true);
          }
        }, 10000),
      );
    },
    [
      clearWatchdog,
      ensureSongAudio,
      setNeedSoundTap,
      localSongPositionSec,
      stopIntroPad,
    ],
  );
  const playSongAudioRef = useRef(playSongAudio);
  playSongAudioRef.current = playSongAudio;

  const loadCandidate = useCallback(
    (index: number, startAtSec = 0, opts?: { paused?: boolean }) => {
      const id = candidatesRef.current[index];
      if (!id) return;
      stopIntroPad(1.4);
      loadedIdRef.current = id;
      // 일시정지 중 화면 보기로 바꾼 경우: autoplay를 끄고 영상을
      // 그 위치에 띄워만 둔다. 재생 버튼(또는 영상 직접 탭)이
      // 이어 틀고, 그때 PLAYING 수신에서 언뮤트까지 이어진다.
      userPausedRef.current = !!opts?.paused;
      previewModeRef.current = false;
      songPlaySeqRef.current += 1;
      pendingFastUnmuteRef.current = null;
      if (songAudioRef.current) {
        songAudioRef.current.pause();
        songAudioRef.current.muted = false;
      }
      // 무음 자동재생으로 시작한다(항상 허용됨). 재생이 시작되면
      // onMessage에서 바로 소리를 켠다. 소리 있는 자동재생은 멘트
      // 뒤라 사용자 제스처가 만료돼 막히는 경우가 많다.
      mutedRef.current = true;
      justUnmutedAtRef.current = 0;
      playerReadyRef.current = false;
      playerStateRef.current = -1;
      timeRef.current = { cur: Math.max(0, startAtSec), dur: 0 };
      setProgress({ cur: Math.max(0, startAtSec), dur: 0 });
      setPlaying(false);
      setNeedSoundTap(false);
      setPlayerLabel(opts?.paused ? "일시정지" : "버퍼링 중…");
      setEmbed({
        id,
        nonce: Date.now(),
        startSec: Math.floor(Math.max(0, startAtSec)),
        autoplay: !opts?.paused,
      });
      clearWatchdog();
      watchdogRef.current.push(
        window.setTimeout(() => {
          if (userPausedRef.current || previewModeRef.current) return;
          if (playerStateRef.current !== YT_PLAYING) {
            handshake();
            sendCommand("mute");
            sendCommand("playVideo");
          }
        }, 4000),
      );
      watchdogRef.current.push(
        window.setTimeout(() => {
          // 음원 채널이 이미 재생 중이면 임베드 워치독 안내를 띄우지 않는다.
          if (userPausedRef.current || previewModeRef.current) return;
          if (playerStateRef.current !== YT_PLAYING) {
            setPlaying(false);
            setPlayerLabel("재생 대기 중");
            setNeedSoundTap(true);
            setNotice(
              playerReadyRef.current
                ? "곡이 자동으로 시작되지 않았어요. 아래 버튼이나 플레이어를 한 번 눌러주세요."
                : "플레이어 응답이 없어요. 플레이어의 재생 버튼을 직접 한 번 눌러주세요.",
            );
          } else if (mutedRef.current) {
            // 상태 메시지는 오는데 소리가 안 켜진 경우 한 번 더 켠다.
            mutedRef.current = false;
            justUnmutedAtRef.current = Date.now();
            sendCommand("unMute");
            sendCommand("setVolume", [Math.round(songVolumeRef.current * 100)]);
          }
        }, 12000),
      );
    },
    [clearWatchdog, handshake, sendCommand, stopIntroPad],
  );
  const loadCandidateRef = useRef(loadCandidate);
  loadCandidateRef.current = loadCandidate;

  const playSong = useCallback(
    (
      song: Song,
      forceVideo = false,
      opts?: {
        fullWaitMs?: number;
        startAtSec?: number;
        // 직접 누른 곡의 전곡이 아직 준비 안 됐을 때: 다음 멘트
        // 생성을 곡이 소리 날 때까지 미룬다. 같이 돌리면 서버
        // 자원을 나눠 써 전곡 준비가 더 늦어지고, 곡이 실패하면
        // 준비된 새 멘트가 곧바로 이어져 누른 곡이 무시된다.
        // 소리가 나면 1초 인터벌 안전망이 준비를 시작한다.
        deferPrefetchUntilPlaying?: boolean;
        // 일시정지 중 화면 보기↔소리만 전환: 채널만 바꾸고
        // 멈춘 상태와 위치를 그대로 유지한다.
        startPaused?: boolean;
        // 설정에서 채널만 바꾼 경우. 소리만으로 바꿨는데 전곡
        // 음원을 못 받으면 유튜브 채널에 남는다는 안내를 띄운다.
        channelSwitch?: boolean;
      },
    ) => {
      const startAtSec = Math.max(0, opts?.startAtSec ?? 0);
      const startPaused = !!opts?.startPaused;
      setCurrent(song);
      currentSongRef.current = song;
      // 멘트 구간 곡이 아니면 현재 구간을 비운다. 직접 누른 곡
      // 뒤에 옛 멘트 구간이 남아 있으면 안 된다.
      if (
        currentSegmentRef.current &&
        (currentSegmentRef.current.songTitle !== song.title ||
          (currentSegmentRef.current.videoId ?? null) !== (song.videoId ?? null))
      ) {
        currentSegmentRef.current = null;
      }
      previewUpgradeDoneRef.current = null;
      setProgress({ cur: startAtSec, dur: 0 });
      setNotice("");
      // 곡 재생을 걸고 다음 멘트 준비는 그 뒤에 건다.
      if (!opts?.deferPrefetchUntilPlaying) {
        window.setTimeout(() => startPrefetch(true), 0);
      }
      const token = ++playTokenRef.current;
      if (!forceVideo && !showVideoRef.current) {
        if (song.songAudioUrl) {
          playSongAudio(song, playableSongUrl(song.songAudioUrl), true, startAtSec, {
            paused: startPaused,
          });
          return;
        }
        if (song.videoId) {
          const videoId = song.videoId;
          // 멘트 중에 걸어 둔 준비(대체 후보 헤지+재시도)를 그대로
          // 이어받는다. 서버 다운로드 실패 표시가 있어도 여기서
          // 다시 시도해 미리듣기로 고정되지 않게 한다.
          const prep = prepareSongAudio(videoId, null, song.altVideoIds, {
            retry: true,
          });
          // 일시정지 중 전환은 전곡 준비를 기다리며 빈 화면을
          // 만들지 않는다. 폴백 채널을 멈춘 채로 먼저 걸고,
          // 전곡이 도착하면 멈춘 위치 그대로 갈아탄다.
          const waitMs = startPaused
            ? 0
            : (opts?.fullWaitMs ?? (song.previewUrl ? 15000 : 20000));
          const fallback = () => {
            if (song.previewUrl && startAtSec < 25) {
              playSongAudio(song, song.previewUrl, false, startAtSec, {
                paused: startPaused,
              });
            } else {
              candidatesRef.current = [videoId, ...(song.altVideoIds ?? [])];
              loadCandidate(0, startAtSec, { paused: startPaused });
            }
          };
          // 전곡이 늦게 준비되면 폴백 채널을 먼저 틀고, 전곡이
          // 도착하면 그 위치로 갈아탄다. 도착 시점에 일시정지
          // 중이면(전환 중 멈췄거나 멈춘 채 전환했으면) 소리를
          // 내지 않고 멈춘 위치에 걸어만 둔다.
          const switchWhenReady = () => {
            if (!prep) return;
            void prep.then((audioUrl) => {
              if (token !== playTokenRef.current) return;
              if (!audioUrl) {
                if (
                  opts?.channelSwitch &&
                  !showVideoRef.current &&
                  loadedIdRef.current
                ) {
                  setNotice(
                    "전곡 음원을 못 받아 유튜브 소리로 이어져요. 화면을 끄면 멈출 수 있어요.",
                  );
                }
                return;
              }
              if (fullSongRef.current && previewModeRef.current) return;
              const ready = { ...song, songAudioUrl: audioUrl };
              currentSongRef.current = ready;
              setCurrent(ready);
              setNotice("");
              const atSec = Math.max(0, localSongPositionSec());
              playSongAudio(ready, playableSongUrl(audioUrl), true, atSec, {
                paused:
                  phaseRef.current === "paused" && userPausedRef.current,
              });
            });
          };
          if (waitMs <= 0 || !prep) {
            fallback();
            switchWhenReady();
            return;
          }
          setEmbed(null);
          loadedIdRef.current = null;
          // 전곡을 받는 동안 이전 곡이 계속 울리면 누른 곡이
          // 무시된 것처럼 들린다. 준비 중에는 이전 소리를 접는다.
          stopPreview();
          sendCommand("pauseVideo");
          setPlaying(false);
          setPlayerLabel("전곡 준비 중…");
          setNotice("전곡 음원을 받는 중이에요. 잠시만 기다려주세요.");
          void (async () => {
            const audioUrl = await Promise.race([
              prep,
              new Promise<null>((resolve) =>
                window.setTimeout(() => resolve(null), waitMs),
              ),
            ]);
            if (token !== playTokenRef.current) return;
            if (audioUrl) {
              const ready = { ...song, songAudioUrl: audioUrl };
              currentSongRef.current = ready;
              setCurrent(ready);
              setNotice("");
              playSongAudio(ready, playableSongUrl(audioUrl), true, startAtSec, {
                paused:
                  phaseRef.current === "paused" && userPausedRef.current,
              });
            } else {
              fallback();
              switchWhenReady();
            }
          })();
          return;
        }
        if (song.previewUrl && startAtSec < 25) {
          playSongAudio(song, song.previewUrl, false, startAtSec, {
            paused: startPaused,
          });
          return;
        }
      }
      if (!song.videoId) {
        if (song.previewUrl) {
          playSongAudio(song, song.previewUrl, false, startAtSec, {
            paused: startPaused,
          });
          return;
        }
        setPlaying(false);
        setPlayerLabel("재생 링크 없음");
        setNotice(`「${song.title}」 재생 링크를 찾지 못했어요. 다음곡 추천을 눌러보세요.`);
        return;
      }
      candidatesRef.current = [song.videoId, ...(song.altVideoIds ?? [])];
      loadCandidate(0, startAtSec, { paused: startPaused });
    },
    [
      loadCandidate,
      playSongAudio,
      playableSongUrl,
      prepareSongAudio,
      sendCommand,
      startPrefetch,
      stopPreview,
      localSongPositionSec,
    ],
  );

  const segmentToSong = useCallback((segment: Segment): Song => ({
    title: segment.songTitle,
    artist: segment.songArtist,
    videoId: segment.videoId,
    altVideoIds: segment.altVideoIds,
    previewUrl: segment.previewUrl,
    artworkUrl: segment.artworkUrl,
    songAudioUrl: segment.songAudioUrl,
    downloadFailed: segment.songDownloadFailed,
  }), []);

  // 구간 하나를 실행한다: 멘트 -> 곡.
  const runSegment = useCallback(
    async (
      segment: Segment,
      opts?: {
        resume?: ResumeState | null;
        // 기록 멘트를 직접 눌러 방송을 여는 경우. 목소리를 꺼 둔
        // 상태여도 누른 멘트 자체는 들려준다.
        forceMent?: boolean;
      },
    ) => {
      const run = ++mentRunRef.current;
      // 새 구간이 시작되면 이전 멘트에 걸어 둔 일시정지는 푼다.
      // 다음곡·채팅처럼 명시적으로 넘어온 멘트까지 멈춰 있으면
      // 안 된다.
      if (mentPausedRef.current) {
        setMentPaused(false);
        mentPauseStartedAtRef.current = 0;
        const ctx = audioCtxRef.current;
        if (ctx && ctx.state !== "running") {
          void ctx.resume().catch(() => undefined);
        }
      }
      currentSegmentRef.current = segment;
      phaseRef.current = "ment";
      // 멘트가 시작되면 열려 있던 가사 패널을 함께 닫는다. 곡
      // 종료·다음곡 추천·신청곡 등 어떤 경로로 멘트에 들어와도
      // 이 지점을 거치므로 가사창이 열린 채 멘트를 가리지 않는다.
      // closeLyrics가 오버레이 히스토리 항목까지 걷어내고, 설정
      // 팝업 등 다른 오버레이는 건드리지 않는다.
      closeLyrics();
      // 멘트 소리가 나가기 전에 글자부터 피드에 올린다. 이미 기록된
      // 구간(채팅 답장 등)이면 같은 텍스트가 있어 중복 표시되지 않는다.
      setPendingMent({
        id: -Date.now(),
        role: "dj",
        text: segment.ment,
        songTitle: segment.songTitle || null,
        songArtist: segment.songArtist || null,
        videoId: segment.videoId,
        videoTitle: segment.videoTitle,
        audioUrl: segment.audioUrl,
        voice: segment.voice,
        previewUrl: segment.previewUrl,
        artworkUrl: segment.artworkUrl,
        songAudioUrl: segment.songAudioUrl,
        segmentType: segment.segmentType,
        corner: segment.corner,
        clientRequestId: null,
        createdAt: new Date().toISOString(),
      });
      mentPhaseStartRef.current = Date.now();
      playTokenRef.current += 1;
      userPausedRef.current = true;
      stopPreview();
      sendCommand("pauseVideo");
      setEmbed(null);
      loadedIdRef.current = null;
      setPlaying(false);
      if (segment.songTitle) {
        const song = segmentToSong(segment);
        setCurrent(song);
        currentSongRef.current = song;
        // 멘트가 나가기 전에 전곡 준비를 건다. 멘트 시간 전체가
        // 다운로드 시간이다. 서버에서 실패했어도 대체 후보로
        // 다시 시도한다(실패했다고 미리듣기로 고정하지 않는다).
        prepareSongAudio(segment.videoId, segment.songAudioUrl, segment.altVideoIds, {
          retry: true,
        });
      }
      if (segment.audioUrl) {
        preloadMentAudio(segment.audioUrl, segment.audioBlobKey);
      } else {
        // 전체 음성이 아직이면 청크 합성을 지금 전부 걸어 둔다.
        // speak의 청크 호출과 single-flight로 합쳐진다.
        prepareMentChunks(segment);
      }
      // 다음 구간 프리페치는 곡 시작이 아니라 멘트 첫 소리
      // 순간에 시작한다(v75). 멘트 길이만큼 준비 시간이 늘어난다.
      let earlyPrefetchStarted = false;
      const startEarlyPrefetch = () => {
        if (earlyPrefetchStarted) return;
        earlyPrefetchStarted = true;
        if (run !== mentRunRef.current || !broadcastingRef.current) return;
        if (segment.playSong && segment.songTitle) startPrefetch(true);
      };
      setPlayerLabel("멘트 중");
      setProgress({
        cur: 0,
        dur: Math.min(75, Math.max(4, segment.ment.length / 6 + 1.5)),
      });
      const playSegmentMent = async (): Promise<
        "ok" | "blocked" | "failed" | "interrupted"
      > => {
        if (liveRef.current.voiceChoice === "off" && !opts?.forceMent) {
          startEarlyPrefetch();
          await new Promise((resolve) => window.setTimeout(resolve, 500));
          return "ok";
        }
        if (opts?.forceMent && segment.audioUrl) {
          const expectedMinSec = expectedMentMinSec(segment.ment);
          let result = await playMentAudio(segment.audioUrl, {
            cacheKey: segment.audioBlobKey,
            respectPause: true,
            expectedMinSec,
            onSoundStart: startEarlyPrefetch,
          });
          if (result === "failed") {
            // 채널을 바꿔 한 번 더 틀고, 그래도 안 되면 음성을
            // 다시 만들어 재생한다. 바로 곡으로 넘어가면 누른
            // 멘트가 스킵된 것처럼 들린다.
            result = await playMentAudio(segment.audioUrl, {
              cacheKey: segment.audioBlobKey,
              respectPause: true,
              expectedMinSec,
              forceElement: true,
              onSoundStart: startEarlyPrefetch,
            });
          }
          if (result === "failed" && liveRef.current.voiceChoice !== "off") {
            return speak(segment.ment, null, segment.voiceError, {
              respectPause: true,
              chunks: segment.mentChunks,
              chunkAudioUrls: segment.mentChunkAudioUrls,
              onFirstSound: startEarlyPrefetch,
            });
          }
          if (result === "blocked") {
            setNeedSoundTap(true);
            setNotice("멘트 음성 재생이 막혔어요. 화면을 한 번 눌러주세요.");
            // 바로 곡으로 넘어가지 않고 멘트 길이만큼 기다린다.
            // 그 사이 화면을 누르면 멘트 처음부터 다시 나온다.
            const waitSec = Math.min(
              35,
              Math.max(2, segment.ment.length / 7),
            );
            await new Promise((resolve) =>
              window.setTimeout(resolve, waitSec * 1000),
            );
            return "blocked";
          }
          if (result === "failed") {
            setNotice("멘트 음성을 재생하지 못했어요. 곡으로 넘어가요.");
          }
          return result;
        }
        return speak(segment.ment, segment.audioUrl, segment.voiceError, {
          cacheKey: segment.audioBlobKey,
          respectPause: true,
          chunks: segment.mentChunks,
          chunkAudioUrls: segment.mentChunkAudioUrls,
          onFirstSound: startEarlyPrefetch,
        });
      };
      let mentResult = await playSegmentMent();
      // 기록 멘트 다시 듣기·목소리 미리듣기가 방송 멘트를 끊으면
      // 예전에는 중단이 성공으로 처리돼 바로 곡으로 넘어갔다.
      // 끼어든 멘트가 끝날 때까지 기다렸다가 방송 멘트를 처음부터
      // 다시 틀고, 그 뒤에야 곡으로 간다. 종료·다음곡·직접 재생은
      // run이 바뀌어 여기서 되살아나지 않는다.
      for (
        let replay = 0;
        mentResult === "interrupted" &&
        replay < 3 &&
        run === mentRunRef.current &&
        broadcastingRef.current &&
        liveRef.current.voiceChoice !== "off";
        replay++
      ) {
        while (
          mentActiveRef.current &&
          run === mentRunRef.current &&
          broadcastingRef.current
        ) {
          await new Promise((resolve) => window.setTimeout(resolve, 200));
        }
        if (run !== mentRunRef.current || !broadcastingRef.current) break;
        mentPhaseStartRef.current = Date.now();
        setProgress({
          cur: 0,
          dur: Math.min(75, Math.max(4, segment.ment.length / 6 + 1.5)),
        });
        mentResult = await playSegmentMent();
      }
      // 멘트 일시정지 중에는 곡으로 넘어가지 않는다. 재개 후
      // 멘트가 끝나면 평소대로 곡이 이어진다.
      while (
        mentPausedRef.current &&
        run === mentRunRef.current &&
        broadcastingRef.current
      ) {
        await new Promise((resolve) => window.setTimeout(resolve, 200));
      }
      if (run !== mentRunRef.current || !broadcastingRef.current) return;
      if (segment.playSong && segment.songTitle) {
        phaseRef.current = "song";
        userPausedRef.current = false;
        playSong(segmentToSong(segment), false, {
          fullWaitMs: segment.songAudioUrl ? 0 : 10000,
          // 직접 눌러 연 방송의 곡이면 소리가 날 때까지 다음
          // 멘트 준비를 미룬다(누른 곡이 먼저다).
          deferPrefetchUntilPlaying:
            !!directPlayRef.current &&
            !directPlayRef.current.sounded &&
            !segment.songAudioUrl,
        });
      } else if (opts?.resume) {
        phaseRef.current = "song";
        userPausedRef.current = false;
        playSong(opts.resume.song, false, {
          startAtSec: opts.resume.positionSec,
          fullWaitMs: 0,
        });
      } else {
        phaseRef.current = "idle";
        setPlayerLabel("대기 중");
      }
    },
    [
      playMentAudio,
      playSong,
      preloadMentAudio,
      prepareMentChunks,
      prepareSongAudio,
      segmentToSong,
      sendCommand,
      setMentPaused,
      setNeedSoundTap,
      speak,
      startPrefetch,
      stopPreview,
    ],
    // closeLyrics는 ref와 setState만 읽는 안정적인 동작이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  );
  runSegmentRef.current = runSegment as typeof runSegmentRef.current;

  // 구간 기록을 피드에 올린다. 멘트 재생과 병렬로 돌리되, 한 번
  // 실패하면 멘트 글자가 영영 안 올라오므로 몇 번 재시도한다.
  // segmentKey가 있어 재시도해도 중복 기록되지 않는다.
  const revealWithRetry = useCallback(
    (segment: Segment) => {
      void (async () => {
        for (const waitMs of [0, 1500, 4000]) {
          if (waitMs > 0) {
            await new Promise((resolve) => window.setTimeout(resolve, waitMs));
          }
          try {
            await api.revealSegment({
              instanceId: instanceIdRef.current,
              label: deviceLabelRef.current,
              segment,
            });
            await invalidate();
            return;
          } catch {
            // 다음 재시도로 넘어간다.
          }
        }
      })();
    },
    [invalidate],
  );

  const fetchAndRun = useCallback(
    async (
      intent: "start" | "next" | "advance" = "next",
      hint?: string,
      genreOverride?: Genre,
    ) => {
      const myFetch = ++fetchSeqRef.current;
      if (intent !== "advance") intentSeqRef.current += 1;
      broadcastingRef.current = true;
      setBroadcasting(true);
      liveRef.current.broadcasting = true;
      // PD 답장 대기 중에 곡이 끝나면, 옛 방향으로 다음 구간을
      // 만들지 않고 답장이 올 때까지 기다린다. 답장이 신청곡
      // 접수·주제 변경이면 그 방향으로, 일반 대화면 준비해 둔
      // 구간 그대로 이어진다.
      if (intent === "advance" && chatPendingRef.current) {
        setBusy("DJ가 다음 곡을 고르는 중…");
        const waitStart = Date.now();
        while (
          chatPendingRef.current &&
          myFetch === fetchSeqRef.current &&
          broadcastingRef.current &&
          Date.now() - waitStart < 180000
        ) {
          await new Promise((resolve) => window.setTimeout(resolve, 500));
        }
        if (myFetch !== fetchSeqRef.current || !broadcastingRef.current) {
          return;
        }
        setBusy("");
      }
      // 곡이 끝나기 전에 시작한 프리페치가 아직 도는 중이면, 같은
      // 구간을 또 만들지 않고 그 결과를 기다린다. 중복 생성이
      // 겹치면 서로 서버 자원을 나눠 써 둘 다 결과 확인 시간을
      // 넘기고, 준비분이 버려진 채 방송이 멈춘다(2026-12-19 실측).
      // 채팅 맥락 재생성이 도는 중이어도 옛 준비분 폴백이 있으면
      // 곡 종료 자동 전환은 기다리지 않고 바로 이어진다. 다음곡
      // 버튼(intent=next)은 새 맥락 멘트를 기다린다.
      if (
        !hint &&
        !prefetchQueueRef.current[0] &&
        prefetchPromiseQueueRef.current[0] &&
        !(intent === "advance" && fallbackPrefetchRef.current)
      ) {
        setBusy(
          intent === "start"
            ? "DJ가 방송을 여는 중…"
            : "DJ가 다음 곡을 고르는 중…",
        );
        await Promise.race([
          (prefetchPromiseQueueRef.current[0] ?? Promise.resolve(null)).catch(
            () => null,
          ),
          new Promise((resolve) => window.setTimeout(resolve, 90000)),
        ]);
        if (myFetch !== fetchSeqRef.current || !broadcastingRef.current) {
          return;
        }
        setBusy("");
      }
      // 미리 준비해 둔 다음 멘트가 있으면 곡 종료 즉시, 방송을
      // 종료했다 다시 시작할 때도 생성 대기 없이 바로 이어진다.
      // 단, 주제·장르·목소리·멘트 길이 중 하나라도 준비할 때와
      // 다르면 옛 기준으로 준비된 멘트·곡은 폐기하고 새로 만든다.
      // 채팅 맥락 재생성이 아직 안 끝났으면 자동 전환에 한해 옛
      // 준비분 폴백을 써서 전환을 늦추지 않는다.
      const readyEntry = !hint
        ? (prefetchQueueRef.current[0] ??
          (intent === "advance" ? fallbackPrefetchRef.current : null))
        : null;
      const externalStale =
        !!readyEntry &&
        ["weather", "news", "issue"].includes(
          readyEntry.segment.segmentType ?? "",
        ) &&
        Date.now() - readyEntry.preparedAt > 3 * 60 * 60_000;
      if (
        readyEntry &&
        !externalStale &&
        samePreparedCriteria(readyEntry.criteria, {
          topic: liveRef.current.topic,
          genre: genreOverride ?? liveRef.current.genre,
          voiceChoice: liveRef.current.voiceChoice,
          mentLength: liveRef.current.mentLength,
        })
      ) {
        if (readyEntry === fallbackPrefetchRef.current) {
          // 옛 폴백을 썼으면 새 맥락 재생성이 뒤늦게 도착해 다음
          // 준비분으로 잡히지 않게 세대를 올리고 큐를 비운다.
          prefetchGenRef.current += 1;
          prefetchQueueRef.current = [null, null];
          prefetchPromiseQueueRef.current = [null, null];
        } else {
          // 앞 칸 소비: 뒤 칸(완성분·생성 중 모두)을 앞으로
          // 당긴다. 생성 중이던 뒤 칸은 세대 토큰을 유지한 채
          // 앞 칸 생성이 되어 FIFO 순서 그대로 이어진다. 빈
          // 뒤 칸은 멘트 첫 소리·안전망이 다시 채운다.
          prefetchQueueRef.current = [prefetchQueueRef.current[1] ?? null, null];
          prefetchPromiseQueueRef.current = [
            prefetchPromiseQueueRef.current[1] ?? null,
            null,
          ];
          prefetchFailAtRef.current = [prefetchFailAtRef.current[1] ?? 0, 0];
        }
        fallbackPrefetchRef.current = null;
        refreshNextMentState();
        setBusy("");
        revealWithRetry(readyEntry.segment);
        setNotice("");
        await runSegment(readyEntry.segment);
        return;
      }
      if (readyEntry) {
        if (readyEntry === fallbackPrefetchRef.current) {
          // 폴백만 낡았으면 새 맥락 재생성 큐는 그대로 둔다.
          fallbackPrefetchRef.current = null;
        } else {
          // 앞 칸이 낡았으면 같은 기준으로 만든 뒤 칸도 함께
          // 폐기한다(2칸 전부).
          discardPrefetch();
        }
        refreshNextMentState();
      }
      setBusy(intent === "start" ? "DJ가 방송을 여는 중…" : "DJ가 다음 곡을 고르는 중…");
      try {
        // 생성하는 동안 주제가 바뀌거나 PD가 신청곡을 접수하면
        // 옛 방향으로 만든 구간은 버리고 다시 만든다.
        for (let attempt = 0; attempt < 4; attempt++) {
          const topicAtStart = liveRef.current.topic;
          const pdSeqAtStart = pdSeqRef.current;
          const avoid: string[] = [];
          const cur = currentSongRef.current;
          if (cur?.title && intent !== "start") avoid.push(`${cur.artist} - ${cur.title}`);
          // 구간 생성이 길어 앱이 결과를 확인하지 못하면 오류로
          // 끝날 수 있다. 방송 시작이 그 한 번으로 죽지 않게
          // 같은 요청을 다시 시도한다. 생성 중에 종료·새 조작이
          // 있었으면 재시도하지 않는다. 곡 종료 자동 전환(advance)은
          // 청취자가 앞에 없을 수 있는 연속 재생이라, 몇 번 실패했다고
          // 방송을 접지 않고 간격을 늘리며 계속 다시 확인한다.
          // 서버는 완성된 구간을 붙잡아 두므로 재확인이 곧바로
          // 그 구간을 받아 이어진다.
          let result: Awaited<ReturnType<typeof api.nextSegment>> | null =
            null;
          let lastError: unknown = null;
          const maxRetry = intent === "advance" ? Infinity : 3;
          for (let retry = 0; retry < maxRetry && !result; retry++) {
            try {
              result = await api.nextSegment({
                instanceId: instanceIdRef.current,
                label: deviceLabelRef.current,
                localTime: localTimeLabel(),
                hour: new Date().getHours(),
                hint,
                prefetch: false,
                // 기록은 실행이 확정된 뒤 revealSegment로 올린다. 생성 중
                // 무효가 된 구간이 피드에 남지 않는다.
                deferRecord: true,
                intent,
                voice: serverVoice(),
                genre: genreOverride ?? liveRef.current.genre,
                mentLength: liveRef.current.mentLength,
                topic: topicAtStart,
                avoidSongs: avoid,
              });
            } catch (error) {
              lastError = error;
              if (
                retry >= maxRetry - 1 ||
                myFetch !== fetchSeqRef.current ||
                !broadcastingRef.current
              ) {
                throw error;
              }
              setNotice("곡 준비가 늦어 다시 확인하는 중이에요…");
              await new Promise((resolve) =>
                window.setTimeout(
                  resolve,
                  Math.min(12000, 1500 * 2 ** Math.min(retry, 3)),
                ),
              );
              if (
                myFetch !== fetchSeqRef.current ||
                !broadcastingRef.current
              ) {
                return;
              }
            }
          }
          if (!result) throw lastError ?? new Error("구간 생성 실패");
          // 생성 중에 종료·재시작·다음곡·채팅 등 새 조작이 있었으면
          // 이 구간은 버린다. 기록도 올리지 않아 피드에 남지 않는다.
          if (myFetch !== fetchSeqRef.current || !broadcastingRef.current) {
            return;
          }
          if (
            topicAtStart !== liveRef.current.topic ||
            pdSeqAtStart !== pdSeqRef.current
          ) {
            if (attempt < 3) continue;
            // 방향이 계속 바뀌는 중이면 옛 구간을 틀지 않는다.
            // 자동 전환이면 새 방향으로 한 번 더 시도한다.
            if (intent === "advance") {
              void fetchAndRunRef.current("advance");
            } else {
              setNotice("방향이 바뀌어 다음 곡을 다시 골라주세요.");
            }
            return;
          }
          setNotice("");
          setBusy("");
          revealWithRetry(result.segment);
          await runSegment(result.segment);
          return;
        }
      } catch {
        if (myFetch === fetchSeqRef.current) {
          if (intent === "start") {
            // 방송을 열지 못했으면 종료 버튼만 남기지 않고
            // 방송 시작 상태로 되돌려 다시 누를 수 있게 한다.
            broadcastingRef.current = false;
            setBroadcasting(false);
            liveRef.current.broadcasting = false;
            phaseRef.current = "idle";
            setNotice(
              "방송을 열지 못했어요. 방송 시작을 다시 눌러주세요.",
            );
          } else {
            setNotice("다음 곡을 가져오지 못했어요. 잠시 후 다시 눌러보세요.");
          }
        }
      } finally {
        if (myFetch === fetchSeqRef.current) setBusy("");
      }
    },
    [discardPrefetch, refreshNextMentState, revealWithRetry, runSegment, serverVoice],
  );
  const fetchAndRunRef = useRef(fetchAndRun);
  fetchAndRunRef.current = fetchAndRun;

  // 직접 누른 곡이 소리 한 번 못 내고 끝났거나 오류가 나면, 다음
  // 멘트로 넘어가기 전에 그 곡을 다른 채널로 한 번 더 튼다.
  // 재시도까지 실패하면 그때 방송을 이어간다.
  const retryDirectSong = useCallback((): boolean => {
    const guard = directPlayRef.current;
    const song = currentSongRef.current;
    if (!guard || guard.sounded || guard.retried || !song) return false;
    if (guard.key !== (song.videoId ?? song.title)) return false;
    guard.retried = true;
    phaseRef.current = "song";
    userPausedRef.current = false;
    setNotice(`「${song.title}」 재생이 바로 안 돼 다시 틀어요.`);
    playSong(song, false, {
      fullWaitMs: 0,
      deferPrefetchUntilPlaying: !song.songAudioUrl,
    });
    return true;
  }, [playSong]);

  const handleEnded = useCallback(() => {
    setPlaying(false);
    setNeedSoundTap(false);
    clearWatchdog();
    if (!broadcastingRef.current) {
      // 곡이 자연 종료되면 열려 있던 가사 패널도 함께 닫는다.
      // closeLyrics가 오버레이 히스토리 항목까지 걷어내 닫힌 뒤
      // 백 버튼이 방송을 끄지 않는다(설정 등 다른 오버레이 무침범).
      if (phaseRef.current === "song") closeLyrics();
      phaseRef.current = "idle";
      setPlayerLabel("대기 중");
      return;
    }
    if (phaseRef.current === "song") {
      // 같은 곡 재시도(retryDirectSong)면 가사는 그대로 둔다.
      if (retryDirectSong()) return;
      // 다음 멘트/곡으로 넘어갈 때 가사 패널이 열린 채 남지
      // 않게 곡 종료 시점에 함께 닫는다(v48).
      closeLyrics();
      directPlayRef.current = null;
      setPlayerLabel("곡 종료");
      void fetchAndRunRef.current("advance");
    }
    // closeLyrics는 ref와 setState만 읽는 안정적인 동작이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearWatchdog, retryDirectSong, setNeedSoundTap]);
  const handleEndedRef = useRef(handleEnded);
  handleEndedRef.current = handleEnded;
  handleEndedRef2.current = handleEnded;

  const handlePlayerError = useCallback(
    (code: number) => {
      clearWatchdog();
      const idx = candidatesRef.current.indexOf(loadedIdRef.current ?? "");
      const next = idx + 1;
      if (next < candidatesRef.current.length) {
        setNotice("이 영상은 여기서 재생할 수 없어 다른 영상으로 바꿔요.");
        loadCandidateRef.current(next, Math.max(0, localSongPositionSec()));
        return;
      }
      setPlaying(false);
      setPlayerLabel("재생 불가");
      if (broadcastingRef.current) {
        // 직접 누른 곡이면 다음 곡으로 넘기기 전에 한 번 더 튼다.
        if (retryDirectSong()) return;
        directPlayRef.current = null;
        setNotice(`이 곡은 재생할 수 없어요 (오류 ${code}). 다음 곡으로 넘어가요.`);
        endedTimerRef.current = window.setTimeout(() => {
          if (broadcastingRef.current) {
            void fetchAndRunRef.current("advance");
          }
        }, 1500);
      } else {
        setNotice(`이 곡은 여기서 재생할 수 없어요 (오류 ${code}).`);
      }
    },
    [clearWatchdog, localSongPositionSec, retryDirectSong],
  );
  const handlePlayerErrorRef = useRef(handlePlayerError);
  handlePlayerErrorRef.current = handlePlayerError;

  // ---------- 플레이어 메시지 수신 ----------
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!String(e.origin).includes("youtube")) return;
      let data: { event?: string; info?: unknown } | null = null;
      try {
        data =
          typeof e.data === "string"
            ? (JSON.parse(e.data) as { event?: string; info?: unknown })
            : (e.data as { event?: string; info?: unknown });
      } catch {
        return;
      }
      if (!data?.event) return;
      // 플레이어가 응답했다는 증거. 핸드셰이크 반복 전송을 멈춘다.
      playerReadyRef.current = true;
      if (data.event === "onReady") {
        handshake();
        if (!userPausedRef.current && loadedIdRef.current) {
          sendCommand("playVideo");
        }
        return;
      }
      if (data.event === "onError") {
        handlePlayerErrorRef.current(Number(data.info) || 0);
        return;
      }
      let stateCode: number | null = null;
      if (data.event === "onStateChange") {
        stateCode = Number(data.info);
      } else if (
        data.event === "infoDelivery" ||
        data.event === "initialDelivery"
      ) {
        // initialDelivery가 첫 전체 상태, 이후 infoDelivery는 바뀐 값만
        // 오는 패치다. 둘 다 받아야 재생바(현재 시간/길이)가 움직인다.
        const info = data.info as {
          currentTime?: number;
          duration?: number;
          playerState?: number;
          muted?: boolean;
        } | null;
        if (info) {
          if (typeof info.currentTime === "number") timeRef.current.cur = info.currentTime;
          if (typeof info.duration === "number" && info.duration > 0) {
            timeRef.current.dur = info.duration;
          }
          if (typeof info.muted === "boolean") mutedRef.current = info.muted;
          if (typeof info.playerState === "number") stateCode = info.playerState;
          // 상태 코드가 없는 패치여도 재생바는 바로 갱신한다.
          if (timeRef.current.dur > 0) {
            setProgress({ cur: timeRef.current.cur, dur: timeRef.current.dur });
          }
          // 언뮤트를 보냈는데도 무음 재생이 계속되면 배지를 띄워
          // 화면 어디든 첫 터치 한 번으로 소리를 켜게 한다.
          if (
            info.muted === true &&
            playerStateRef.current === YT_PLAYING &&
            !userPausedRef.current &&
            justUnmutedAtRef.current > 0 &&
            Date.now() - justUnmutedAtRef.current > 2500
          ) {
            setPlayerLabel("소리 켜기 필요");
            setNeedSoundTap(true);
            setNotice("브라우저가 소리 자동재생을 막았어요. 화면을 한 번 눌러주세요.");
          }
        }
      } else {
        return;
      }
      if (stateCode === null || Number.isNaN(stateCode)) return;
      const prev = playerStateRef.current;
      playerStateRef.current = stateCode;
      if (stateCode === YT_PLAYING) {
        // 일시정지 중 영상을 직접 눌러 재생한 경우. 방송 상태도
        // 재생 중으로 맞춰 언뮤트·다음 멘트 준비가 이어지게 한다.
        if (
          userPausedRef.current &&
          phaseRef.current === "paused" &&
          loadedIdRef.current
        ) {
          userPausedRef.current = false;
          phaseRef.current = "song";
        }
        setPlaying(true);
        setPlayerLabel("재생 중");
        setNeedSoundTap(false);
        if (!mutedRef.current) markDirectSounded();
        if (mutedRef.current && !userPausedRef.current) {
          mutedRef.current = false;
          justUnmutedAtRef.current = Date.now();
          sendCommand("unMute");
          sendCommand("setVolume", [Math.round(songVolumeRef.current * 100)]);
          // 50ms 뒤 한 번 더(시네마 패턴). 정보 패치가 여전히 무음이라고
          // 알려 온 경우에만 다시 보낸다.
          window.setTimeout(() => {
            if (mutedRef.current && !userPausedRef.current) {
              mutedRef.current = false;
              sendCommand("unMute");
              sendCommand("setVolume", [
                Math.round(songVolumeRef.current * 100),
              ]);
            }
          }, 50);
        }
      } else if (stateCode === YT_PAUSED) {
        setPlaying(false);
        // 소리를 켠 직후 멈췄으면 자동재생 정책이 막은 것이다.
        // 탭 한 번으로 소리 켜고 재생하는 버튼을 띄운다.
        if (
          !userPausedRef.current &&
          justUnmutedAtRef.current > 0 &&
          Date.now() - justUnmutedAtRef.current < 2500
        ) {
          justUnmutedAtRef.current = 0;
          mutedRef.current = true;
          setPlayerLabel("소리 켜기 필요");
          setNeedSoundTap(true);
          setNotice("브라우저가 소리 자동재생을 막았어요. 플레이어를 한 번 눌러주세요.");
        } else {
          setPlayerLabel("일시정지");
        }
      } else if (stateCode === YT_BUFFERING) {
        setPlayerLabel("버퍼링 중…");
      } else if (stateCode === YT_CUED) {
        setPlayerLabel("재생 대기 중");
      } else if (stateCode === YT_ENDED && prev !== YT_ENDED) {
        handleEndedRef.current();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [clearWatchdog, handshake, sendCommand, markDirectSounded]);

  // iframe이 새로 뜰 때마다 상태 수신을 신청한다. 플레이어 스크립트가
  // 뜨기 전에 보낸 listening은 무시되므로, 응답이 올 때까지 500ms마다
  // 다시 보낸다. 이걸 놓치면 재생바도, 소리 켜기도 영영 오지 않는다.
  useEffect(() => {
    if (!embed) return;
    handshake();
    const t = window.setInterval(() => {
      if (playerReadyRef.current) {
        window.clearInterval(t);
        return;
      }
      handshake();
    }, 500);
    const stop = window.setTimeout(() => window.clearInterval(t), 30000);
    return () => {
      window.clearInterval(t);
      window.clearTimeout(stop);
    };
  }, [embed, handshake]);

  // ---------- 진행률 + 프리페치 안전망 ----------
  // 기본 트리거는 곡 재생 시작(playSong)이다. 이 인터벌은 프리페치
  // 실패 재시도, 일시정지 후 재개처럼
  // 시작 시점을 놓친 경우를 1초 안에 메운다.
  useEffect(() => {
    const t = window.setInterval(() => {
      if (phaseRef.current === "ment") {
        // 멘트 일시정지 중에는 진행바도 그 위치에 얼려 둔다.
        if (!mentPausedRef.current) {
          const cur = Math.max(
            0,
            (Date.now() - mentPhaseStartRef.current) / 1000,
          );
          setProgress((prev) => ({ cur, dur: prev.dur }));
        }
      } else if (!previewModeRef.current) {
        const { cur, dur } = timeRef.current;
        if (dur > 0) setProgress({ cur, dur });
      }
      if (broadcastingRef.current && liveRef.current.playing) {
        startPrefetch();
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [startPrefetch]);

  // v45: 화면 복귀(visibilitychange) 복구. 화면 꺼짐/홈 이동
  // 동안 OS가 AudioContext를 suspend하거나 곡 요소를 멈춰
  // 세웠으면, 돌아온 순간 방송 상태에 맞게 다시 깨운다.
  // 청취자 일시정지(mentPaused/userPaused)는 절대 침범하지
  // 않는다 — 멈춰 둔 것은 멈춘 채로 둔다.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (!broadcastingRef.current) return;
      if (phaseRef.current === "ment" && !mentPausedRef.current) {
        const ctx = audioCtxRef.current;
        if (ctx && ctx.state !== "running") {
          void ctx.resume().catch(() => undefined);
        }
        // 요소 채널 멘트가 OS에 멈춰 세워졌으면 그 위치부터 재개.
        const el = mentElRef.current;
        if (
          mentChannelRef.current === "element" &&
          el &&
          el.paused &&
          !el.ended &&
          el.src &&
          !el.src.startsWith("data:audio/wav")
        ) {
          void el.play().catch(() => undefined);
        }
      }
      if (phaseRef.current === "song" && !userPausedRef.current) {
        const audio = songAudioRef.current;
        // 유튜브 채널로 넘어간 경우 stopPreview가 src를 비워
        // 두므로, src가 남아 있으면 요소 채널 곡이다.
        if (audio && audio.paused && !audio.ended && audio.src) {
          void audio.play().catch(() => undefined);
        }
        // 꺼져 있는 동안 밀렸을 다음 구간 준비도 다시 깨운다.
        startPrefetch();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [startPrefetch]);

  // 설정을 열 때마다 맨 위부터 보인다. 그리기 전에 맞추고,
  // 마운트 직후 자동 포커스가 중간으로 스크롤시켰을 경우를
  // 대비해 다음 프레임에도 한 번 더 맞춘다.
  useLayoutEffect(() => {
    if (!showSettings) return;
    // 입력칸이 아닌 팝업 자체에 포커스를 둔다. 키보드는 뜨지 않고,
    // 자동 포커스가 중간 입력칸으로 가는 것도 막아준다.
    settingsScrollRef.current?.focus({ preventScroll: true });
    scrollSettingsToTop();
    const raf = requestAnimationFrame(scrollSettingsToTop);
    return () => cancelAnimationFrame(raf);
    // scrollSettingsToTop은 ref만 읽는 안정적인 동작이라 의존성에서 뺀다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSettings]);

  // 설정 팝업은 Esc로도 닫힌다. 열 때는 기존 입력 포커스를 떼어
  // 키보드가 따라 열리지 않게 하고, Tab 이동은 입력 의도로 본다.
  // 열려 있는 동안 배경 스크롤을 잠그고, Tab 포커스는 팝업
  // 안에서만 돌게 한다.
  useEffect(() => {
    if (!showSettings) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
    ) {
      active.blur();
    }
    const prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSettings();
      if (e.key !== "Tab") return;
      settingsInputIntentAtRef.current = Date.now();
      const root = settingsScrollRef.current;
      if (!root) return;
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), a[href]',
        ),
      );
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const current = document.activeElement;
      const outsideOrRoot = current === root || !root.contains(current);
      if (e.shiftKey && (current === first || outsideOrRoot)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (current === last || outsideOrRoot)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevBodyOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [showSettings]);

  // 가사 패널은 Esc로도 닫힌다. 설정 팝업이 위에 떠 있으면
  // 설정 쪽 Esc가 먼저라 여기서는 건드리지 않는다.
  useEffect(() => {
    if (!showLyrics || showSettings) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      closeLyrics();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // closeLyrics는 ref와 setState만 읽는 안정적인 동작이다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showLyrics, showSettings]);

  // 임시로 먼저 올린 멘트 글자는 실제 기록이 피드에 도착하면 걷어낸다.
  useEffect(() => {
    if (
      pendingMent &&
      messages.some((m) => m.role === "dj" && m.text === pendingMent.text)
    ) {
      setPendingMent(null);
    }
  }, [messages, pendingMent]);

  // 낙관적 채팅 말풍선은 같은 clientRequestId의 서버 기록이
  // 도착하면 걷어낸다(서버 행이 그 자리를 대신한다). 전송에
  // 실패해 서버 기록이 없으면 말풍선은 화면에 남는다.
  useEffect(() => {
    if (
      optimisticChats.some((o) =>
        messages.some((m) => m.clientRequestId === o.clientRequestId),
      )
    ) {
      setOptimisticChats((prev) =>
        prev.filter(
          (o) =>
            !messages.some((m) => m.clientRequestId === o.clientRequestId),
        ),
      );
    }
  }, [messages, optimisticChats]);

  // ---------- 스크롤 ----------
  // 기록이 100개 상한에 닿으면 messages.length가 그대로라, 마지막
  // 메시지 id와 임시 멘트까지 봐야 새 멘트가 올라올 때 따라 내려간다.
  const lastMessageId = messages[messages.length - 1]?.id ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [
    messages.length,
    lastMessageId,
    pendingMent?.id,
    optimisticChats.length,
    pdReading,
    busy,
    layout,
  ]);

  // 키보드 높이가 바뀌면(열림·닫힘·키보드 종류 전환) 레이아웃이
  // 다시 잡힌 뒤 피드 맨 아래를 입력창 위에 고정한다. 포커스
  // 시점 1회 고정만으로는 inset이 적용된 뒤 마지막 멘트가
  // 입력창 뒤로 밀려 겹쳐 보였다(v44). 키보드가 닫혀 inset이
  // 0으로 돌아올 때도 하단 고정을 복원한다.
  useEffect(() => {
    const prev = prevKeyboardInsetRef.current;
    prevKeyboardInsetRef.current = keyboardInset;
    if (!chatFocusedRef.current && !(prev > 0 && keyboardInset === 0)) {
      return;
    }
    const pin = () => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    const raf = window.requestAnimationFrame(pin);
    const t1 = window.setTimeout(pin, 150);
    const t2 = window.setTimeout(pin, 400);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [keyboardInset]);

  // ---------- 컨트롤 ----------
  const startBroadcast = async () => {
    // 연속 클릭 방지: 기준 복원을 기다리기 전에 방송 중으로 잡아
    // 버튼을 종료로 바꾸고, 두 번째 시작은 무시한다.
    if (broadcastingRef.current) return;
    // 제스처 안에서 먼저 포커스를 잡아야 첫 멘트 생성 중에도
    // 다른 플레이어/카플레이가 멈춘다.
    claimAudioFocus();
    unlockAudio();
    // 첫 멘트 음성이 나오기 전 공백을 빈소리로 두지 않는다.
    // 클릭 제스처 안에서 부드러운 배경음을 먼저 깔고, 멘트
    // 시작 순간 페이드아웃한다(playMentAudio).
    const padGen = startIntroPad();
    if (padGen) setPlayerLabel("오프닝 배경음 중");
    directPlayRef.current = null;
    // 이전 방송의 곡 오류 전환 타이머가 남아 있으면 첫 멘트
    // 생성 중에 끼어들어 구간을 바꿀 수 있어 먼저 걷어낸다.
    if (endedTimerRef.current) window.clearTimeout(endedTimerRef.current);
    const token = ++intentSeqRef.current;
    broadcastingRef.current = true;
    setBroadcasting(true);
    liveRef.current.broadcasting = true;
    setNotice("");
    setBusy("DJ가 방송을 여는 중…");
    // 종료 전에 준비해 둔 다음 멘트·곡은 버리지 않는다. 기준
    // 복원 뒤에도 주제·장르·목소리·멘트 길이가 준비할 때와
    // 같으면 fetchAndRun이 생성 대기 없이 바로 이어 튼다.
    cancelNextPrep();
    await ensureCriteria();
    // 기다리는 동안 종료했거나 다시 시작했으면 이 시작은 무효다.
    if (token !== intentSeqRef.current || !broadcastingRef.current) return;
    await fetchAndRun("start");
    // 멘트/곡이 시작됐으면 이미 접힌 뒤라 아무 일도 없고,
    // 생성이 실패했으면 배경음만 남지 않게 여기서 접는다.
    if (padGen) stopIntroPad(0.9, 0, padGen);
  };

  const stopLocalBroadcast = () => {
    // 진행 중이던 멘트 생성·채팅 답장 큐를 무효로 해 뒤늦게
    // 도착한 구간이 방송을 되살리지 않게 한다. 단 이미 준비가
    // 완료된(또는 준비 중인) 다음 멘트·곡은 폐기하지 않는다.
    // 다음 방송 시작 때 주제·장르·목소리·멘트 길이가 그대로면
    // 바로 재사용하고, 그 사이 설정이 바뀌면 그때 폐기한다.
    intentSeqRef.current += 1;
    fetchSeqRef.current += 1;
    directPlayRef.current = null;
    broadcastingRef.current = false;
    setBroadcasting(false);
    liveRef.current.broadcasting = false;
    phaseRef.current = "idle";
    playTokenRef.current += 1;
    mentRunRef.current += 1;
    cancelNextPrep();
    if (endedTimerRef.current) window.clearTimeout(endedTimerRef.current);
    clearWatchdog();
    userPausedRef.current = true;
    sendCommand("pauseVideo");
    stopPreview();
    stopMentAudio();
    stopIntroPad(0.35);
    setEmbed(null);
    loadedIdRef.current = null;
    setPlaying(false);
    setNeedSoundTap(false);
    setPlayerLabel("대기 중");
    setBusy("");
  };

  const stopBroadcast = () => {
    stopLocalBroadcast();
  };

  // 다음곡: 준비된 멘트가 있으면 바로, 없으면 현재 곡이 흐르는
  // 동안 다음 멘트를 만들어 준비되는 순간 전환한다.
  const nextSong = async (genreOverride?: Genre) => {
    unlockAudio();
    // 멈춘 상태에서 다음곡으로 방송을 여는 경우도 첫 멘트 전
    // 공백이라 방송 시작과 같은 오프닝 배경음을 깐다. 이미
    // 방송 중이면 현재 곡이 흐르므로 깔지 않는다.
    const padGen =
      !broadcastingRef.current && !nextPreparingRef.current
        ? startIntroPad()
        : 0;
    if (padGen) setPlayerLabel("오프닝 배경음 중");
    directPlayRef.current = null;
    await ensureCriteria();
    if (nextPreparingRef.current && !genreOverride) {
      if (padGen) stopIntroPad(0.35, 0, padGen);
      return;
    }
    nextPreparingRef.current = true;
    setNextPreparing(true);
    setNotice("");
    const run = fetchAndRun(
      broadcastingRef.current ? "next" : "start",
      undefined,
      genreOverride,
    );
    // 장르 변경 등으로 새 다음곡 준비가 겹치면, 먼저 시작한 쪽이
    // 끝날 때 준비 중 표시를 꺼 버리지 않게 소유자를 확인한다.
    const owner = fetchSeqRef.current;
    try {
      await run;
    } finally {
      if (padGen) stopIntroPad(0.9, 0, padGen);
      if (owner === fetchSeqRef.current) {
        nextPreparingRef.current = false;
        setNextPreparing(false);
      }
    }
  };

  const selectGenre = (g: Genre) => {
    if (g === genre) return;
    criteriaDirtyRef.current = true;
    setGenre(g);
    liveRef.current.genre = g;
    discardPrefetch();
    const hadTopic = !!topic;
    if (hadTopic) {
      setTopicState(null);
      liveRef.current.topic = null;
    }
    persistCriteria({ genre: g, topic: hadTopic ? null : topic });
    if (broadcastingRef.current && !busy) {
      void nextSong(g).then(() => {
        if (hadTopic) setNotice("장르를 바꿔 방송 주제는 해제했어요.");
      });
    } else if (hadTopic) {
      setNotice("장르를 바꿔 방송 주제는 해제했어요.");
    }
  };

  // 기록/저장한 곡을 이 기기에서 바로 튼다. 곡이 끝나면 다음
  // 멘트로 이어진다. 방송이 멈춰 있던 상태면 이 곡으로 방송이
  // 시작되는 셈이라, 기기가 바뀌어도 누른 곡부터 나와야 한다.
  const playDirectSong = async (song: Song, withVideo = false) => {
    claimAudioFocus();
    unlockAudio();
    // 누른 순간이 최신 조작이다. 연달아 다른 곡 버튼을 누르면
    // 마지막에 누른 곡만 남고, 먼저 누른 곡의 늦은 처리가
    // 그 곡을 덮지 않는다.
    intentSeqRef.current += 1;
    fetchSeqRef.current += 1;
    setBusy("");
    broadcastingRef.current = true;
    setBroadcasting(true);
    liveRef.current.broadcasting = true;
    phaseRef.current = "song";
    mentRunRef.current += 1;
    stopMentAudio();
    // 이전 곡 소리를 먼저 접는다. 기준 복원이나 전곡 준비를
    // 기다리는 동안 마지막 곡이 계속 울리면, 어느 버튼을
    // 눌러도 같은 곡만 재생되는 것처럼 들린다.
    stopPreview();
    sendCommand("pauseVideo");
    setShowVideo(withVideo);
    showVideoRef.current = withVideo;
    discardPrefetch();
    cancelNextPrep();
    userPausedRef.current = false;
    directPlayRef.current = {
      key: song.videoId ?? song.title,
      sounded: false,
      retried: false,
    };
    currentSegmentRef.current = null;
    // 직접 튼 곡도 최근 재생 목록에 쌓아, 이어지는 선곡이 최근
    // 50곡 안에서 같은 곡을 다시 고르지 않게 한다.
    if (song.title) {
      void api
        .recordPlayedSong({
          title: song.title,
          artist: song.artist,
          videoId: song.videoId,
          instanceId: instanceIdRef.current,
        })
        .then(() => invalidate())
        .catch(() => undefined);
    }
    // 선곡 기준 복원은 뒤에서 보장한다. 복원을 기다리느라
    // 누른 곡 재생 자체가 늦어지면 안 된다. 다음 멘트 준비는
    // 복원이 끝난 뒤에만 시작되게 startPrefetch가 막는다.
    void ensureCriteria();
    playSong(song, withVideo, {
      fullWaitMs: song.songAudioUrl ? 0 : 15000,
      deferPrefetchUntilPlaying: true,
    });
  };

  const playFromMessage = (m: Msg, withVideo: boolean) => {
    if (!m.songTitle) return;
    playDirectSong(
      {
        title: m.songTitle,
        artist: m.songArtist ?? "",
        videoId: m.videoId,
        previewUrl: m.previewUrl,
        artworkUrl: m.artworkUrl,
        songAudioUrl: m.songAudioUrl,
      },
      withVideo,
    );
  };

  const lastSong = [...messages].reverse().find((m) => m.songTitle);
  const displaySong: Song | null =
    current ??
    (lastSong
      ? {
          title: lastSong.songTitle ?? "",
          artist: lastSong.songArtist ?? "",
          videoId: lastSong.videoId,
          previewUrl: lastSong.previewUrl,
          artworkUrl: lastSong.artworkUrl,
          songAudioUrl: lastSong.songAudioUrl,
        }
      : null);

  // v58 블루투스 다음곡 키: 핸드폰 브라우저에서 실제로 재생 중인
  // 곡 오디오 요소가 만드는 미디어 세션에 nexttrack 핸들러만
  // 얹는다. 재생/일시정지는 지금도 잘 되므로 play/pause 핸들러를
  // 등록해 브라우저 기본 동작을 가로채지 않고, previoustrack·
  // stop·position state도 건드리지 않는다. 무음
  // 루프 같은 별도 재생 요소도 만들지 않는다(2026-12-18 알림바
  // 롤백 교훈: 배경재생을 깨뜨린 건 무음 루프와 세션 가로채기였다).
  // v72에서 playbackState만 실제 상태와 맞추기 시작했다. 상태를
  // 알리는 것뿐이라 기본 동작을 가로채지 않고, 다른 플레이어/
  // 카플레이가 이 세션을 지금 재생으로 보고 멈추는 데 필요하다.
  // 다음곡 키는 화면의 「다음곡 추천」 버튼과 완전히 같은 경로다.
  // 멘트 중 눌러도 멘트+곡을 건너뛰어 다음 멘트로 넘어가고,
  // 멘트 생성 중(busy)에는 버튼이 비활성인 것과 같이 받지 않는다.
  const nextTrackRef = useRef<() => void>(() => undefined);
  nextTrackRef.current = () => {
    if (!busy) void nextSong();
  };
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        nextTrackRef.current();
      });
    } catch {
      // 미지원 브라우저·인앱 WebView에서는 조용히 무시한다.
      return;
    }
    return () => {
      try {
        navigator.mediaSession.setActionHandler("nexttrack", null);
      } catch {
        // 무시
      }
    };
  }, []);

  // 차량·이어폰 화면에 지금 곡 제목/가수가 뜨도록 메타데이터를
  // 맞추고, playbackState도 실제 상태와 맞춘다(v72 오디오
  // 포커스). 방송 중일 때만 쓰고, 방송을 끄면 걷어낸다.
  // 멘트 생성 중(busy)에도 오프닝 배경음이 나가고 방송이 이어지는
  // 중이라 playing으로 둔다. 사용자가 멈춘 상태(멘트 일시정지·
  // 곡 일시정지)만 paused다. play/pause 핸들러는 여전히 없어
  // 브라우저 기본 재생/일시정지 동작에 끼어들지 않는다.
  const mediaMetadataSetRef = useRef(false);
  const mediaTitle = displaySong?.title ?? "";
  const mediaArtist = displaySong?.artist ?? "";
  const mediaArtwork = displaySong?.artworkUrl ?? null;
  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    try {
      if (!broadcasting) {
        if (mediaMetadataSetRef.current) {
          navigator.mediaSession.metadata = null;
          navigator.mediaSession.playbackState = "none";
          mediaMetadataSetRef.current = false;
        }
        return;
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: speaking
          ? mediaTitle
            ? `DJ 멘트 · ${mediaTitle}`
            : "DJ 멘트"
          : mediaTitle || "새벽 DJ 라디오",
        artist: mediaArtist || "새벽 DJ",
        album: "새벽 DJ 라디오",
        artwork: mediaArtwork ? [{ src: mediaArtwork }] : [],
      });
      navigator.mediaSession.playbackState =
        playing || busy || (speaking && !mentPaused) ? "playing" : "paused";
      mediaMetadataSetRef.current = true;
    } catch {
      // 메타데이터 실패가 재생을 막으면 안 된다.
    }
  }, [
    broadcasting,
    speaking,
    playing,
    mentPaused,
    busy,
    mediaTitle,
    mediaArtist,
    mediaArtwork,
  ]);

  // 가사 버튼을 켠 동안에만 지금 곡 가사를 가져온다. 곡이 바뀌면
  // 새 곡 가사로 따라가고, 끄면 가져오지도 보여주지도 않는다.
  const lyricsTitle = lyricsTarget?.title ?? displaySong?.title ?? "";
  const lyricsArtist = lyricsTarget?.artist ?? displaySong?.artist ?? "";
  const lyricsIsCurrentSong =
    !!displaySong &&
    displaySong.title === lyricsTitle &&
    displaySong.artist === lyricsArtist;
  const lyricsKey = lyricsTitle ? `${lyricsArtist}|${lyricsTitle}` : "";
  // 멘트 중 progress.dur는 멘트 길이 추정치라 곡 길이로 쓰지
  // 않는다. 실제 곡 길이를 알게 되는 순간(메타데이터 도착)
  // 아래 이펙트가 다시 돌아 길이 다른 캐시를 교체한다.
  const lyricsActualDurationSec =
    lyricsIsCurrentSong && !speaking && progress.dur > 60
      ? Math.round(progress.dur)
      : null;
  const lyricsCacheUsable = (
    key: string,
    data: ApiResponse<typeof api, "getLyrics">,
    durationSec: number | null,
  ) => {
    if (data.error) return false;
    if (
      durationSec === null ||
      data.sourceDurationSec === null ||
      Math.abs(data.sourceDurationSec - durationSec) <= 10
    ) {
      return true;
    }
    const attempted = lyricsDurationAttemptRef.current.get(key);
    return attempted !== undefined && Math.abs(attempted - durationSec) <= 3;
  };
  const rememberLyricsDurationAttempt = (
    key: string,
    data: ApiResponse<typeof api, "getLyrics">,
    durationSec: number | null,
  ) => {
    if (durationSec === null || data.error || data.needsTranslation) return;
    if (
      data.sourceDurationSec !== null &&
      Math.abs(data.sourceDurationSec - durationSec) > 10
    ) {
      lyricsDurationAttemptRef.current.set(key, durationSec);
    } else {
      lyricsDurationAttemptRef.current.delete(key);
    }
  };
  useEffect(() => {
    if (!showLyrics || !lyricsKey) return;
    const durationSec =
      lyricsActualDurationSec ??
      (lyricsIsCurrentSong && timeRef.current.dur > 60
        ? Math.round(timeRef.current.dur)
        : null);
    const cached = lyricsCacheRef.current.get(lyricsKey);
    if (cached && lyricsCacheUsable(lyricsKey, cached, durationSec)) {
      setLyrics({ key: lyricsKey, data: cached });
      setLyricsLoading(false);
      return;
    }
    let cancelled = false;
    setLyricsLoading(true);
    // 원문 가사를 먼저 바로 띄우고, 외국어면 한국어 번역을 뒤에서
    // 받아 각 원문 줄 바로 아래에 붙인다. 번역이 끝날 때까지 빈
    // 화면으로 기다리지 않고, 원문은 사라지지 않는다.
    api
      .getLyrics({ title: lyricsTitle, artist: lyricsArtist, durationSec, translate: false })
      .then(async (data) => {
        if (cancelled) return;
        setLyrics({ key: lyricsKey, data });
        setLyricsLoading(false);
        if (!data.found || !data.needsTranslation) {
          if (!data.error) {
            lyricsCacheRef.current.set(lyricsKey, data);
            rememberLyricsDurationAttempt(lyricsKey, data, durationSec);
          }
          return;
        }
        const ko = await api
          .getLyrics({ title: lyricsTitle, artist: lyricsArtist, durationSec, translate: true })
          .catch(() => null);
        if (cancelled || !ko || ko.error) return;
        lyricsCacheRef.current.set(lyricsKey, ko);
        rememberLyricsDurationAttempt(lyricsKey, ko, durationSec);
        setLyrics({ key: lyricsKey, data: ko });
      })
      .catch(() => {
        if (cancelled) return;
        setLyrics({
          key: lyricsKey,
          data: {
            found: false,
            title: lyricsTitle,
            artist: lyricsArtist,
            lines: [],
            translated: false,
            needsTranslation: false,
            sourceDurationSec: null,
            instrumental: false,
            error: "가사를 불러오지 못했어요.",
          },
        });
        setLyricsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // lyricsCacheUsable·rememberLyricsDurationAttempt는 ref만 읽는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showLyrics, lyricsKey, lyricsTitle, lyricsArtist, lyricsRetry, lyricsIsCurrentSong, lyricsActualDurationSec]);

  useEffect(() => {
    if (!playing || !displaySong?.title) return;
    const key = `${displaySong.artist}|${displaySong.title}`;
    // 실제 길이를 모른 채 미리 받으면 길이 다른 버전이 캐시에
    // 굳을 수 있다. 길이가 도착하면 progress.dur 변화로 다시
    // 돌아 그때 데운다. 이미 캐시가 있어도 길이 다르면 교체한다.
    const durationSec =
      progress.dur > 60 ? Math.round(progress.dur) : null;
    if (durationSec === null) return;
    const cached = lyricsCacheRef.current.get(key);
    if (cached && lyricsCacheUsable(key, cached, durationSec)) return;
    if (lyricsWarmedRef.current.has(key) && !cached) return;
    lyricsWarmedRef.current.add(key);
    const title = displaySong.title;
    const artist = displaySong.artist;
    const t = window.setTimeout(() => {
      api
        .getLyrics({
          title,
          artist,
          durationSec,
          translate: true,
        })
        .then((data) => {
          if (!data.error) {
            lyricsCacheRef.current.set(key, data);
            rememberLyricsDurationAttempt(key, data, durationSec);
          }
        })
        .catch(() => undefined);
    }, 3000);
    return () => window.clearTimeout(t);
    // displaySong 객체는 렌더마다 새로 생길 수 있어 곡 키로만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, displaySong?.title, displaySong?.artist, progress.dur]);

  // 가사가 열려 있고 지금 곡이 재생 중이면 실제 재생 위치를
  // 100ms마다 읽어 가사 줄이 소리와 같이 흐르게 한다.
  useEffect(() => {
    if (!showLyrics || !lyricsIsCurrentSong) return;
    const read = () => setLyricPos(localSongPositionSec());
    read();
    if (!playing) return;
    const t = window.setInterval(read, 100);
    return () => window.clearInterval(t);
  }, [showLyrics, lyricsIsCurrentSong, playing, localSongPositionSec]);

  // 싱크 가사면 지금 부르는 줄을 표시하고, 재생 중에는 그 줄이
  // 보이게 가사 영역 안에서만 스크롤한다(페이지·재생은 그대로).
  // 길이 차이는 lyricTiming이 보정하고(비율·v51 끝 기준 역산·
  // affine), 그 위에 v52 수동 오프셋(「여기부터흐르기」)이
  // 추가로 얹힌다. ±0.5초 오프셋 버튼줄은 v48대로 없다.
  const lyricsData =
    lyrics && lyrics.key === lyricsKey ? lyrics.data : null;
  const actualDur = speaking ? 0 : progress.dur;
  const sourceDur = lyricsData?.sourceDurationSec ?? null;
  const timing = lyricTiming(lyricsData?.lines ?? [], actualDur, sourceDur);
  // 수동 오프셋은 잡아 둔 그 곡이 지금 곡일 때만 적용한다.
  const manualOffsetSec =
    lyricsManualOffset &&
    lyricsManualOffset.key === lyricsKey &&
    lyricsIsCurrentSong
      ? lyricsManualOffset.sec
      : 0;
  // 줄의 표시 시각 = 기존 보정 시각 + 수동 오프셋. 현재 줄
  // 계산·인트로 표시·자동 스크롤이 모두 이 타임라인을 따른다.
  const lyricDisplayAt = (t: number) => timing.map(t) + manualOffsetSec;
  const lyricSyncPos = playing
    ? lyricPos
    : Math.max(lyricPos, progress.cur);
  const lyricSyncAvailable =
    showLyrics &&
    lyricsIsCurrentSong &&
    !!lyricsData?.found &&
    !speaking &&
    (playing || lyricPos > 0) &&
    !timing.unreliable;
  let liveLyricIdx = -1;
  let firstTimedLyricIdx = -1;
  let firstTimedLyricAt: number | null = null;
  if (lyricsData?.found) {
    lyricsData.lines.forEach((line, i) => {
      if (line.t === null || line.text === "") return;
      if (firstTimedLyricIdx < 0) {
        firstTimedLyricIdx = i;
        firstTimedLyricAt = lyricDisplayAt(line.t);
      }
      // 빈 줄(연 구분) 타임스탬프는 현재 줄로 삼지 않는다.
      // 빈 줄이 활성이 되면 색칠이 사라져 흐르기가 멈춘 것처럼
      // 보이므로, 다음 가사가 나올 때까지 직전 줄을 유지한다.
      if (lyricSyncAvailable && lyricDisplayAt(line.t) <= lyricSyncPos + 0.15) {
        liveLyricIdx = i;
      }
    });
  }
  // 첫 줄 이전 인트로 구간. 강조 줄이 없다고 멈춘 게 아니라는
  // 걸 보이게 첫 줄을 예고 강조하고 남은 시간을 표시한다.
  const lyricInIntro =
    lyricSyncAvailable &&
    liveLyricIdx < 0 &&
    firstTimedLyricAt !== null &&
    lyricSyncPos < firstTimedLyricAt - 0.15;
  const lyricIntroRemainingSec =
    lyricInIntro && firstTimedLyricAt !== null
      ? Math.max(0, firstTimedLyricAt - lyricSyncPos)
      : 0;
  // 화면에 표시할 현재 줄. 흐르기 stop 중에는 stop 순간의 줄에
  // 얼려 둬서 강조가 계속 흘러가지 않게 한다.
  const activeLyricIdx = lyricsFlowStopped ? lyricsFrozenIdx : liveLyricIdx;
  const lyricIntroVisible = lyricInIntro && !lyricsFlowStopped;
  // 패널을 닫으면 흐르기 stop을 풀어 둔다. 백 버튼·Esc·곡 종료·
  // 멘트 시작으로 닫혀도 다음에 열 때는 흐르기부터 시작한다.
  useEffect(() => {
    if (showLyrics) return;
    lyricsFlowStoppedRef.current = false;
    setLyricsFlowStopped(false);
    setLyricsFrozenIdx(-1);
    lyricsManualUntilRef.current = 0;
    lyricsScrollInitKeyRef.current = "";
    lyricsPrevActiveRef.current = -999;
    lyricsPrevFlowStoppedRef.current = false;
  }, [showLyrics]);
  // 패널이 열린 채 지금 곡이 다른 곡으로 바뀌면(직접 재생 등)
  // 이전 곡에서 눌러 둔 흐르기 stop을 새 곡에 끌고 가지 않는다.
  const lyricsCurrentKey =
    showLyrics && lyricsIsCurrentSong ? lyricsKey : "";
  const lyricsPrevCurrentKeyRef = useRef("");
  useEffect(() => {
    const prev = lyricsPrevCurrentKeyRef.current;
    if (lyricsCurrentKey && prev && prev !== lyricsCurrentKey) {
      lyricsFlowStoppedRef.current = false;
      setLyricsFlowStopped(false);
      setLyricsFrozenIdx(-1);
      lyricsManualUntilRef.current = 0;
    }
    lyricsPrevCurrentKeyRef.current = lyricsCurrentKey;
  }, [lyricsCurrentKey]);
  // 수동 오프셋은 지금 곡 재생 동안만 유지한다. 패널을 닫았다
  // 다시 열어도 같은 곡이면 그대로지만, 곡이 바뀌면(패널이
  // 닫혀 있어도) 초기화해 다음 곡 싱크에 끌고 가지 않는다.
  const displaySongKey = displaySong?.title
    ? `${displaySong.artist}|${displaySong.title}`
    : "";
  const lyricsOffsetSongKeyRef = useRef("");
  useEffect(() => {
    const prev = lyricsOffsetSongKeyRef.current;
    if (displaySongKey && prev && prev !== displaySongKey) {
      setLyricsManualOffset(null);
    }
    if (displaySongKey) lyricsOffsetSongKeyRef.current = displaySongKey;
  }, [displaySongKey]);
  // 현재 줄 자동 스크롤. 패널을 곡 중간에 열거나 가사·번역이
  // 도착한 첫 스크롤은 즉시 점프하고, 줄 이동은 부드럽게
  // 따라간다. 직접 스크롤 임시 멈춤(10초)이 끝나면 같은 줄
  // 구간이 길어도 그 시점에 현재 줄로 복귀한다.
  useLayoutEffect(() => {
    if (!showLyrics) return;
    // 흐르기 stop 중에는 자동 스크롤하지 않는다(직접 스크롤 유지).
    if (lyricsFlowStopped || lyricsFlowStoppedRef.current) {
      lyricsPrevFlowStoppedRef.current = true;
      return;
    }
    const resumed = lyricsPrevFlowStoppedRef.current;
    lyricsPrevFlowStoppedRef.current = false;
    const panel = lyricsScrollRef.current;
    if (!panel) return;
    const scrollToActive = (jump: boolean) => {
      const active = panel.querySelector<HTMLElement>(
        '[data-lyric-active="true"]',
      );
      if (!active) return false;
      const top = Math.max(
        0,
        active.offsetTop - panel.clientHeight / 2 + active.clientHeight / 2,
      );
      if (Math.abs(panel.scrollTop - top) < 2) return true;
      panel.scrollTo({
        top,
        behavior:
          jump ||
          window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "auto"
            : "smooth",
      });
      return true;
    };
    if (activeLyricIdx < 0) {
      // 인트로·일반 가사·다른 곡 가사는 새로 열 때 맨 위부터.
      // stop 해제 후 인트로로 복귀할 때도 맨 위로 돌아간다.
      if (
        lyricsData?.found &&
        (lyricsScrollInitKeyRef.current !== lyricsKey || resumed)
      ) {
        panel.scrollTop = 0;
        lyricsScrollInitKeyRef.current = lyricsKey;
      }
      lyricsPrevActiveRef.current = -1;
      return;
    }
    const immediate =
      resumed || lyricsScrollInitKeyRef.current !== lyricsKey;
    const jump =
      immediate ||
      Math.abs(activeLyricIdx - lyricsPrevActiveRef.current) > 1;
    const manualRemaining = lyricsManualUntilRef.current - Date.now();
    if (manualRemaining > 0 && !immediate) {
      const t = window.setTimeout(() => {
        if (lyricsFlowStoppedRef.current) return;
        if (Date.now() < lyricsManualUntilRef.current) return;
        const active = panel.querySelector<HTMLElement>(
          '[data-lyric-active="true"]',
        );
        if (!active) return;
        const top = Math.max(
          0,
          active.offsetTop -
            panel.clientHeight / 2 +
            active.clientHeight / 2,
        );
        scrollToActive(Math.abs(panel.scrollTop - top) > panel.clientHeight);
      }, manualRemaining + 50);
      return () => window.clearTimeout(t);
    }
    if (scrollToActive(jump)) {
      lyricsScrollInitKeyRef.current = lyricsKey;
      lyricsPrevActiveRef.current = activeLyricIdx;
    }
    // lyricsData를 의존성에 넣어 번역 도착으로 줄 높이가 바뀌어도
    // 현재 줄 위치를 다시 맞춘다. lyricIntroVisible은 인트로
    // 행이 사라지며 생기는 높이 변화까지 반영한다.
  }, [
    showLyrics,
    activeLyricIdx,
    lyricsFlowStopped,
    lyricsData,
    lyricsKey,
    lyricIntroVisible,
  ]);

  // 흐르기 stop: 현재 줄을 얼리고 진행 중이던 부드러운 자동
  // 스크롤을 그 자리에서 끊는다(안 끊으면 stop을 눌러도 한동안
  // 계속 흘러간다). 인트로 구간(첫 줄 전 예고 강조)에서 stop하면
  // 동결 줄은 첫 줄로 취급해, 「여기부터흐르기」가 첫 줄 기준
  // 오프셋을 잡을 수 있게 한다. 곡 재생은 건드리지 않는다.
  const stopLyricsFlow = () => {
    lyricsFlowStoppedRef.current = true;
    setLyricsFrozenIdx(
      liveLyricIdx >= 0
        ? liveLyricIdx
        : lyricInIntro
          ? firstTimedLyricIdx
          : -1,
    );
    setLyricsFlowStopped(true);
    const panel = lyricsScrollRef.current;
    if (panel) panel.scrollTo({ top: panel.scrollTop, behavior: "auto" });
  };

  // stop 상태의 「흐르기」: 기존 재개 그대로. 수동 오프셋을
  // 0으로 되돌리고 실제 재생 시간에 맞는 현재 줄로 즉시
  // 이동·강조해 자동 스크롤을 재개한다. 직접 스크롤 임시
  // 멈춤도 함께 푼다.
  const resumeLyricsFlow = () => {
    setLyricsManualOffset(null);
    lyricsFlowStoppedRef.current = false;
    setLyricsFlowStopped(false);
    lyricsManualUntilRef.current = 0;
    if (lyricsIsCurrentSong) setLyricPos(localSongPositionSec());
  };

  // stop 상태의 「여기부터흐르기」: 멈춰 있던 동결 줄을 지금 이
  // 순간의 현재 줄로 삼아 싱크를 맞추는 수동 보정. 총 오프셋을
  // (재개 시점 currentTime - 동결 줄의 기존 보정 표시 시각)으로
  // 새로 잡으므로, 이미 오프셋이 걸려 있어도 누적 오차 없이
  // 재보정되고 위치가 시간 맞춰 점프하지 않고 동결 줄에서
  // 그대로 이어서 흐른다. 이후 줄들은 원본 간격 그대로 오프셋
  // 만큼 이동한 시각에 강조된다. 싱크 없는 일반 가사(줄 시각
  // 없음·길이 크게 다른 버전)에서는 오프셋 없이 그냥 재개한다.
  const resumeLyricsFlowFromHere = () => {
    const frozenIdx =
      lyricsFrozenIdx >= 0 ? lyricsFrozenIdx : firstTimedLyricIdx;
    const line =
      frozenIdx >= 0 ? lyricsData?.lines[frozenIdx] : undefined;
    if (
      lyricsIsCurrentSong &&
      !speaking &&
      !timing.unreliable &&
      line &&
      line.t !== null &&
      line.text !== ""
    ) {
      const now = localSongPositionSec();
      setLyricsManualOffset({
        key: lyricsKey,
        sec: now - timing.map(line.t),
      });
      setLyricPos(now);
    } else if (lyricsManualOffset?.key === lyricsKey) {
      // 싱크 없는 가사에서는 이 곡에 걸린 오프셋을 남기지 않는다.
      setLyricsManualOffset(null);
    }
    lyricsFlowStoppedRef.current = false;
    setLyricsFlowStopped(false);
    lyricsManualUntilRef.current = 0;
  };

  // 피드 곡 행 가사 버튼(저장 버튼 왼쪽): 같은 곡을 다시 누르면
  // 숨기고, 다른 곡을 누르면 그 곡 가사로 바꿔 띄운다.
  const toggleLyricsFor = (title: string, artist: string) => {
    if (
      showLyrics &&
      lyricsTarget?.title === title &&
      lyricsTarget?.artist === artist
    ) {
      closeLyrics();
      return;
    }
    setLyricsTarget({ title, artist });
    // 새로 여는 가사는 흐르기부터 시작한다(stop은 그때그때 누른다).
    lyricsFlowStoppedRef.current = false;
    setLyricsFlowStopped(false);
    setLyricsFrozenIdx(-1);
    lyricsManualUntilRef.current = 0;
    lyricsScrollInitKeyRef.current = "";
    lyricsPrevActiveRef.current = -999;
    lyricsPrevFlowStoppedRef.current = false;
    // 곡 중간에 열면 첫 렌더부터 현재 위치·캐시 가사로 시작해
    // 맨 위를 잠깐 보여준 뒤 흘러가는 일이 없게 한다.
    const key = `${artist}|${title}`;
    const isCurrent =
      !!displaySong &&
      displaySong.title === title &&
      displaySong.artist === artist;
    if (isCurrent) setLyricPos(localSongPositionSec());
    const cached = lyricsCacheRef.current.get(key);
    const durationSec =
      isCurrent && !speaking && progress.dur > 60
        ? Math.round(progress.dur)
        : null;
    if (cached && lyricsCacheUsable(key, cached, durationSec)) {
      setLyrics({ key, data: cached });
      setLyricsLoading(false);
    }
    openLyrics();
  };

  const togglePlayPause = async () => {
    // 일시정지하는 탭이 아니라 재생을 (다시) 시작하는 탭에서만
    // 제스처 안에서 포커스를 잡는다.
    if (!liveRef.current.playing && !(speaking && !mentPaused)) {
      claimAudioFocus();
    }
    unlockAudio();
    // 방송을 여는 중(첫 멘트 생성)이나 곡 종료 뒤 다음 멘트를
    // 만드는 중에 재생/커버를 누르면, 마지막 곡 직접 재생으로
    // 새어 준비 중이던 멘트가 취소되고 노래부터 나왔다.
    // 멘트 준비 중에는 그 조작을 받지 않고 기다리게 한다.
    if (
      broadcastingRef.current &&
      busy &&
      !liveRef.current.playing &&
      phaseRef.current !== "ment" &&
      phaseRef.current !== "paused"
    ) {
      setNotice("DJ가 멘트를 준비하는 중이에요. 잠시만 기다려주세요.");
      return;
    }
    if (phaseRef.current === "ment") {
      // 멘트 중 일시정지는 멘트 자체를 멈춘다. 곡으로 넘어가지
      // 않고, 다시 누르면 멈춘 위치부터 멘트가 이어진다.
      if (mentPausedRef.current) {
        resumeMent();
        setPlayerLabel("멘트 중");
      } else {
        pauseMent();
        setPlayerLabel("멘트 일시정지");
      }
      return;
    }
    if (liveRef.current.playing) {
      userPausedRef.current = true;
      phaseRef.current = "paused";
      if (previewModeRef.current) songAudioRef.current?.pause();
      else sendCommand("pauseVideo");
      setPlaying(false);
      setPlayerLabel("일시정지");
      return;
    }
    if (phaseRef.current === "paused") {
      userPausedRef.current = false;
      phaseRef.current = "song";
      // 일시정지 중 채널 전환 안내가 재생 중에도 남지 않게 지운다.
      setNotice("");
      if (previewModeRef.current && songAudioRef.current) {
        songAudioRef.current.muted = false;
        void songAudioRef.current.play().catch(() => setNeedSoundTap(true));
      } else {
        sendCommand("playVideo");
      }
      setPlaying(true);
      setPlayerLabel("재생 중");
      return;
    }
    if (!displaySong?.videoId && !displaySong?.previewUrl) return;
    playDirectSong(displaySong, showVideoRef.current);
  };

  // 설정의 화면 보기↔소리만 듣기. 어느 구간에서 눌러도 실제로
  // 동작해야 한다.
  // - 곡 재생 중: 위치 그대로 채널만 바꾼다.
  // - 일시정지 중: 멈춘 위치에 새 채널을 걸어만 두고, 재생을
  //   누르면 그 채널로 이어진다(멈춰 둔 곡이 저절로 울리지 않음).
  // - 멘트 중: 멘트를 끊지 않고, 멘트 뒤 곡부터 새 모드로 나온다.
  // - 대기 중: 모드만 잡아 두고 안내한다. 재생/방송 시작을
  //   누르면 그 모드로 나온다(설정 토글이 방송을 열지는 않음).
  // 다음 곡·다음 멘트 뒤 곡은 showVideoRef를 보고 채널을 고르므로
  // 곡이 바뀌어도 고른 모드가 유지된다.
  const toggleVideoMode = () => {
    const next = !showVideoRef.current;
    unlockAudio();
    closeSettings();
    setShowVideo(next);
    showVideoRef.current = next;
    const phase = phaseRef.current;
    const song = currentSongRef.current;
    if ((phase === "song" || phase === "paused") && song) {
      playSong(song, next, {
        startAtSec: Math.max(0, localSongPositionSec()),
        fullWaitMs: 0,
        startPaused: phase === "paused",
        channelSwitch: true,
      });
      if (next && !song.videoId) {
        setNotice("이 곡은 영상이 없어 소리만 나와요. 다음 곡부터 영상으로 나와요.");
      } else if (phase === "paused") {
        setNotice(
          next
            ? "일시정지 중이에요. 재생을 누르면 영상이 이어져요."
            : "일시정지 중이에요. 재생을 누르면 소리만 이어져요.",
        );
      }
      return;
    }
    if (phase === "ment") {
      setNotice(
        next
          ? "멘트가 끝나면 곡이 영상으로 나와요."
          : "멘트가 끝나면 곡은 소리만 나와요.",
      );
      return;
    }
    setNotice(
      next
        ? "화면 보기 모드예요. 재생이나 방송 시작을 누르면 영상으로 나와요."
        : "소리만 듣기 모드예요. 재생이나 방송 시작을 누르면 소리만 나와요.",
    );
  };

  const previewVoice = async () => {
    unlockAudio();
    if (voiceChoice === "off" || previewing) return;
    localOverrideRef.current = true;
    const wasPlaying = liveRef.current.playing;
    const wasPreview = previewModeRef.current;
    if (wasPlaying) {
      if (wasPreview) songAudioRef.current?.pause();
      else sendCommand("pauseVideo");
    }
    setPreviewing(true);
    try {
      let audioUrl = previewCacheRef.current.get(voiceChoice) ?? null;
      if (!audioUrl) {
        const res = await api.previewVoice({ voice: voiceChoice });
        audioUrl = res.audioUrl;
        if (audioUrl) previewCacheRef.current.set(voiceChoice, audioUrl);
        else setNotice(`${voiceLabel(voiceChoice)} 음성을 만들지 못했어요.`);
      }
      if (audioUrl) {
        const result = await playMentAudio(audioUrl);
        if (result !== "ok" && result !== "interrupted") setNotice("미리듣기 재생이 막혔어요. 다시 눌러보세요.");
        else setNotice("");
      }
    } catch {
      setNotice("미리듣기를 가져오지 못했어요.");
    } finally {
      setPreviewing(false);
      localOverrideRef.current = false;
      if (wasPlaying) {
        if (wasPreview && songAudioRef.current) { songAudioRef.current.muted = false; songAudioRef.current.play().catch(() => undefined); }
        else sendCommand("playVideo");
      }
    }
  };

  const playMentFromMessage = async (m: Msg) => {
    unlockAudio();
    let audioUrl = m.audioUrl;
    if (!audioUrl) {
      // 음성 없이 기록된 멘트(생성 실패)는 지금 만들어 붙인다.
      const voice = SERVER_VOICES.some((v) => v.id === m.voice)
        ? (m.voice as ServerVoice)
        : serverVoice();
      if (!voice) return;
      setNotice("멘트 음성을 만드는 중…");
      try {
        const made = await api.synthesizeMentAudio({
          text: m.text,
          voice,
          // 임시 행(음수 id)은 아직 기록이 없어 붙일 곳이 없다.
          messageId: m.id > 0 ? m.id : undefined,
        });
        audioUrl = made.audioUrl;
        if (audioUrl) void invalidate();
      } catch {
        audioUrl = null;
      }
      if (!audioUrl) {
        setNotice("멘트 음성을 만들지 못했어요.");
        return;
      }
      setNotice("");
    }
    // 방송이 멈춰 있을 때 기록 멘트를 누르면, 그 멘트와 그 곡으로
    // 방송을 연다. 멘트만 듣고 끝나지 않고 곡 뒤 다음 멘트까지
    // 이어진다. 기기가 바뀌어도 기록에 있는 멘트·곡 그대로다.
    if (!broadcastingRef.current) {
      await ensureCriteria();
      if (!broadcastingRef.current) {
        const token = ++intentSeqRef.current;
        fetchSeqRef.current += 1;
        discardPrefetch();
        cancelNextPrep();
        broadcastingRef.current = true;
        setBroadcasting(true);
        liveRef.current.broadcasting = true;
        setBusy("");
        setNotice("");
        if (m.songTitle) {
          directPlayRef.current = {
            key: m.videoId ?? m.songTitle,
            sounded: false,
            retried: false,
          };
          void api
            .recordPlayedSong({
              title: m.songTitle,
              artist: m.songArtist ?? "",
              videoId: m.videoId,
              instanceId: instanceIdRef.current,
            })
            .then(() => invalidate())
            .catch(() => undefined);
        }
        await runSegment(
          {
            segmentKey: "",
            ment: m.text,
            songTitle: m.songTitle ?? "",
            songArtist: m.songArtist ?? "",
            videoId: m.videoId,
            videoTitle: m.videoTitle,
            altVideoIds: [],
            audioBlobKey: null,
            audioUrl,
            voice: m.voice,
            voiceError: null,
            previewUrl: m.previewUrl,
            artworkUrl: m.artworkUrl,
            songAudioBlobKey: null,
            songAudioUrl: m.songAudioUrl,
            songDownloadFailed: false,
            segmentType: m.segmentType,
            corner: m.corner,
            genre: null,
            topicKey: null,
            topicSummary: null,
            playSong: !!m.songTitle,
            mentChunks: [],
            mentChunkAudioUrls: [],
          },
          { forceMent: true },
        );
        // 곡 없는 멘트면 멘트 뒤에 새 구간으로 방송을 잇는다.
        if (
          !m.songTitle &&
          token === intentSeqRef.current &&
          broadcastingRef.current &&
          phaseRef.current === "idle"
        ) {
          await fetchAndRun("next");
        }
        return;
      }
    }
    localOverrideRef.current = true;
    const wasPlaying = liveRef.current.playing;
    const wasPreview = previewModeRef.current;
    if (wasPlaying) {
      if (wasPreview) songAudioRef.current?.pause();
      else sendCommand("pauseVideo");
    }
    let result = await playMentAudio(audioUrl, {
      expectedMinSec: expectedMentMinSec(m.text),
    });
    if (result === "failed") {
      // 옛 음성 파일이 잘렸거나 길이가 어긋나면 새로 만들어
      // 붙이고 다시 튼다. 기록 멘트도 방송 멘트와 같은 검사를
      // 받아 중간에 끊긴 채 끝나지 않는다.
      const voice = SERVER_VOICES.some((v) => v.id === m.voice)
        ? (m.voice as ServerVoice)
        : serverVoice();
      if (voice) {
        setNotice("멘트 음성을 다시 만드는 중…");
        try {
          const made = await api.synthesizeMentAudio({
            text: m.text,
            voice,
            messageId: m.id > 0 ? m.id : undefined,
          });
          if (made.audioUrl) {
            void invalidate();
            result = await playMentAudio(made.audioUrl, {
              expectedMinSec: expectedMentMinSec(m.text),
              forceElement: true,
            });
          }
        } catch {
          /* 아래 안내로 이어진다 */
        }
      }
    }
    if (result !== "ok" && result !== "interrupted") setNotice("멘트 음성을 재생하지 못했어요.");
    else if (result === "ok") setNotice("");
    localOverrideRef.current = false;
    if (wasPlaying) {
      if (wasPreview && songAudioRef.current) { songAudioRef.current.muted = false; songAudioRef.current.play().catch(() => undefined); }
      else sendCommand("playVideo");
    }
  };

  const chatMutation = useMutation({
    // PD 답장 생성(분류·공식 음원 확인)이 길어지면 앱이 결과를
    // 확인하지 못한 채 오류로 끝날 수 있다. 서버는 같은 requestId
    // 재시도를 멱등하게 받아 처리 중 답장에 붙거나 완성된 답장을
    // 그대로 돌려주므로, 같은 requestId로 다시 확인해 답장을
    // 버리지 않는다.
    mutationFn: async (vars: {
      text: string;
      requestId: string;
      // 전송 시점 상태. PD 처리 중에 방송을 직접 켜고 껐으면
      // 자동 시작이 그 최신 의도를 덮지 않게 비교한다.
      wasBroadcasting: boolean;
      intentSeqAtSend: number;
    }) => {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          return await api.sendChat({
            instanceId: instanceIdRef.current,
            label: deviceLabelRef.current,
            requestId: vars.requestId,
            text: vars.text,
            localTime: localTimeLabel(),
            hour: new Date().getHours(),
            voice: serverVoice(),
            genre: liveRef.current.genre,
            mentLength: liveRef.current.mentLength,
            topic: liveRef.current.topic,
            broadcasting: vars.wasBroadcasting,
            currentSongTitle: currentSongRef.current?.title ?? null,
            currentSongArtist: currentSongRef.current?.artist ?? null,
            // 직전 멘트 본문. 퀴즈 출제 직후 기록에 오르기 전
            // 임시 멘트까지 PD가 맥락으로 보게 한다.
            recentMentText: (
              pendingMent?.text ??
              [...messages].reverse().find((m) => m.role === "dj")?.text ??
              null
            )?.slice(0, 1000) ?? null,
          });
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            setNotice("PD 답장이 늦어 확인하는 중이에요…");
            await new Promise((resolve) =>
              window.setTimeout(resolve, 1500),
            );
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error("메시지를 보내지 못했어요.");
    },
    onSuccess: async (result, vars) => {
      // 뒤에 대기 중인 채팅이 있으면 PD 처리가 아직 이어지므로
      // 채팅 대기 상태를 풀지 않고 다음 멘트 준비도 깨우지 않는다.
      const moreQueued = chatQueueCountRef.current > 1;
      if (!moreQueued) chatPendingRef.current = false;
      // PD가 신청곡을 접수했거나 주제를 바꿨으면, 옛 방향으로
      // 준비해 둔 다음 멘트·곡은 버린다. 다음 멘트는 접수곡·새
      // 주제로 다시 준비되고, 지금 곡은 그대로 흐른다.
      // 일반 대화·퀴즈 답이어도 다음 멘트 첫부분이 채팅 흐름을
      // 이어받아야 하므로, 준비분은 새 맥락으로 다시 만든다.
      // 옛 준비분은 폴백으로 남겨 재생성이 곡 종료 전에 못
      // 끝나도 전환이 늦어지지 않게 한다.
      pdSeqRef.current += 1;
      if (result.queuedSong || result.topic !== liveRef.current.topic) {
        discardPrefetch();
      } else if (
        prefetchQueueRef.current.some(Boolean) ||
        prefetchPromiseQueueRef.current.some(Boolean)
      ) {
        // 앞 칸만 폴백으로 남기고 뒤 칸은 버린다. 새 맥락으로
        // 큐 2칸을 처음부터 다시 채운다.
        if (prefetchQueueRef.current[0]) {
          fallbackPrefetchRef.current = prefetchQueueRef.current[0];
        }
        prefetchGenRef.current += 1;
        prefetchQueueRef.current = [null, null];
        prefetchPromiseQueueRef.current = [null, null];
        refreshNextMentState();
      }
      setTopicState(result.topic);
      liveRef.current.topic = result.topic;
      setNotice("");
      // 대기 중 신청곡·주제·분위기 요청은 요청 반영+방송 시작을
      // 한 번에 한다. 전송 뒤 사용자가 직접 방송을 켜고 껐으면
      // (intentSeq 변화) 그 최신 의도를 덮지 않는다. 방송 시작은
      // 멘트 생성·재생까지 길어 채팅 큐를 막지 않게 기다리지 않는다.
      const shouldAutoStart =
        result.autoStart &&
        !vars.wasBroadcasting &&
        !broadcastingRef.current &&
        intentSeqRef.current === vars.intentSeqAtSend;
      if (shouldAutoStart) void startBroadcast();
      await invalidate();
      // 곡 재생 중이면 다음 멘트 준비를 곧바로 다시 깨운다.
      // (안전망 인터벌도 있지만 접수곡 준비를 늦추지 않는다.)
      if (!moreQueued && !shouldAutoStart) startPrefetch(true);
    },
    onError: () => {
      if (chatQueueCountRef.current <= 1) chatPendingRef.current = false;
      // 영어 원문 오류를 그대로 띄우지 않는다. 서버에 답장이
      // 기록돼 있을 수 있으니 기록을 다시 불러와 피드에 보이게 한다.
      setNotice("PD 답장을 받지 못했어요. 잠시 후 다시 말씀해 주세요.");
      void invalidate();
    },
  });

  const sendChat = (e: FormEvent) => {
    e.preventDefault();
    const text = chatText.trim();
    if (!text) return;
    unlockAudio();
    const wasBroadcasting = broadcastingRef.current;
    const intentSeqAtSend = intentSeqRef.current;
    const requestId = `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    // 순서 보장: 내가 쓴 글을 피드에 먼저 표시한다. 서버 액션
    // 호출과 "PD가 읽고 있어요…" 표시는 말풍선이 실제로 화면에
    // 그려진 뒤에야 시작한다.
    setOptimisticChats((prev) => [
      ...prev,
      {
        id: -1 - ++optimisticSeqRef.current,
        role: "user",
        text,
        songTitle: null,
        songArtist: null,
        videoId: null,
        videoTitle: null,
        audioUrl: null,
        voice: null,
        previewUrl: null,
        artworkUrl: null,
        songAudioUrl: null,
        segmentType: null,
        corner: null,
        clientRequestId: requestId,
        createdAt: new Date().toISOString(),
      },
    ]);
    setChatText("");
    // PD가 글을 읽고 분류할 때까지 다음 멘트 새 준비만 멈춘다.
    // 지금 곡·멘트와 이미 준비된 다음 구간은 건드리지 않는다.
    chatPendingRef.current = true;
    // 말풍선 렌더+스크롤+페인트가 끝나는 시점. double rAF라
    // 첫 프레임에 그려지고 두 번째 콜백은 그 뒤에 온다.
    const painted = new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
    // 연달아 보내도 각 글은 먼저 표시되고, PD 처리는 보낸
    // 순서대로 순차로 돈다.
    chatQueueCountRef.current += 1;
    const run = chatQueueRef.current.then(async () => {
      await painted;
      setPdReading(true);
      try {
        await ensureCriteria();
        await chatMutation.mutateAsync({
          text,
          requestId,
          wasBroadcasting,
          intentSeqAtSend,
        });
      } catch {
        // 오류 표시는 chatMutation.onError가 맡고, 내 글
        // 말풍선은 화면에 남는다.
      } finally {
        chatQueueCountRef.current -= 1;
        if (chatQueueCountRef.current <= 0) {
          chatQueueCountRef.current = 0;
          setPdReading(false);
          chatPendingRef.current = false;
        }
      }
    });
    chatQueueRef.current = run.catch(() => undefined);
  };

  const saveMutation = useMutation({
    mutationFn: (song: { title: string; artist: string; videoId: string }) =>
      api.toggleSaveSong(song),
    onMutate: (song) => {
      const next = !isSavedSong(song);
      setSavedOverrides((prev) => ({
        ...prev,
        [savedSongKey(song.artist, song.title)]: next,
        [`vid:${song.videoId}`]: next,
      }));
    },
    onSuccess: async ({ saved }, song) => {
      setSavedOverrides((prev) => ({
        ...prev,
        [savedSongKey(song.artist, song.title)]: saved,
        [`vid:${song.videoId}`]: saved,
      }));
      setNotice(saved ? "💾 저장 목록에 넣었어요." : "저장 목록에서 뺐어요.");
      await invalidate();
      setSavedOverrides((prev) => {
        const next = { ...prev };
        delete next[savedSongKey(song.artist, song.title)];
        delete next[`vid:${song.videoId}`];
        return next;
      });
    },
    onError: (_error, song) => {
      setSavedOverrides((prev) => {
        const next = { ...prev };
        delete next[savedSongKey(song.artist, song.title)];
        delete next[`vid:${song.videoId}`];
        return next;
      });
      setNotice("저장하지 못했어요.");
    },
  });

  const addTasteMutation = useMutation({
    mutationFn: (note: string) => api.addTasteNote({ note }),
    onSuccess: () => {
      setTasteInput("");
      invalidate();
    },
    onError: () => setNotice("취향 메모를 저장하지 못했어요."),
  });
  const deleteTasteMutation = useMutation({
    mutationFn: (id: number) => api.deleteTasteNote({ id }),
    onSuccess: () => invalidate(),
    onError: () => setNotice("취향 메모를 지우지 못했어요."),
  });

  // 주제 변경/해제 시 옛 주제로 준비해 둔 다음 멘트를 버린다.
  // 재생 중이면 인터벌 안전망이 새 방향으로 다시 준비한다.
  const applyTopic = (next: string | null) => {
    criteriaDirtyRef.current = true;
    discardPrefetch();
    cancelNextPrep();
    setTopicState(next);
    liveRef.current.topic = next;
    persistCriteria({ topic: next, genre: liveRef.current.genre });
  };

  // v82/v83: 주제 팝업에서 고르면 방송 전에는 바로 시작하고,
  // 방송 중에는 현재 곡을 끊지 않고 다음 멘트부터 반영한다.
  const selectTopicSuggestion = (next: string) => {
    setShowTopicPicker(false);
    const wasBroadcasting = broadcastingRef.current;
    applyTopic(next);
    // v90: 누르는 순간 PD 말풍선을 바로 띄운다. 기록 요청은 같은
    // clientRequestId로 최대 3번 재시도해 중복 없이 한 번만 남고,
    // 서버 기록이 도착하면 낙관적 말풍선과 교체된다.
    const clientRequestId = `topic-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    setOptimisticChats((prev) => [
      ...prev,
      {
        id: -1 - ++optimisticSeqRef.current,
        role: "pd",
        text: wasBroadcasting
          ? `「${next}」 주제로 잡았어요. 다음 멘트부터 이 결로 이어갈게요.`
          : `「${next}」 주제로 방송을 시작해요. 첫 멘트부터 이 결로 갈게요.`,
        songTitle: null,
        songArtist: null,
        videoId: null,
        videoTitle: null,
        audioUrl: null,
        voice: null,
        previewUrl: null,
        artworkUrl: null,
        songAudioUrl: null,
        segmentType: wasBroadcasting ? "pd-topic" : "pd-topic-start",
        corner: null,
        clientRequestId,
        createdAt: new Date().toISOString(),
      },
    ]);
    void (async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await api.selectTopic({
            topic: next,
            clientRequestId,
            broadcasting: wasBroadcasting,
            genre: liveRef.current.genre,
            instanceId: instanceIdRef.current,
          });
          break;
        } catch {
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 800));
          }
        }
      }
      invalidate();
    })();
    if (!wasBroadcasting) {
      void startBroadcast();
    }
  };

  const clearPlayedMutation = useMutation({
    mutationFn: () => api.clearPlayedSongs({}),
    onSuccess: () => {
      invalidate();
      setNotice("최근 재생 목록을 비웠어요. 이제부터 다시 쌓여요.");
    },
    onError: () => setNotice("최근 재생 목록을 비우지 못했어요."),
  });

  const clearMutation = useMutation({
    mutationFn: () => api.clearHistory({}),
    onSuccess: () => {
      intentSeqRef.current += 1;
      fetchSeqRef.current += 1;
      directPlayRef.current = null;
      broadcastingRef.current = false;
      phaseRef.current = "idle";
      setBroadcasting(false);
      liveRef.current.broadcasting = false;
      discardPrefetch();
      setPendingMent(null);
      stopMentAudio();
      stopPreview();
      sendCommand("pauseVideo");
      setEmbed(null);
      setPlaying(false);
      invalidate();
    },
    onError: () => setNotice("기록을 지우지 못했어요."),
  });

  // 지금 실제로 소리가 나가는 중인지. 멘트 일시정지 중에는
  // 버튼이 재생(재개)으로 보여야 한다.
  const isPlayingNow = playing || (speaking && !mentPaused);

  const songInfo = (
    <div className="min-w-0 flex-1">
      {displaySong ? (
        <>
          <p className="truncate text-[15px] font-bold">{displaySong.title}</p>
          <p className="truncate text-[13px] text-[var(--dim)]">{displaySong.artist}</p>
        </>
      ) : (
        <>
          <p className="text-[15px] font-bold">아직 곡이 없어요</p>
          <p className="text-[13px] text-[var(--dim)]">방송을 시작하면 DJ가 첫 곡을 골라요</p>
        </>
      )}
      <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--dim)]">
        <span>{fmt(progress.cur)}</span>
        <div className="h-1 min-w-8 flex-1 overflow-hidden rounded-full bg-[var(--surface-alt)]">
          <div
            className="h-full rounded-full bg-[var(--accent)] transition-[width] duration-500"
            style={{
              width: progress.dur
                ? `${Math.min(100, (progress.cur / progress.dur) * 100)}%`
                : "0%",
            }}
          />
        </div>
        <span>{progress.dur > 0 ? fmt(progress.dur) : "--:--"}</span>
        <span className="min-w-0 truncate font-medium">
          {mentPaused ? "멘트 일시정지" : speaking ? "멘트 중" : playerLabel}
        </span>
      </div>
    </div>
  );

  const soundTapButton = needSoundTap && (embed || previewModeRef.current || speaking) && (
      <button
        type="button"
        aria-label="눌러서 소리 켜고 재생"
        onClick={() => {
          unlockAudio();
          tryUnmuteNow();
        }}
        className="mt-2 w-full rounded-full bg-[var(--warm)] px-4 py-2 text-[13px] font-bold text-white"
      >
        🔊 소리 켜기 (화면 어디든 한 번 눌러도 돼요)
      </button>
  );

  // 방송 시작·재생·다음곡은 맨 위에 가로 전체로 균등 배치한다.
  // 화면 보기·저장·저장 목록·볼륨은 설정 팝업에 있다.
  const playerControls = (
    <div className="flex items-stretch gap-1.5">
      {!broadcasting ? (
        <button
          type="button"
          onClick={startBroadcast}
          disabled={!!busy}
          className="flex-1 rounded-full bg-[var(--accent)] px-2 py-2 text-[13px] font-bold whitespace-nowrap text-[var(--on-accent)] disabled:opacity-50"
        >
          📻 방송 시작
        </button>
      ) : (
        <button
          type="button"
          onClick={stopBroadcast}
          className="flex-1 rounded-full bg-[var(--surface-alt)] px-2 py-2 text-[13px] font-bold whitespace-nowrap"
        >
          ⏹ 방송 종료
        </button>
      )}
      {/* 재생/일시정지 토글: 글자는 누르면 일어나는 동작, 색깔은 현재
          상태다. 재생 중(켜짐)이면 진한 보라, 멈춤(꺼짐)이면 옅은 회색. */}
      <button
        type="button"
        aria-label={isPlayingNow ? "일시정지" : "재생"}
        aria-pressed={isPlayingNow}
        onClick={() => void togglePlayPause()}
        disabled={
          !displaySong?.videoId && !displaySong?.previewUrl && !speaking && !playing
        }
        className={`flex-1 rounded-full px-2 py-2 text-[13px] font-bold whitespace-nowrap disabled:opacity-40 ${
          isPlayingNow
            ? "bg-[var(--accent)] text-[var(--on-accent)]"
            : "bg-[var(--surface-alt)] text-[var(--dim)]"
        }`}
      >
        {isPlayingNow ? "⏸ 일시정지" : "▶ 재생"}
      </button>
      <button
        type="button"
        onClick={() => void nextSong()}
        disabled={!!busy || !broadcasting}
        className="flex-1 rounded-full bg-[var(--warm-soft)] px-2 py-2 text-[13px] font-bold whitespace-nowrap disabled:opacity-50"
      >
        {nextPreparing ? "⏭ 준비 중…" : "⏭ 다음곡 추천"}
      </button>
    </div>
  );

  const isStudio = layout === "studio";

  const headerEl = (
    <>
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
    {/* 헤더 한 줄: 제목 + 목소리·방송 종류 설정 버튼 하나.
        칩들을 팝업으로 옮겨 아래 멘트 공간을 확보한다. */}
    <header data-radio-mounted="1"
      className={`shrink-0 px-4 pt-2 pb-1 ${
        isStudio ? "lg:mx-auto lg:w-full lg:max-w-[1440px]" : ""
      }`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div
          aria-hidden
          className="h-8 w-8 shrink-0 rounded-full shadow-inner"
          style={{
            background:
              "radial-gradient(circle at 32% 30%, #c9c2ff 0%, #7c6cf0 55%, #4b3bb8 100%)",
          }}
        />
        <p className="flex min-w-0 items-center gap-1.5 text-[15px] font-bold whitespace-nowrap">
          새벽 DJ(뮤즈)
          <span
            className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
              broadcasting
                ? "bg-[var(--warm-soft)] text-[var(--warm)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full bg-current ${broadcasting ? "onair-dot" : ""}`}
            />
            {broadcasting && (playing || speaking) ? "ON AIR" : broadcasting ? "방송 중" : "대기 중"}
          </span>
        </p>
        {/* 방송 주제는 제목 바로 옆에 둔다. 아래 별도 줄을 없애
            좌측 플레이어 하단 패널 자리도 그만큼 넓어진다. */}
        {topic && (
          <>
            <span className="min-w-0 max-w-[min(420px,calc(100vw-190px))] truncate rounded-full bg-[var(--warm-soft)] px-2.5 py-1 text-xs font-bold">
              🎯 주제: {topic}
            </span>
            <button
              type="button"
              aria-label="방송 주제 해제"
              onClick={() => {
                applyTopic(null);
                setNotice("주제를 해제했어요. 다음 곡부터 자유롭게 골라요.");
              }}
              className="shrink-0 rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-xs font-medium text-[var(--dim)]"
            >
              ✕ 해제
            </button>
          </>
        )}
        {!topic && (
          <button
            type="button"
            aria-label="방송 주제 고르기"
            aria-haspopup="dialog"
            aria-expanded={showTopicPicker}
            onClick={() => setShowTopicPicker(true)}
            className="ml-auto shrink-0 rounded-full bg-[var(--warm-soft)] px-3 py-1.5 text-xs font-bold"
          >
            🎯 주제
          </button>
        )}
        <button
          type="button"
          aria-label="방송 설정 열기"
          aria-haspopup="dialog"
          aria-expanded={showSettings}
          onClick={() => {
            // 채팅 입력칸 등에 남아 있던 포커스를 떼고 연다.
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
            openSettings();
          }}
          className={`${topic ? "ml-auto " : ""}shrink-0 rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-bold`}
        >
          ⚙️ 설정
        </button>
      </div>
      <div className="mt-0.5 flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-[11px] text-[var(--dim)]">
          {mentPaused
            ? "DJ 멘트 일시정지 중… 재생을 누르면 이어서 나와요"
            : speaking
              ? `DJ 멘트 중… (${voiceLabel(voiceChoice)})`
            : busy ||
              (nextPreparing
                ? "다음 곡 준비 중… 현재 곡은 계속 재생돼요"
                : broadcasting
                  ? `방송 중${nextMentState ? ` · 다음 멘트 ${nextMentState}` : ""}`
                  : "방송 시작을 누르거나 채팅으로 신청하면 멘트와 곡이 이어져요")}
        </p>
      </div>
    </header>
    </>
  );

  // 맨 위 조작 버튼: 방송 시작 · 재생 · 다음곡
  const controlsEl = (
    <div className="w-full shrink-0 px-4 pb-1.5">{playerControls}</div>
  );

  // 화면 보기 모드라도 실제 영상이 걸린 동안만 큰 영상 틀을 쓴다.
  // 대기·멘트 중에는 임베드가 없어, 모드만 켜졌다고 검은 박스가
  // 뜨지 않고 평소 커버 모습 그대로 보인다.
  const showVideoFrame = showVideo && !!embed;

  // 지금 곡 (작은 플레이어 + 곡 정보)
  const playerEl = (
    <section className="w-full shrink-0 px-4 pb-1.5">
      <div className="rounded-[var(--radius)] bg-[var(--surface)] p-2.5 shadow-sm">
        <div className={showVideoFrame ? "" : isStudio ? "flex gap-3 lg:flex-col" : "flex gap-3"}>
          {/* 유튜브 임베드는 최소 200x200 뷰포트가 필요하다. 이보다
              작으면 자동재생·스크립트 재생이 막혀 검은 화면에서 멈춘다. */}
          <div
            className={`relative shrink-0 overflow-hidden rounded-lg bg-black ${
              showVideoFrame
                ? "mx-auto aspect-video min-h-[200px] w-full max-w-[400px]"
                : embed
                  ? "h-[200px] w-[200px] lg:mx-auto"
                  : isStudio
                    ? // 커버를 300px로 캡해 좌측 최하단 패널(볼륨·저장한
                      // 곡·취향)이 잘리지 않고 더 보이게 한다.
                      "h-20 w-20 sm:h-32 sm:w-32 lg:mx-auto lg:aspect-square lg:h-auto lg:w-[300px] lg:max-w-full"
                    : "h-20 w-20 sm:h-32 sm:w-32"
            }`}
          >
            {embed ? (
              <iframe
                key={embed.nonce}
                ref={iframeRef}
                title="곡 플레이어"
                src={`https://www.youtube.com/embed/${embed.id}?autoplay=${embed.autoplay === false ? 0 : 1}&mute=1&playsinline=1&rel=0&enablejsapi=1&modestbranding=1&start=${embed.startSec}${EMBED_ORIGIN ? `&origin=${encodeURIComponent(EMBED_ORIGIN)}` : ""}`}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
                referrerPolicy="strict-origin-when-cross-origin"
                onLoad={handshake}
                className="absolute inset-0 h-full w-full border-0"
              />
            ) : displaySong?.artworkUrl ? (
              <img
                src={displaySong.artworkUrl}
                alt={`${displaySong.title} 앨범 커버`}
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
                className="absolute inset-0 h-full w-full bg-[var(--surface-alt)] object-cover"
              />
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[var(--surface-alt)]">
                <span className="text-xl" aria-hidden>🎧</span>
                <span className="text-[11px] text-[var(--dim)]">소리만 재생</span>
              </div>
            )}
            {/* 커버를 누르면 재생/일시정지 버튼과 똑같이 동작한다.
                유튜브 임베드일 때는 플레이어 직접 탭이 폴백이라 덮지 않는다.
                버튼은 투명하게 두고 아이콘·어둡게 가리기를 전혀 띄우지 않아
                커버가 온전히 보인다(키보드 포커스 때만 안쪽 테두리). */}
            {!embed && (
              <button
                type="button"
                aria-label={
                  isPlayingNow ? "커버 눌러 일시정지" : "커버 눌러 재생"
                }
                aria-pressed={isPlayingNow}
                onClick={() => void togglePlayPause()}
                disabled={
                  !displaySong?.videoId &&
                  !displaySong?.previewUrl &&
                  !speaking &&
                  !playing
                }
                className="btn-flat absolute inset-0 bg-transparent disabled:cursor-default enabled:cursor-pointer focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/80 focus-visible:outline-none"
              />
            )}
          </div>
          {!showVideoFrame && (
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              {songInfo}
              {soundTapButton}
            </div>
          )}
        </div>
        {showVideoFrame && (
          <>
            <div className="mt-2 flex">{songInfo}</div>
            {soundTapButton}
          </>
        )}

        {notice && (
          <p role="status" className="mt-1.5 text-xs text-[var(--warm)]">
            {notice}
          </p>
        )}
      </div>
    </section>
  );

  // PC 2단 스튜디오 왼쪽 패널. 플레이어 아래 빈 공간을 볼륨·저장한
  // 곡·취향 메모리로 채운다. 모바일 폭 고정 구성과 휴대폰에서는 숨는다.
  const studioPanelEl = (
    <section
      aria-label="스튜디오 패널"
      className={`min-h-0 flex-1 flex-col px-4 pb-4 ${
        isStudio ? "hidden lg:flex" : "hidden"
      }`}
    >
      <div className="min-h-0 flex-1 overflow-y-auto rounded-[var(--radius)] bg-[var(--surface)] px-4 py-3 shadow-sm">
        <p className="text-[13px] font-bold">🔊 볼륨</p>
        <div className="mt-2 space-y-1">
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--dim)]">
            <span className="w-12 shrink-0">🎙️ 멘트</span>
            <input
              type="range"
              aria-label="스튜디오 멘트 볼륨"
              min={0}
              max={1.5}
              step={0.05}
              value={mentVolume}
              onChange={(e) => setMentVolume(Number(e.target.value))}
              className="min-w-0 flex-1 accent-[var(--accent)]"
            />
            <span className="w-9 shrink-0 text-right tabular-nums">
              {Math.round(mentVolume * 100)}%
            </span>
          </label>
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--dim)]">
            <span className="w-12 shrink-0">🎵 노래</span>
            <input
              type="range"
              aria-label="스튜디오 노래 볼륨"
              min={0}
              max={1}
              step={0.05}
              value={songVolume}
              onChange={(e) => setSongVolume(Number(e.target.value))}
              className="min-w-0 flex-1 accent-[var(--warm)]"
            />
            <span className="w-9 shrink-0 text-right tabular-nums">
              {Math.round(songVolume * 100)}%
            </span>
          </label>
        </div>

        {canSaveSongs && (
        <>
        <p className="mt-5 text-[13px] font-bold">
          📂 저장한 곡{savedSongs.length > 0 ? ` ${savedSongs.length}` : ""}
        </p>
        {savedSongs.length === 0 ? (
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            아직 저장한 곡이 없어요. 멘트 아래 💾 저장으로 모아보세요.
          </p>
        ) : (
          <ul className="mt-1 space-y-0.5">
            {savedSongs.map((song) => (
              <li key={song.id} className="flex items-center gap-2 py-1">
                <span className="min-w-0 flex-1 truncate text-[13px]">
                  <span className="font-medium">{song.title}</span>
                  <span className="text-[var(--dim)]"> - {song.artist}</span>
                </span>
                <button
                  type="button"
                  aria-label={`${song.title} 스튜디오에서 소리만 재생`}
                  onClick={() => {
                    void playDirectSong(
                      {
                        title: song.title,
                        artist: song.artist,
                        videoId: song.videoId,
                      },
                      false,
                    );
                  }}
                  className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium"
                >
                  🎧 소리만
                </button>
              </li>
            ))}
          </ul>
        )}

        </>
        )}
        <p className="mt-5 text-[13px] font-bold">🧠 청취자 취향 메모리</p>
        {tasteNotes.length === 0 ? (
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
            채팅에서 드러난 취향이 쌓이면 여기에 보여요.
          </p>
        ) : (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {tasteNotes.map((t) => (
              <li
                key={t.id}
                className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-xs"
              >
                {t.note}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );

  // 채팅 흐름. 멘트 중인 구간은 실제 기록이 도착하기 전에도 글자가
  // 보이도록 임시 행을 맨 뒤에 붙인다(같은 텍스트가 이미 있으면 제외).
  // 내가 쓴 채팅의 낙관적 말풍선도 서버 기록이 도착하기 전에
  // 맨 뒤에 붙이고, 같은 clientRequestId 기록이 오면 제외한다.
  const feedMessages: Msg[] = [
    ...(pendingMent &&
    !messages.some((m) => m.role === "dj" && m.text === pendingMent.text)
      ? [...messages, pendingMent]
      : messages),
    ...optimisticChats.filter(
      (o) =>
        !messages.some((m) => m.clientRequestId === o.clientRequestId),
    ),
  ];
  const chatEl = (
    <div
      ref={scrollRef}
      className={`min-h-0 flex-1 overflow-y-auto px-4 py-2 ${
        isStudio ? "lg:px-6" : ""
      }`}
    >
      {state.isPending ? (
        <p className="py-8 text-center text-[13px] text-[var(--dim)]">방송 기록을 불러오는 중…</p>
      ) : feedMessages.length === 0 ? (
        <div className="py-10 text-center">
          <p className="text-4xl" aria-hidden>🌙</p>
          <p className="mt-3 text-[13px] leading-relaxed text-[var(--dim)]">
            방송 시작을 누르면 DJ가 멘트를 치고
            <br />
            곡이 소리만으로 이어져요.
            <br />
            채팅에 글을 쓰면 PD가 읽고 답해요.
            <br />
            신청곡·주제를 말하면 방송이 바로 시작돼요.
            <br />
            원하는 주제를 직접 말해도 되고, 잡답도 돼요.
          </p>
        </div>
      ) : (
        <ul className={`space-y-3 pb-2 ${isStudio ? "lg:mx-auto lg:max-w-[760px]" : ""}`}>
          {feedMessages.map((m) =>
            m.role === "user" ? (
              <li key={m.id} className="flex justify-end">
                <div className="max-w-[82%] rounded-2xl rounded-br-md bg-[var(--accent)] px-3 py-2 text-[15px] leading-[1.6] text-[var(--on-accent)]">
                  {m.text}
                </div>
              </li>
            ) : m.role === "pd" ? (
              <li key={m.id} className="flex gap-2.5">
                <div
                  aria-hidden
                  className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--warm-soft)] text-[13px]"
                >
                  🎧
                </div>
                <div className="min-w-0 max-w-[86%]">
                  <p className="text-[11px] font-bold text-[var(--dim)]">
                    PD ·{" "}
                    {new Date(m.createdAt).toLocaleTimeString("ko-KR", {
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                  </p>
                  <div className="mt-0.5 rounded-2xl rounded-tl-md bg-[var(--surface-alt)] px-3 py-2">
                    <p className="text-[15px] leading-[1.65] whitespace-pre-wrap">
                      {m.text}
                    </p>
                    {m.segmentType === "pd-request" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--warm-soft)] px-2 py-0.5 text-[11px] font-bold">
                        🎧 신청곡 접수 · 다음 멘트에 이어져요
                      </p>
                    )}
                    {m.segmentType === "pd-request-start" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--warm-soft)] px-2 py-0.5 text-[11px] font-bold">
                        🎧 신청곡 접수 · 방송 시작해 첫 멘트에 이어져요
                      </p>
                    )}
                    {m.segmentType === "pd-topic" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                        🎯 주제 반영 · 다음 멘트부터
                      </p>
                    )}
                    {m.segmentType === "pd-topic-start" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                        🎯 주제 반영 · 방송 시작해 첫 멘트부터
                      </p>
                    )}
                    {m.segmentType === "pd-topic-clear" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                        🎯 주제 해제 · 다음 멘트부터
                      </p>
                    )}
                    {m.segmentType === "pd-topic-clear-start" && (
                      <p className="mt-1.5 inline-block rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-bold text-[var(--accent)]">
                        🎯 주제 해제 · 방송 시작해 첫 멘트부터
                      </p>
                    )}
                  </div>
                </div>
              </li>
            ) : (
              <li key={m.id} className="flex gap-2.5">
                <div
                  aria-hidden
                  className="mt-0.5 h-7 w-7 shrink-0 rounded-full"
                  style={{
                    background:
                      "radial-gradient(circle at 32% 30%, #c9c2ff 0%, #7c6cf0 55%, #4b3bb8 100%)",
                  }}
                />
                <div className="min-w-0 max-w-[86%]">
                  <p className="text-[11px] text-[var(--dim)]">
                    {new Date(m.createdAt).toLocaleTimeString("ko-KR", {
                      hour: "numeric",
                      minute: "2-digit",
                    })}
                    {m.corner ? ` · 「${m.corner}」` : ""}
                    {m.segmentType && SEGMENT_LABELS[m.segmentType]
                      ? ` · ${SEGMENT_LABELS[m.segmentType]}`
                      : ""}
                    {m.voice
                      ? ` · ${voiceLabel(m.voice as VoiceChoice)} 목소리`
                      : ""}
                  </p>
                  <p className="mt-0.5 text-[15px] leading-[1.65] whitespace-pre-wrap">{m.text}</p>
                  {/* 곡 제목은 한 줄로, 버튼(멘트·곡 재생·저장)은 제목
                      아래 한 곳에 몰아 한 줄로만 배치한다. */}
                  {m.songTitle && (
                    <p className="mt-2 truncate text-[13px] font-medium">
                      {m.videoId ? (
                        <a
                          href={`https://www.youtube.com/watch?v=${m.videoId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block truncate text-[var(--accent)] underline underline-offset-2"
                        >
                          {m.songTitle} - {m.songArtist}
                        </a>
                      ) : (
                        <span>
                          {m.songTitle} - {m.songArtist}
                        </span>
                      )}
                    </p>
                  )}
                  {(m.audioUrl || m.voice || m.songTitle) && (
                    <div className="mt-1.5 flex flex-nowrap items-center gap-1.5">
                      {(m.audioUrl || m.voice) && (
                        <button
                          type="button"
                          aria-label="멘트 다시 듣기"
                          onClick={() => playMentFromMessage(m)}
                          className="shrink-0 rounded-full bg-[var(--warm-soft)] px-2.5 py-1 text-xs font-medium whitespace-nowrap"
                        >
                          🔊 멘트
                        </button>
                      )}
                      {m.songTitle && (
                        <button
                          type="button"
                          aria-label={`${m.songTitle} 소리만 재생`}
                          onClick={() => playFromMessage(m, false)}
                          className="shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs font-medium whitespace-nowrap"
                        >
                          ▶ 곡 재생
                        </button>
                      )}
                      {m.songTitle && (
                        <button
                          type="button"
                          aria-label={
                            showLyrics &&
                            lyricsTarget?.title === m.songTitle &&
                            lyricsTarget?.artist === (m.songArtist ?? "")
                              ? `${m.songTitle} 가사 숨기기`
                              : `${m.songTitle} 가사 보기`
                          }
                          aria-pressed={
                            showLyrics &&
                            lyricsTarget?.title === m.songTitle &&
                            lyricsTarget?.artist === (m.songArtist ?? "")
                          }
                          onClick={() =>
                            toggleLyricsFor(m.songTitle as string, m.songArtist ?? "")
                          }
                          className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap ${
                            showLyrics &&
                            lyricsTarget?.title === m.songTitle &&
                            lyricsTarget?.artist === (m.songArtist ?? "")
                              ? "bg-[var(--accent)] text-[var(--on-accent)]"
                              : "bg-[var(--surface)]"
                          }`}
                        >
                          📜 가사
                        </button>
                      )}
                      {canSaveSongs && m.songTitle && m.videoId && (
                        <button
                          type="button"
                          aria-label={
                            isSavedSong({
                              title: m.songTitle,
                              artist: m.songArtist ?? "",
                              videoId: m.videoId,
                            })
                              ? `${m.songTitle} 저장 취소`
                              : `${m.songTitle} 이 노래 저장`
                          }
                          aria-pressed={isSavedSong({
                            title: m.songTitle,
                            artist: m.songArtist ?? "",
                            videoId: m.videoId,
                          })}
                          onClick={() =>
                            saveMutation.mutate({
                              title: m.songTitle as string,
                              artist: m.songArtist ?? "",
                              videoId: m.videoId as string,
                            })
                          }
                          className="shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs font-medium whitespace-nowrap"
                        >
                          {isSavedSong({
                            title: m.songTitle,
                            artist: m.songArtist ?? "",
                            videoId: m.videoId,
                          })
                            ? "💾 저장됨"
                            : "💾 저장"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            ),
          )}
        </ul>
      )}
      {(busy || pdReading) && (
        <p className="pb-2 pl-9 text-[13px] text-[var(--dim)]">
          {pdReading ? "PD가 읽고 있어요…" : busy}
        </p>
      )}
    </div>
  );

  // 가사 패널: 가사 버튼을 눌렀을 때만 멘트 피드 자리 위에 뜬다.
  // 피드는 뒤에 그대로 있어 닫으면 보던 자리로 돌아오고, 재생·
  // 멘트 음성은 전혀 건드리지 않는다(눈으로만 보는 표시).
  const lyricsEl = showLyrics ? (
    <section
      aria-label="가사"
      className="absolute inset-0 z-10 flex flex-col bg-[var(--bg)]"
    >
      <div
        className={`flex shrink-0 items-center gap-2 px-4 pt-2 pb-1 ${
          isStudio ? "lg:mx-auto lg:w-full lg:max-w-[760px] lg:px-6" : ""
        }`}
      >
        <p className="min-w-0 flex-1 truncate text-[14px] font-bold">
          📜 {lyricsTitle}
          {lyricsArtist ? (
            <span className="font-medium text-[var(--dim)]">
              {" "}
              - {lyricsArtist}
            </span>
          ) : null}
        </p>
        {lyricsData?.translated ? (
          <span
            className={`shrink-0 rounded-full bg-[var(--warm-soft)] px-2 py-0.5 text-[11px] font-bold ${
              // stop 상태 두 옵션 버튼이 모바일 헤더를 넘치지
              // 않게 번역 배지는 좁은 화면에서만 접는다.
              lyricsFlowStopped ? "max-sm:hidden" : ""
            }`}
          >
            원문 + 한국어 번역
          </span>
        ) : lyricsData?.needsTranslation ? (
          <span
            className={`shrink-0 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)] ${
              lyricsFlowStopped ? "max-sm:hidden" : ""
            }`}
          >
            한국어로 번역 중…
          </span>
        ) : null}
        {lyricsFlowStopped ? (
          <>
            <button
              type="button"
              aria-label="흐르기"
              onClick={resumeLyricsFlow}
              className="shrink-0 rounded-full bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-bold whitespace-nowrap text-[var(--accent)] sm:px-3"
            >
              흐르기
            </button>
            <button
              type="button"
              aria-label="여기부터흐르기"
              onClick={resumeLyricsFlowFromHere}
              className="shrink-0 rounded-full bg-[var(--accent)] px-2.5 py-1 text-xs font-bold whitespace-nowrap text-[var(--on-accent)] sm:px-3"
            >
              여기부터흐르기
            </button>
          </>
        ) : (
          <button
            type="button"
            aria-label="가사 흐르기 멈추기"
            onClick={stopLyricsFlow}
            className="shrink-0 rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-bold whitespace-nowrap"
          >
            ⏸ 흐르기 stop
          </button>
        )}
        <button
          type="button"
          aria-label="가사 닫기"
          onClick={closeLyrics}
          className="shrink-0 rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-bold"
        >
          ✕ 닫기
        </button>
      </div>
      {lyricsData?.found &&
      lyricsIsCurrentSong &&
      firstTimedLyricIdx >= 0 &&
      timing.mismatchSec !== null &&
      (timing.endAligned || timing.mismatchSec > 10) ? (
        <p
          className={`shrink-0 px-4 pb-1 text-[11px] text-[var(--dim)] ${
            isStudio ? "lg:mx-auto lg:w-full lg:max-w-[760px] lg:px-6" : ""
          }`}
        >
          {timing.endAligned
            ? "길이 차이는 곡 끝 기준으로 맞춰 따라가요."
            : timing.unreliable
              ? "길이가 크게 다른 버전의 가사라 싱크 없이 보여줘요."
              : "다른 길이 버전의 가사라 싱크가 조금 어긋날 수 있어요."}
        </p>
      ) : null}
      <div
        ref={lyricsScrollRef}
        onWheel={() => {
          lyricsManualUntilRef.current = Date.now() + 10000;
        }}
        onTouchMove={() => {
          lyricsManualUntilRef.current = Date.now() + 10000;
        }}
        className="relative min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-5 py-3 [overflow-anchor:none]"
      >
        <div className={isStudio ? "lg:mx-auto lg:max-w-[760px]" : ""}>
          {lyricsLoading && !lyricsData ? (
            <p className="py-10 text-center text-[13px] text-[var(--dim)]">
              가사를 불러오는 중…
            </p>
          ) : lyricsData?.error ? (
            <div className="py-10 text-center">
              <p className="text-[13px] text-[var(--dim)]">
                {lyricsData.error}
              </p>
              <button
                type="button"
                aria-label="가사 다시 불러오기"
                onClick={() => {
                  lyricsCacheRef.current.delete(lyricsKey);
                  lyricsDurationAttemptRef.current.delete(lyricsKey);
                  lyricsWarmedRef.current.delete(lyricsKey);
                  setLyricsRetry((v) => v + 1);
                }}
                className="mt-3 rounded-full bg-[var(--accent-soft)] px-4 py-2 text-[13px] font-bold"
              >
                다시 불러오기
              </button>
            </div>
          ) : lyricsData && !lyricsData.found ? (
            <p className="py-10 text-center text-[13px] leading-relaxed text-[var(--dim)]">
              {lyricsData.instrumental
                ? "연주곡이라 가사가 없어요."
                : "이 곡 가사를 찾지 못했어요."}
            </p>
          ) : lyricsData ? (
            <>
              {lyricIntroVisible && lyricIntroRemainingSec > 1 ? (
                <p
                  data-lyric-intro="true"
                  className="flex items-center gap-2 pb-2 text-[12px] font-bold text-[var(--accent)]"
                >
                  <span
                    aria-hidden
                    className="onair-dot inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent)]"
                  />
                  인트로 · 첫 가사까지 {fmt(Math.ceil(lyricIntroRemainingSec))}
                </p>
              ) : null}
              <div>
                {lyricsData.lines.map((line, i) => {
                  if (line.text === "") {
                    return <div key={i} className="h-4" aria-hidden />;
                  }
                  // 외국어 가사는 원문 한 줄 바로 아래에 한국어
                  // 번역 한 줄을 붙여 두 줄씩 교차로 보여준다.
                  // 번역이 원문과 똑같으면 중복이라 숨긴다.
                  const translation =
                    line.translation && line.translation !== line.text
                      ? line.translation
                      : null;
                  const active = i === activeLyricIdx;
                  const preview =
                    lyricIntroVisible && i === firstTimedLyricIdx;
                  return (
                    <div
                      key={i}
                      data-lyric-active={active ? "true" : undefined}
                      data-lyric-preview={preview ? "true" : undefined}
                      className={`-mx-2 rounded-lg px-2 whitespace-pre-wrap ${
                        translation ? "py-1" : ""
                      } ${
                        active
                          ? "bg-[var(--accent-soft)]"
                          : preview
                            ? "bg-[var(--surface-alt)]"
                            : ""
                      }`}
                    >
                      <p
                        className={`text-[15px] ${
                          translation ? "leading-[1.45]" : "leading-[1.95]"
                        } ${
                          active
                            ? "font-bold text-[var(--accent)]"
                            : preview
                              ? "font-medium text-[var(--accent)]"
                              : ""
                        }`}
                      >
                        {line.text}
                      </p>
                      {translation ? (
                        <p
                          className={`mt-0.5 text-[13px] leading-[1.45] ${
                            active || preview
                              ? "font-medium text-[var(--accent)]"
                              : "text-[var(--dim)]"
                          }`}
                        >
                          {translation}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <p className="pt-4 pb-2 text-[11px] text-[var(--dim)]">
                가사 출처 LRCLIB
                {lyricsData.translated
                  ? " · 원문 아래에 한국어 번역을 함께 표시했어요"
                  : ""}
              </p>
            </>
          ) : (
            <p className="py-10 text-center text-[13px] text-[var(--dim)]">
              가사를 불러오는 중…
            </p>
          )}
        </div>
      </div>
    </section>
  ) : null;

  // 채팅 입력
  const chatFormEl = (
    <form
      onSubmit={sendChat}
      className="relative z-10 shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 pt-2 pb-safe"
    >
      <div
        className={`flex items-center gap-2 pb-2 ${
          isStudio ? "lg:mx-auto lg:max-w-[760px]" : ""
        }`}
      >
        <input
          aria-label="PD에게 메시지 보내기"
          value={chatText}
          onChange={(e) => setChatText(e.target.value)}
          onFocus={() => {
            chatFocusedRef.current = true;
            // 키보드가 올라온 뒤 피드 맨 아래가 입력창 위에
            // 보이게 맞춘다. 키보드 애니메이션·inset 적용이
            // 늦는 기기가 있어 600ms에 한 번 더 고정한다(v44).
            const pin = () => {
              const el = scrollRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            };
            window.setTimeout(pin, 350);
            window.setTimeout(pin, 600);
          }}
          onBlur={() => {
            chatFocusedRef.current = false;
          }}
          placeholder="원하는 주제·신청곡, 잡답도 돼요"
          {...FIELDS.sendChat.text}
          className="min-w-0 flex-1 rounded-full bg-[var(--surface)] px-3.5 py-2 text-sm shadow-sm outline-none placeholder:text-[var(--dim)]"
        />
        <button
          type="submit"
          aria-label="메시지 보내기"
          disabled={!chatText.trim()}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-lg font-bold text-[var(--on-accent)] disabled:opacity-40"
        >
          ↑
        </button>
      </div>
    </form>
  );

  const topicPickerEl = showTopicPicker && (
    <div className="fixed inset-0 z-50 flex items-end justify-center px-2 pb-2 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="방송 주제 고르기">
      <button type="button" aria-label="주제 팝업 닫기" className="absolute inset-0 bg-black/40" onClick={() => setShowTopicPicker(false)} />
      <div className="relative max-h-[82dvh] w-full max-w-[560px] overflow-y-auto rounded-3xl bg-[var(--surface)] p-4 shadow-xl">
        <p className="text-[15px] font-bold">🎯 방송 주제 고르기</p>
        <div className="mt-3 grid gap-1.5">
          {TOPIC_SUGGESTIONS.map((s, i) => (
            <button key={s} type="button" onClick={() => selectTopicSuggestion(s)} className="rounded-2xl bg-[var(--surface-alt)] px-3 py-2.5 text-left text-[13px] font-medium">
              {i + 1}. {s}
            </button>
          ))}
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-[var(--dim)]">원하는 주제를 채팅에 직접 말해도 되고, 신청곡·잡답도 돼요.</p>
      </div>
    </div>
  );

  const settingsEl = (
    <>
    {/* 목소리·방송 종류 설정 팝업 (모바일은 하단 시트) */}
    {showSettings && (
      <div
        className="fixed inset-0 z-50 flex items-end justify-center px-2 pb-2 sm:items-center sm:p-4"
        style={
          keyboardInset > 0 ? { paddingBottom: keyboardInset } : undefined
        }
      >
        <button
          type="button"
          aria-label="설정 닫기"
          onClick={closeSettings}
          className="btn-flat absolute inset-0 touch-none bg-black/45"
        />
        <div
          ref={settingsScrollRef}
          role="dialog"
          aria-modal="true"
          aria-label="방송 설정"
          tabIndex={-1}
          className="relative max-h-[82dvh] w-full max-w-[400px] overflow-y-auto overscroll-contain rounded-3xl bg-[var(--surface)] px-5 pb-safe shadow-xl outline-none [overflow-anchor:none] sm:max-h-[min(88dvh,760px)]"
        >
          {/* 제목·닫기·브라우저 열기는 스크롤해도 항상 보이게 고정한다.
              패널이 뒤 UI를 덜 가리도록 폭 400px·높이 캡을 두고
              나머지는 패널 안에서만 스크롤한다. */}
          <div className="sticky top-0 z-10 -mx-5 bg-[var(--surface)] px-5 pt-4 pb-3">
            <div className="flex items-center justify-between">
              <p className="text-[15px] font-bold">
                방송 설정{" "}
                <span className="text-[11px] font-medium text-[var(--dim)]">
                  {APP_VERSION}
                </span>
              </p>
              <button
                type="button"
                aria-label="설정 팝업 닫기"
                onClick={closeSettings}
                className="rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-bold"
              >
                ✕ 닫기
              </button>
            </div>
            <a
              href={RADIO_BROWSER_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="라디오 브라우저로 열기 (블투제어)"
              className="btn-depth mt-3 flex w-full items-center justify-center rounded-full bg-[var(--accent)] px-3 py-2.5 text-[13px] font-bold text-[var(--on-accent)]"
            >
              🌐 라디오 브라우저로 열기 (블투제어)
            </a>
          </div>

          <p className="mt-4 text-[13px] font-bold">🎙️ DJ 목소리</p>
          <div className="mt-2 grid grid-cols-4 gap-1.5">
            {SERVER_VOICES.map((v) => (
              <button
                key={v.id}
                type="button"
                aria-label={`목소리 ${v.label}`}
                aria-pressed={voiceChoice === v.id}
                onClick={() => selectVoice(v.id)}
                className={`rounded-full px-2 py-2 text-[13px] font-medium ${
                  voiceChoice === v.id
                    ? v.gender === "female"
                      ? "bg-pink-500 text-white"
                      : "bg-sky-500 text-white"
                    : v.gender === "female"
                      ? "bg-pink-100 text-pink-900 dark:bg-pink-950 dark:text-pink-100"
                      : "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-100"
                }`}
              >
                {v.label}
              </button>
            ))}
            <button
              type="button"
              aria-label="목소리 끄기"
              aria-pressed={voiceChoice === "off"}
              onClick={() => {
                selectVoice("off");
                stopMentAudio();
              }}
              className={`rounded-full px-2 py-2 text-[13px] font-medium ${
                voiceChoice === "off"
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "bg-[var(--surface-alt)] text-[var(--dim)]"
              }`}
            >
              끄기
            </button>
          </div>
          <button
            type="button"
            aria-label="선택한 목소리 미리듣기"
            onClick={previewVoice}
            disabled={voiceChoice === "off" || previewing}
            className="mt-2 w-full rounded-full bg-[var(--warm-soft)] px-3 py-2 text-[13px] font-bold disabled:opacity-40"
          >
            {previewing
              ? "🔊 듣는 중…"
              : `🔊 ${voiceLabel(voiceChoice)} 목소리 미리듣기`}
          </button>
          {state.data?.mentAudioStats && state.data.mentAudioStats.count > 0 && (
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--dim)]">
              멘트 첫 소리 평균{" "}
              {state.data.mentAudioStats.avgFirstSoundMs === null
                ? "-"
                : `${(state.data.mentAudioStats.avgFirstSoundMs / 1000).toFixed(1)}초`}
              {" · "}청크 간격 평균{" "}
              {state.data.mentAudioStats.avgMaxGapMs === null
                ? "-"
                : `${(state.data.mentAudioStats.avgMaxGapMs / 1000).toFixed(1)}초`}
              {" · "}실패율{" "}
              {state.data.mentAudioStats.failureRate === null
                ? "-"
                : `${Math.round(state.data.mentAudioStats.failureRate * 100)}%`}
              {` (최근 ${state.data.mentAudioStats.count}건)`}
            </p>
          )}

          <p className="mt-5 text-[13px] font-bold">🎵 방송 종류</p>
          <div className="mt-2 grid grid-cols-4 gap-1.5">
            {GENRES.map((g) => (
              <button
                key={g.id}
                type="button"
                aria-label={`장르 ${g.label}`}
                aria-pressed={genre === g.id}
                onClick={() => selectGenre(g.id)}
                className={`rounded-full px-2 py-2 text-[13px] font-medium ${
                  genre === g.id
                    ? "bg-[var(--warm)] text-white"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[var(--dim)]">
            방송 중에 바꾸면 그 종류로 바로 다음 곡이 나와요.
          </p>

          <p className="mt-5 text-[13px] font-bold">🖥️ 화면 구성</p>
          <div className="mt-2 grid grid-cols-2 gap-1.5">
            {LAYOUTS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-label={`화면 구성 ${option.label}`}
                aria-pressed={layout === option.id}
                onClick={() => selectLayout(option.id)}
                className={`rounded-2xl px-3 py-2.5 text-left ${
                  layout === option.id
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                <span className="block text-[13px] font-bold">
                  {option.id === "studio" ? "🖥️ " : "📱 "}
                  {option.label}
                </span>
                <span className="mt-0.5 block text-[11px] leading-snug font-normal opacity-85">
                  {option.desc}
                </span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[var(--dim)]">
            휴대폰에서는 두 구성 모두 한 단으로 보여요. 넓은 화면에서 차이가 나요.
          </p>

          <p className="mt-5 text-[13px] font-bold">🎯 방송 주제</p>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--dim)]">
            {topic
              ? `지금은 「${topic}」 방향으로 계속 가고 있어요. 바꾸거나 해제할 때까지 모든 곡이 이 주제를 따라요.`
              : "채팅으로 방향을 잡아주거나 여기서 직접 정하면, 해제할 때까지 모든 곡이 그 주제를 따라요."}
          </p>
          <form
            className="mt-2 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const next = topicInput.trim();
              if (!next) return;
              applyTopic(next);
              setTopicInput("");
              setNotice(`주제를 「${next}」로 잡았어요. 다음 곡부터 이 방향으로 가요.`);
            }}
          >
            <input
              {...FIELDS.saveCriteria.topic}
              aria-label="방송 주제 직접 정하기"
              autoComplete="off"
              value={topicInput}
              onPointerDown={markSettingsInputIntent}
              onFocus={guardSettingsInputFocus}
              onChange={(e) => setTopicInput(e.target.value)}
              placeholder="예: 비 오는 날 듣는 재즈"
              className="min-w-0 flex-1 rounded-full bg-[var(--surface-alt)] px-3.5 py-2 text-sm outline-none placeholder:text-[var(--dim)]"
            />
            <button
              type="submit"
              aria-label="방송 주제 적용"
              disabled={!topicInput.trim()}
              className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-2 text-[13px] font-bold text-[var(--on-accent)] disabled:opacity-40"
            >
              이 방향으로
            </button>
            {topic && (
              <button
                type="button"
                aria-label="설정에서 방송 주제 해제"
                onClick={() => applyTopic(null)}
                className="shrink-0 rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium text-[var(--dim)]"
              >
                해제
              </button>
            )}
          </form>

          <p className="mt-5 text-[13px] font-bold">🎙️ 멘트 길이</p>
          <div className="mt-2 grid grid-cols-3 gap-1.5">
            {MENT_LENGTHS.map((m) => (
              <button
                key={m.id}
                type="button"
                aria-label={`멘트 길이 ${m.label}`}
                aria-pressed={mentLength === m.id}
                onClick={() => selectMentLength(m.id)}
                className={`rounded-2xl px-2 py-2 text-[13px] font-medium ${
                  mentLength === m.id
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
                }`}
              >
                {m.label}
                <span className="block text-[11px] font-normal opacity-80">{m.desc}</span>
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-[var(--dim)]">
            구간마다 짧은 소개·곡 이야기·일상 관찰처럼 틀이 돌아가요. 다음 멘트부터 적용돼요.
          </p>

          <p className="mt-5 text-[13px] font-bold">🧠 청취자 취향 메모리</p>
          <p className="mt-1 text-[11px] text-[var(--dim)]">
            채팅에서 드러난 취향이 쌓여 선곡에 가끔 반영돼요. 직접 적어둘 수도 있어요.
          </p>
          {tasteNotes.length === 0 ? (
            <p className="mt-2 rounded-2xl bg-[var(--surface-alt)] px-3 py-2 text-[13px] text-[var(--dim)]">
              아직 기억한 취향이 없어요. 채팅으로 좋아하는 곡이나 분위기를 말해보세요.
            </p>
          ) : (
            <ul className="mt-2 space-y-1">
              {tasteNotes.map((t) => (
                <li
                  key={t.id}
                  className="flex items-center gap-2 rounded-2xl bg-[var(--surface-alt)] px-3 py-1.5"
                >
                  <span className="min-w-0 flex-1 text-[13px]">{t.note}</span>
                  <button
                    type="button"
                    aria-label={`취향 메모 지우기: ${t.note}`}
                    onClick={() => deleteTasteMutation.mutate(t.id)}
                    className="shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs text-[var(--dim)]"
                  >
                    지우기
                  </button>
                </li>
              ))}
            </ul>
          )}
          <form
            className="mt-2 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const note = tasteInput.trim();
              if (!note) return;
              addTasteMutation.mutate(note);
            }}
          >
            <input
              aria-label="취향 메모 직접 추가"
              autoComplete="off"
              value={tasteInput}
              onPointerDown={markSettingsInputIntent}
              onFocus={guardSettingsInputFocus}
              onChange={(e) => setTasteInput(e.target.value)}
              placeholder="예: 비 오는 날엔 재즈가 좋아"
              {...FIELDS.addTasteNote.note}
              className="min-w-0 flex-1 rounded-full bg-[var(--surface-alt)] px-3.5 py-2 text-sm outline-none placeholder:text-[var(--dim)]"
            />
            <button
              type="submit"
              aria-label="취향 메모 추가"
              disabled={!tasteInput.trim() || addTasteMutation.isPending}
              className="shrink-0 rounded-full bg-[var(--accent)] px-3.5 py-2 text-[13px] font-bold text-[var(--on-accent)] disabled:opacity-40"
            >
              기억하기
            </button>
          </form>

          <p className="mt-5 text-[13px] font-bold">
            🕘 최근 재생한 곡{recentPlayed.length > 0 ? ` ${recentPlayed.length}곡` : ""}
          </p>
          <p className="mt-1 text-[11px] text-[var(--dim)]">
            최소 최근 50곡 안에서는 같은 곡을 다시 고르지 않아요. 직접 신청한 곡만
            예외예요. 방송 기록을 지워도 이 목록은 남아요.
          </p>
          {recentPlayed.length === 0 ? (
            <p className="mt-2 rounded-2xl bg-[var(--surface-alt)] px-3 py-2 text-[13px] text-[var(--dim)]">
              아직 재생한 곡이 없어요. 방송을 시작하면 여기에 쌓여요.
            </p>
          ) : (
            <>
              <ol className="mt-2 max-h-48 space-y-1 overflow-y-auto overscroll-contain rounded-2xl bg-[var(--surface-alt)] px-3 py-2">
                {recentPlayed.map((s, i) => (
                  <li key={s.id} className="flex items-baseline gap-2 text-[13px]">
                    <span className="w-6 shrink-0 text-right text-[11px] text-[var(--dim)] tabular-nums">
                      {i + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium">{s.title}</span>
                      {s.artist && <span className="text-[var(--dim)]"> - {s.artist}</span>}
                    </span>
                  </li>
                ))}
              </ol>
              <button
                type="button"
                aria-label="최근 재생 목록 비우기"
                disabled={clearPlayedMutation.isPending}
                onClick={() => clearPlayedMutation.mutate()}
                className="mt-2 rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium text-[var(--dim)] disabled:opacity-50"
              >
                최근 재생 목록 비우기
              </button>
            </>
          )}

          <p className="mt-5 text-[13px] font-bold">🔊 볼륨</p>
          <div className="mt-2 space-y-1">
            <label
              onPointerDown={markSettingsInputIntent}
              className="flex items-center gap-2 text-xs font-medium text-[var(--dim)]"
            >
              <span className="w-12 shrink-0">🎙️ 멘트</span>
              <input
                type="range"
                aria-label="멘트 볼륨"
                min={0}
                max={1.5}
                step={0.05}
                value={mentVolume}
                onPointerDown={markSettingsInputIntent}
                onFocus={guardSettingsInputFocus}
                onChange={(e) => setMentVolume(Number(e.target.value))}
                className="min-w-0 flex-1 accent-[var(--accent)]"
              />
              <span className="w-9 shrink-0 text-right tabular-nums">
                {Math.round(mentVolume * 100)}%
              </span>
            </label>
            <label
              onPointerDown={markSettingsInputIntent}
              className="flex items-center gap-2 text-xs font-medium text-[var(--dim)]"
            >
              <span className="w-12 shrink-0">🎵 노래</span>
              <input
                type="range"
                aria-label="노래 볼륨"
                min={0}
                max={1}
                step={0.05}
                value={songVolume}
                onPointerDown={markSettingsInputIntent}
                onFocus={guardSettingsInputFocus}
                onChange={(e) => setSongVolume(Number(e.target.value))}
                className="min-w-0 flex-1 accent-[var(--warm)]"
              />
              <span className="w-9 shrink-0 text-right tabular-nums">
                {Math.round(songVolume * 100)}%
              </span>
            </label>
          </div>

          <p className="mt-5 text-[13px] font-bold">🎧 플레이어</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <button
              type="button"
              aria-label={showVideo ? "소리만 듣기" : "화면 보기"}
              aria-pressed={showVideo}
              onClick={toggleVideoMode}
              className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
            >
              {showVideo ? "🎧 소리만 듣기" : "📺 화면 보기"}
            </button>
            {canSaveSongs && displaySong?.videoId && (
              <button
                type="button"
                aria-label={
                  isSavedSong(displaySong)
                    ? "이 노래 저장 취소"
                    : "이 노래 저장"
                }
                aria-pressed={isSavedSong(displaySong)}
                onClick={() =>
                  saveMutation.mutate({
                    title: displaySong.title,
                    artist: displaySong.artist,
                    videoId: displaySong.videoId as string,
                  })
                }
                className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
              >
                {isSavedSong(displaySong) ? "💾 저장됨" : "💾 이 노래 저장"}
              </button>
            )}
            {canSaveSongs && (
            <button
              type="button"
              aria-label="저장한 곡 목록"
              aria-expanded={showSaved}
              onClick={() => setShowSaved(!showSaved)}
              className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
            >
              📂 저장한 곡 {savedSongs.length > 0 ? savedSongs.length : ""}
            </button>
            )}
          </div>
        {canSaveSongs && showSaved && (
          <div className="mt-2 max-h-48 overflow-y-auto overscroll-contain rounded-2xl bg-[var(--surface-alt)] px-3 py-1.5">
            {savedSongs.length === 0 ? (
              <p className="py-1 text-[13px] text-[var(--dim)]">
                아직 저장한 곡이 없어요. 마음에 드는 곡에서 💾 이 노래 저장을 눌러보세요.
              </p>
            ) : (
              <ul className="space-y-1">
                {savedSongs.map((s) => (
                  <li key={s.id} className="flex items-center gap-2 py-1">
                    <span className="min-w-0 flex-1 truncate text-[13px]">
                      <span className="font-medium">{s.title}</span>
                      <span className="text-[var(--dim)]"> - {s.artist}</span>
                    </span>
                    <button
                      type="button"
                      aria-label={`${s.title} 소리만 재생`}
                      onClick={() => {
                        closeSettings();
                        void playDirectSong(
                          { title: s.title, artist: s.artist, videoId: s.videoId },
                          false,
                        );
                      }}
                      className="rounded-full bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium"
                    >
                      🎧 소리만
                    </button>
                    <a
                      href={`https://www.youtube.com/watch?v=${s.videoId}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`${s.title} YouTube에서 열기`}
                      className="btn-depth rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-xs font-medium"
                    >
                      YouTube
                    </a>
                    <button
                      type="button"
                      aria-label={`${s.title} 저장 취소`}
                      onClick={() =>
                        saveMutation.mutate({
                          title: s.title,
                          artist: s.artist,
                          videoId: s.videoId,
                        })
                      }
                      className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-xs text-[var(--dim)]"
                    >
                      빼기
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

          {messages.length > 0 && (
            <button
              type="button"
              aria-label="방송 기록 지우기"
              onClick={() => {
                clearMutation.mutate();
                closeSettings();
              }}
              className="mt-5 w-full rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium text-[var(--dim)]"
            >
              방송 기록 지우기
            </button>
          )}

          {/* 설정 하단: 배포주소 카드가 초대 광고 바로 위에 한
              단위로 붙는다. 기능 카드 사이에 끼우지 않는다. */}
          <div className="mt-6 rounded-3xl bg-[var(--warm-soft)] px-4 py-4">
            <p className="text-[13px] font-bold">
              📻 새벽 DJ 라디오 설치 주소
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
              친구에게 이 주소를 주고 자기 Muse에게
              &ldquo;설치해줘&rdquo;라고 하면 돼요.
            </p>
            <p className="mt-3 break-all rounded-2xl bg-[var(--surface)] px-3 py-2.5 text-[12px] font-medium leading-relaxed">
              {RADIO_BLUEPRINT_URL}
            </p>
            <div className="mt-2 flex gap-2">
              <a
                href={RADIO_BLUEPRINT_URL}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="새벽 DJ 라디오 설치 주소 새 탭으로 열기"
                className="btn-depth flex min-h-9 flex-1 items-center justify-center rounded-full bg-[var(--surface)] px-3 py-2 text-[12px] font-bold"
              >
                설치 주소 열기 ↗
              </a>
              <button
                type="button"
                aria-label="새벽 DJ 라디오 설치 주소 복사하기"
                onClick={() => void copyBlueprintUrl()}
                className="min-h-9 flex-1 rounded-full bg-[var(--surface)] px-3 py-2 text-[12px] font-bold"
              >
                <span aria-live="polite">
                  {blueprintCopyState === "copied"
                    ? "✓ 복사됐어요"
                    : blueprintCopyState === "failed"
                      ? "복사가 막혔어요"
                      : "주소 복사"}
                </span>
              </button>
            </div>
            {blueprintCopyState === "failed" && (
              <p
                aria-live="polite"
                className="mt-1.5 text-[11px] font-medium text-[var(--dim)]"
              >
                위 주소를 길게 눌러 복사해 주세요.
              </p>
            )}
            <p className="mt-3 text-[11px] font-medium text-[var(--dim)]">
              GitHub 저장소
            </p>
            <a
              href={RADIO_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="새벽 DJ 라디오 GitHub 저장소 새 탭으로 열기"
              className="mt-0.5 block break-all text-[12px] font-medium leading-relaxed text-[var(--accent)] underline underline-offset-2"
            >
              {RADIO_REPO_URL}
            </a>
          </div>

          {/* 설정 최하단: 제작자 초대코드 광고. 코드 카드를
              터치하면 코드만 복사된다. 항상 맨 마지막이다. */}
          <div className="mt-3 rounded-3xl bg-[var(--accent-soft)] px-4 py-4">
            <p className="text-[13px] font-bold">💌 잘 쓰고 계신가요?</p>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--dim)]">
              초대코드 등록하면 10억 토큰을 받을 수 있어요. 가입 후
              48시간 안에 Muse 설정에서 입력해 주세요. 제작자에게도 큰
              힘이 돼요.
            </p>
            <button
              type="button"
              aria-label="초대코드 TGT4YH 복사하기"
              onClick={() => void copyInviteCode()}
              className="mt-3 w-full rounded-2xl bg-[var(--surface)] px-3 py-3"
            >
              <span className="block text-lg font-bold tracking-[0.35em]">
                TGT4YH
              </span>
              <span
                aria-live="polite"
                className="mt-0.5 block text-[11px] font-medium text-[var(--dim)]"
              >
                {inviteCopyState === "copied"
                  ? "✓ 복사됐어요. Muse 설정에 붙여넣어 주세요"
                  : inviteCopyState === "failed"
                    ? "복사가 막혔어요. 코드를 길게 눌러 복사해 주세요"
                    : "터치하면 초대코드가 복사돼요"}
              </span>
            </button>
            <a
              href="https://muse.ai/join"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Muse 가입하기"
              className="btn-depth mt-2 flex w-full items-center justify-center rounded-full bg-[var(--surface)] px-3 py-2 text-[12px] font-bold"
            >
              아직 Muse가 없다면 가입하기 ↗
            </a>
          </div>
          <div className="h-3" />
        </div>
      </div>
    )}
    </>
  );

  // 두 화면 구성 모두 같은 DOM을 쓴다. 클래스만 바뀌어 전환해도
  // 재생 중인 곡·멘트·채팅 스크롤이 끊기지 않는다.
  // - studio: 넓은 화면(lg+)에서 왼쪽 플레이어/스튜디오 패널,
  //   오른쪽 멘트 피드의 2단. 휴대폰에서는 한 단.
  // - mobile: PC에서도 430px 폭으로 가운데 고정, 양옆은 배경.
  return (
    <div
      className={`flex h-dvh flex-col text-[var(--text)] ${
        isStudio ? "bg-[var(--bg)]" : "bg-[var(--surface-alt)]"
      } ${keyboardInset > 0 ? "kb-open" : ""}`}
      style={
        keyboardInset > 0
          ? ({
              paddingBottom: keyboardInset,
              "--kb-inset": `${keyboardInset}px`,
            } as CSSProperties)
          : undefined
      }
    >
      <div
        className={`mx-auto flex min-h-0 w-full flex-1 flex-col bg-[var(--bg)] ${
          isStudio
            ? ""
            : "max-w-[430px] border-x border-[var(--border)] shadow-xl"
        }`}
      >
        {headerEl}
        <div
          className={`mx-auto flex min-h-0 w-full flex-1 flex-col ${
            isStudio
              ? "lg:grid lg:max-w-[1440px] lg:grid-cols-[400px_minmax(0,1fr)]"
              : ""
          }`}
        >
          {/* w-full을 명시하지 않으면 휴대폰에서 이 영역이 내용
              너비만큼만 잡혀 플레이 창이 오른쪽까지 차지 않는다. */}
          <aside className="kb-aside flex min-h-0 w-full shrink-0 flex-col self-stretch lg:min-h-0">
            {controlsEl}
            {playerEl}
            {studioPanelEl}
          </aside>
          <main className="flex min-h-0 flex-1 flex-col">
            {/* 가사 패널은 멘트 피드 자리 위에만 얹힌다. 피드와
                재생은 뒤에서 그대로 이어진다. */}
            <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {chatEl}
              {lyricsEl}
            </div>
            {chatFormEl}
          </main>
        </div>
      </div>
      {topicPickerEl}
      {settingsEl}
    </div>
  );
}
