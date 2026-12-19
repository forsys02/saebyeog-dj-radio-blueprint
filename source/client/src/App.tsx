import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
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
// 멀티기기 싱크: 먼저 듣고 있는 기기(호스트)가 현재 멘트/곡과
// 발사 시각을 서버에 예고하고, 다른 기기는 상단 싱크 버튼으로
// 같은 위치부터 합류한다. 멘트/곡은 틀기 전에 발사 시각을 먼저
// 예고하고 그 시각에 맞춰 시작해, 싱크 기기가 약속 시각에
// 발사하거나 늦으면 그 위치로 점프할 수 있게 한다.
type SyncHost = NonNullable<ApiResponse<typeof api, "syncPoll">["host"]>;
const SYNC_MENT_LEAD_MS = 700;
const SYNC_SONG_LEAD_MS = 600;
// 싱크 기기가 곡 중간에 합류하면 src 로딩·seek·디코딩만큼 소리가
// 늦게 나와 호스트보다 약 0.5초 뒤처진다. 합류 위치를 그만큼
// 앞당겨 시작하고, 시작 뒤 위치를 다시 재서 남은 오차를 당긴다.
const SYNC_JOIN_COMPENSATION_SEC = 0.45;
// 재생 중 seek도 소리가 그 위치로 붙기까지 시간이 걸린다.
// 보정 seek는 목표 위치보다 이만큼 앞을 찍는다.
const SYNC_SEEK_COMPENSATION_SEC = 0.2;

interface SyncSnapshot {
  status: "idle" | "live" | "paused";
  phase: "idle" | "ment" | "song" | "waiting";
  segment: Segment | null;
  pendingSegment: Segment | null;
  phaseStartedAt: number | null;
  pendingStartsAt: number | null;
  durationMs: number | null;
  pausedPositionMs: number | null;
}

// 기기 ID. 기기마다 따로 재생하므로, 선곡 맥락(채팅·구간 타입)을
// 기기별로 가르는 데 쓴다. 최근 재생 목록은 기기 공통이다.
// 새로고침해도 같은 기기로 이어진다.
function makeInstanceId(): string {
  try {
    const saved = localStorage.getItem("radio-device-id");
    if (saved) return saved;
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem("radio-device-id", id);
    return id;
  } catch {
    return `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }
}
function deviceLabel(): string {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ? "휴대폰" : "PC";
}

const SERVER_VOICES = [
  { id: "lily", label: "릴리" },
  { id: "aria", label: "아리아" },
  { id: "melody", label: "멜로디" },
  { id: "miles", label: "마일스" },
  { id: "helio", label: "헬리오" },
  { id: "vincent", label: "빈센트" },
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
  // 전곡 음원 방식: 서버가 다운로드한 전곡 음원(소리만 모드 기본 채널)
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
    month: "long",
    day: "numeric",
    weekday: "long",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// YouTube 임베드 API(postMessage 명령·상태 수신)는 origin 파라미터가
// 부모 오리진과 맞아야 동작한다. 샌드박스 프레임에서는 origin이 "null"이라
// 그대로 넣으면 오히려 API가 막히므로, 실제 http(s) 오리진일 때만 넣는다.
const EMBED_ORIGIN =
  typeof window !== "undefined" && window.location.origin.startsWith("http")
    ? window.location.origin
    : "";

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
  const tasteNotes = state.data?.tasteNotes ?? [];
  // 최근 재생한 곡(최신순 최대 50곡). 이 목록 안의 곡은 선곡에서
  // 다시 고르지 않는다. 직접 신청한 곡만 예외다.
  const recentPlayed = state.data?.recentPlayed ?? [];
  const [tasteInput, setTasteInput] = useState("");
  // 청취자가 잡아준 방송 주제. localStorage는 첫 화면 캐시이고,
  // 실제 기준은 서버에 저장돼 앱을 다시 열어도 이어받는다.
  const [topic, setTopicState] = useState<string | null>(() =>
    localStorage.getItem("radio-topic"),
  );
  const [topicInput, setTopicInput] = useState("");
  useEffect(() => {
    if (topic) localStorage.setItem("radio-topic", topic);
    else localStorage.removeItem("radio-topic");
  }, [topic]);
  const savedIds = new Set(savedSongs.map((s) => s.videoId));
  const [showSaved, setShowSaved] = useState(false);
  // 목소리·방송 종류(장르)는 상단 버튼 하나로 합치고 팝업에서 고른다.
  // 모바일에서 칩 두 줄이 멘트 공간을 잡아먹던 문제 해결.
  const [showSettings, setShowSettings] = useState(false);
  // 가사: 평소에는 보이지 않고, 곡 행 저장 버튼 왼쪽 가사 버튼을
  // 눌렀을 때만 멘트 피드 자리에 눈으로만 표시한다. DJ 멘트 음성으로
  // 읽지 않으며, 재생·싱크 동작은 건드리지 않는다. 새로고침하면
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
  // 곡별 수동 싱크 오프셋(초). 가사 출처 음원과 실제 음원의
  // 인트로 길이가 다를 때 청취자가 ±0.5초씩 맞춰 저장한다.
  const [lyricsOffset, setLyricsOffset] = useState(0);
  // 가사 흐르기 stop: 켜면 자동 스크롤(따라가기)과 현재 줄 강조를
  // 그 자리에 얼리고 직접 스크롤해 볼 수 있다. 곡 재생은 그대로다.
  // 다시 켜면(흐르기 재개) 현재 재생 위치 줄로 복귀해 따라간다.
  const [lyricsFlowStopped, setLyricsFlowStopped] = useState(false);
  // stop 순간의 현재 줄. stop 중에는 강조도 이 줄에 얼려 둬서
  // 스크롤뿐 아니라 강조 이동까지 멈춘 것으로 보이게 한다.
  const [lyricsFrozenIdx, setLyricsFrozenIdx] = useState(-1);
  // 자동 스크롤 이펙트가 재렌더 타이밍과 무관하게 stop을 보게
  // 하는 동기 거울. 토글 순간 바로 갱신된다.
  const lyricsFlowStoppedRef = useRef(false);
  const [embed, setEmbed] = useState<{ id: string; nonce: number; startSec: number } | null>(null);
  const [progress, setProgress] = useState({ cur: 0, dur: 0 });
  const [chatText, setChatText] = useState("");
  // 모바일 키보드 높이. 인앱 WebView에서는 키보드가 올라와도
  // h-dvh가 줄지 않아 입력창이 키보드에 가려 글자가 겹쳤다
  // (2026-12-19 지적). visualViewport로 키보드가 차지한 만큼
  // 화면 아래를 비워 입력창이 키보드 위에 보이게 한다.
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
    const saved = Number(localStorage.getItem("radio-ment-volume"));
    return Number.isFinite(saved) && saved > 0 ? Math.min(1.5, saved) : 1.25;
  });
  const [songVolume, setSongVolume] = useState(() => {
    const saved = Number(localStorage.getItem("radio-song-volume"));
    return Number.isFinite(saved) && saved > 0 ? Math.min(1, saved) : 0.65;
  });
  // 소리 켜기가 자동재생 정책에 막히면 플레이어 위에 탭 버튼을 띄운다.
  const [needSoundTap, setNeedSoundTapState] = useState(false);
  const needSoundTapRef = useRef(false);
  const setNeedSoundTap = useCallback((v: boolean) => {
    needSoundTapRef.current = v;
    setNeedSoundTapState(v);
  }, []);
  // 다음 멘트 프리페치 상태 표시 ("준비 중" | "준비 완료" | "")
  const [nextMentState, setNextMentState] = useState("");
  // 다음곡 추천 준비 중 표시. 준비되는 동안 현재 곡은 계속 재생된다.
  const [nextPreparing, setNextPreparing] = useState(false);
  // 지금 멘트 중인 구간을 피드에 먼저 올린 임시 행. 프리페치 구간은
  // 기록 저장(revealSegment)과 피드 재조회가 끝나기 전에 멘트 재생이
  // 시작돼, 서버가 느리면 소리만 먼저 나가고 글자가 늦게 올라왔다.
  // 멘트 시작 순간 이 행으로 글자를 먼저 보여주고, 실제 기록이
  // 도착하면 같은 텍스트를 보고 걷어낸다.
  const [pendingMent, setPendingMent] = useState<Msg | null>(null);
  // 싱크 감지: 설정에서 켠 기기에서만 다른 기기 방송을 감지해
  // 상단에 작은 싱크 재생 버튼을 띄운다. 기본값은 꺼짐이고,
  // 기기별 설정이라 이 기기에만 저장한다(화면 구성과 같은 방식).
  // 켜지 않은 기기는 호스트 폴링 자체를 하지 않는다.
  const [syncDetect, setSyncDetect] = useState<boolean>(() => {
    try {
      return localStorage.getItem("radio-sync-detect") === "1";
    } catch {
      return false;
    }
  });
  // 싱크: 다른 기기가 방송 중이면 그 예고(syncHost)가 들어와 상단에
  // 싱크 버튼이 생긴다. 없으면 버튼은 공간을 차지하지 않는다.
  // syncFollowing이면 이 기기는 호스트 예고를 따라 재생 중이다.
  const [syncHost, setSyncHost] = useState<SyncHost | null>(null);
  const [syncFollowing, setSyncFollowing] = useState(false);
  const [syncJoining, setSyncJoining] = useState(false);
  const [syncListenerCount, setSyncListenerCount] = useState(0);

  // 방송국이라 자동재생(멘트 뒤 곡 시작)과 연속재생(곡 끝나면 다음
  // 멘트+곡)은 항상 ON이다. 토글 없이 상시 동작한다.
  const [genre, setGenre] = useState<Genre>(() => {
    const saved = localStorage.getItem("radio-genre");
    return GENRES.some((g) => g.id === saved) ? (saved as Genre) : "mix";
  });
  const [mentLength, setMentLength] = useState<MentLength>(() => {
    const saved = localStorage.getItem("radio-ment-length");
    return MENT_LENGTHS.some((m) => m.id === saved) ? (saved as MentLength) : "normal";
  });
  const [layout, setLayout] = useState<LayoutChoice>(() =>
    localStorage.getItem("radio-layout") === "mobile" ? "mobile" : "studio",
  );
  const [voiceChoice, setVoiceChoice] = useState<VoiceChoice>(() => {
    const saved = localStorage.getItem("radio-voice-choice");
    // 옛 저장값 "device"(기기 음성)는 버리고 기본 목소리로 간다.
    if (
      saved === "off" ||
      SERVER_VOICES.some((v) => v.id === saved)
    ) {
      return saved as VoiceChoice;
    }
    return localStorage.getItem("radio-voice") === "off" ? "off" : "lily";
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
  // 다음 멘트 프리페치: 곡 재생 시작과 동시에 준비를 시작해, 곡이
  // 끝나는 시점에 멘트가 바로 이어지게 한다. 준비한 시점의 주제를
  // 함께 들고 있어, 주제가 바뀌면 옛 주제로 준비된 멘트·곡을
  // 꺼내 쓰지 않고 폐기한다.
  const prefetchedRef = useRef<{ segment: Segment; topic: string | null } | null>(
    null,
  );
  // 채팅 답장 대기 중에는 다음 멘트를 준비하지 않는다. 전송 시점에
  // 준비분을 버려도 1초 안전망이 옛 주제로 곧바로 다시 준비해,
  // 새 주제 곡이 끝난 뒤 옛 준비 멘트가 한 번 나갔다.
  const chatPendingRef = useRef(false);
  const prefetchPromiseRef = useRef<Promise<Segment | null> | null>(null);
  // 세대 토큰: 사용자 개입(다음곡/채팅/종료/목소리 변경 등)으로 버려진
  // 프리페치가 뒤늦게 도착해 방송에 끼어드는 것을 막는다.
  const prefetchGenRef = useRef(0);
  const prefetchFailAtRef = useRef(0);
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
  // 이 기기 방송 단계: idle | ment | song | paused | waiting
  const phaseRef = useRef<"idle" | "ment" | "song" | "paused" | "waiting">("idle");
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
  // 직접 곡을 누른 직후에는 다음 멘트 생성을 잠시 미룬다. 생성
  // 요청이 서버에서 오래 걸리는 동안 곡 발사 예고와 싱크 기기
  // 폴링이 뒤로 밀리면, 다른 기기는 한참 동안 마지막 곡만
  // 계속 재생한다. 누른 곡이 먼저 모든 기기에 닿은 뒤 준비한다.
  const directPrefetchNotBeforeRef = useRef(0);
  const directPrefetchTimerRef = useRef<number | null>(null);
  const mentDelayTimerRef = useRef<number | null>(null);
  const pendingSeekRef = useRef(0);
  const localOverrideRef = useRef(false);
  const runSegmentRef = useRef<
    | ((
        segment: Segment,
        opts?: {
          resume?: ResumeState | null;
          mentOffsetSec?: number;
          forceMent?: boolean;
          mentDelaySec?: number;
          songDelaySec?: number;
          syncCompensate?: boolean;
        },
      ) => Promise<void>)
    | null
  >(null);
  // ---- 멀티기기 싱크 상태 ----
  // following: 호스트 예고를 따라 재생 중. host: 내 예고가 서버에
  // 받아들여진 상태(다른 기기가 싱크 버튼으로 합류할 수 있다).
  const followingRef = useRef(false);
  // 싱크 감지 토글의 최신값. 폴링·버튼 표시 판단이 렌더를
  // 기다리지 않고 바로 이 값을 본다.
  const syncDetectRef = useRef(syncDetect);
  const syncHostRef = useRef<SyncHost | null>(null);
  const isSyncHostRef = useRef(false);
  // 서버 시각 - 이 기기 시각. 발사 시각은 서버 epoch 기준이라
  // 이 오프셋으로 이 기기 시각으로 바꿔 예약한다. 기기 시계가
  // 서로 어긋나 있어도 호스트 예고와 싱크 위치 계산이 같은
  // 서버 시각 기준을 쓰게 하는 값이다.
  const serverOffsetRef = useRef(0);
  // 오프셋 추정에 쓴 가장 짧은 왕복 시간. 왕복이 긴 샘플은
  // 네트워크 지터만큼 오프셋이 흔들려 버린다.
  const serverOffsetRttRef = useRef<number | null>(null);
  // 예고 순서. 페이지 재시작 뒤에도 단조 증가하게 시각 기반으로 잡는다.
  const syncSeqRef = useRef(0);
  const syncSnapshotRef = useRef<SyncSnapshot>({
    status: "idle",
    phase: "idle",
    segment: null,
    pendingSegment: null,
    phaseStartedAt: null,
    pendingStartsAt: null,
    durationMs: null,
    pausedPositionMs: null,
  });
  // 호스트가 예고한 다음 멘트(준비 완료분). 곡이 끝나면 폴링을
  // 기다리지 않고 약속대로 바로 발사한다.
  const pendingSyncRef = useRef<{ segment: Segment; startsAt: number | null } | null>(
    null,
  );
  // 이미 적용한 호스트 상태 서명. 같은 상태가 폴링으로 반복 와도
  // 재생을 다시 시작하지 않고 위치 보정만 한다.
  const appliedSyncRef = useRef<string | null>(null);
  const syncApplySeqRef = useRef(0);
  const mentDurationRef = useRef(0);
  const syncPollRef = useRef<(() => Promise<void>) | null>(null);
  const lastSyncPollAtRef = useRef(0);
  const lastSyncHeartbeatAtRef = useRef(0);

  // ---- 싱크 예고 (호스트 쪽) ----
  const serverNowMs = useCallback(
    () => Date.now() + serverOffsetRef.current,
    [],
  );
  // 서버 응답 시각과 왕복 시간으로 기기 시계 오프셋을 추정한다.
  // 서버가 응답을 만든 시각(serverNow)은 왕복 구간의 가운데쯤에
  // 있다고 보고, 왕복이 짧은 샘플만 골라 반영한다. 매 폴링마다
  // 마지막 샘플로 덮으면 지터 한 번에 위치 계산이 수백 ms씩
  // 튀어 싱크가 그만큼 어긋난다.
  const updateServerOffset = useCallback((t0: number, serverNow: number) => {
    const t1 = Date.now();
    const rtt = t1 - t0;
    if (rtt < 0 || rtt > 5000) return;
    const sample = serverNow - (t0 + t1) / 2;
    const bestRtt = serverOffsetRttRef.current;
    if (bestRtt === null || rtt < bestRtt) {
      serverOffsetRef.current = sample;
      serverOffsetRttRef.current = rtt;
      return;
    }
    // 시계가 천천히 흘러도 따라가게 허용 폭을 조금씩 넓힌다.
    serverOffsetRttRef.current = Math.min(bestRtt + 2, 1000);
    if (rtt <= bestRtt + 30) {
      serverOffsetRef.current =
        serverOffsetRef.current * 0.7 + sample * 0.3;
    } else if (Math.abs(sample - serverOffsetRef.current) > 250) {
      // 기기 시계 자체가 바뀐 경우(시간 동기화 등)는 천천히 따라간다.
      serverOffsetRef.current += (sample - serverOffsetRef.current) * 0.5;
      serverOffsetRttRef.current = rtt;
    }
  }, []);
  const syncSegmentKey = useCallback((segment: Segment): string => {
    return (
      segment.segmentKey ||
      `seg-${segment.videoId ?? segment.songTitle}-${segment.ment.slice(0, 16)}`
    );
  }, []);
  const normalizeSyncSegment = useCallback(
    (segment: Segment | null): Segment | null =>
      segment ? { ...segment, segmentKey: syncSegmentKey(segment) } : null,
    [syncSegmentKey],
  );
  // 직접 튼 곡처럼 멘트 구간이 없을 때 곡만으로 예고 페이로드를 만든다.
  const songToSyncSegment = useCallback((song: Song): Segment => {
    const seg = currentSegmentRef.current;
    if (
      seg &&
      seg.songTitle === song.title &&
      (seg.videoId ?? null) === (song.videoId ?? null)
    ) {
      return seg;
    }
    return {
      segmentKey: `song-${song.videoId ?? song.title}`,
      ment: "",
      songTitle: song.title,
      songArtist: song.artist,
      videoId: song.videoId,
      videoTitle: null,
      altVideoIds: song.altVideoIds ?? [],
      audioBlobKey: null,
      audioUrl: null,
      voice: null,
      voiceError: null,
      previewUrl: song.previewUrl ?? null,
      artworkUrl: song.artworkUrl ?? null,
      songAudioBlobKey: null,
      songAudioUrl: song.songAudioUrl ?? null,
      songDownloadFailed: !!song.downloadFailed,
      segmentType: null,
      corner: null,
      genre: null,
      playSong: true,
    };
  }, []);
  // 현재 방송 스냅샷을 서버에 예고한다. 멘트/곡 발사 직전에
  // 발사 시각과 함께 먼저 보내고, 이후 하트비트가 같은 스냅샷을
  // 갱신한다. 싱크를 따라가는 중에는 예고하지 않는다.
  const announceSync = useCallback(
    (partial: Partial<SyncSnapshot>) => {
      if (followingRef.current) return;
      const snap = { ...syncSnapshotRef.current, ...partial };
      // 지금 구간이 예고해 둔 다음 멘트와 같아졌으면 다음 예고는 비운다.
      if (
        snap.segment &&
        snap.pendingSegment &&
        syncSegmentKey(snap.segment) === syncSegmentKey(snap.pendingSegment)
      ) {
        snap.pendingSegment = null;
        snap.pendingStartsAt = null;
      }
      syncSnapshotRef.current = snap;
      if (snap.status === "idle") return;
      const seq = Math.max(Date.now(), syncSeqRef.current + 1);
      syncSeqRef.current = seq;
      const t0 = Date.now();
      void api
        .syncAnnounce({
          deviceId: instanceIdRef.current,
          label: deviceLabelRef.current,
          seq,
          status: snap.status,
          phase: snap.phase,
          segment: normalizeSyncSegment(snap.segment),
          pendingSegment: normalizeSyncSegment(snap.pendingSegment),
          phaseStartedAt: snap.phaseStartedAt,
          pendingStartsAt: snap.pendingStartsAt,
          durationMs: snap.durationMs,
          pausedPositionMs: snap.pausedPositionMs,
        })
        .then((res) => {
          updateServerOffset(t0, res.serverNow);
          isSyncHostRef.current = res.accepted && res.isHost;
        })
        .catch(() => undefined);
    },
    [normalizeSyncSegment, syncSegmentKey, updateServerOffset],
  );
  const announceSyncStop = useCallback(() => {
    syncSnapshotRef.current = {
      status: "idle",
      phase: "idle",
      segment: null,
      pendingSegment: null,
      phaseStartedAt: null,
      pendingStartsAt: null,
      durationMs: null,
      pausedPositionMs: null,
    };
    if (followingRef.current) return;
    isSyncHostRef.current = false;
    const seq = Math.max(Date.now(), syncSeqRef.current + 1);
    syncSeqRef.current = seq;
    void api
      .syncAnnounce({
        deviceId: instanceIdRef.current,
        label: deviceLabelRef.current,
        seq,
        status: "idle",
        phase: "idle",
      })
      .catch(() => undefined);
  }, []);
  // 재생 중 존재 하트비트. 곡 위치를 실측으로 다시 앵커링해
  // 버퍼링·채널 전환으로 생긴 어긋남이 싱크 기기에도 그대로
  // 반영되게 하고, 다음 멘트 예고 발사 시각도 곡 길이가
  // 확정되는 대로 채운다.
  const syncHeartbeat = useCallback(() => {
    lastSyncHeartbeatAtRef.current = Date.now();
    if (!broadcastingRef.current || followingRef.current) return;
    const snap = syncSnapshotRef.current;
    if (snap.status === "idle") return;
    const partial: Partial<SyncSnapshot> = {};
    if (snap.phase === "song" && snap.status === "live") {
      const pos =
        previewModeRef.current && songAudioRef.current
          ? songAudioRef.current.currentTime || 0
          : timeRef.current.cur || 0;
      if (liveRef.current.playing && pos > 0) {
        partial.phaseStartedAt = Math.round(serverNowMs() - pos * 1000);
      }
      if (timeRef.current.dur > 0) {
        partial.durationMs = Math.round(timeRef.current.dur * 1000);
      }
    }
    if (snap.phase === "ment" && mentDurationRef.current > 0) {
      partial.durationMs = Math.round(mentDurationRef.current * 1000);
    }
    const merged = { ...snap, ...partial };
    if (
      merged.pendingSegment &&
      merged.phase === "song" &&
      merged.phaseStartedAt &&
      merged.durationMs
    ) {
      partial.pendingStartsAt = merged.phaseStartedAt + merged.durationMs;
    }
    announceSync(partial);
  }, [announceSync, serverNowMs]);

  // 준비해 둔(또는 준비 중인) 다음 멘트를 버린다. 진행 중인 생성은
  // 세대 토큰이 바뀌어 도착해도 방송에 쓰이지 않는다.
  const discardPrefetch = useCallback(() => {
    prefetchGenRef.current += 1;
    prefetchedRef.current = null;
    prefetchPromiseRef.current = null;
    if (directPrefetchTimerRef.current !== null) {
      window.clearTimeout(directPrefetchTimerRef.current);
      directPrefetchTimerRef.current = null;
    }
    setNextMentState("");
    setBusy((prev) => (prev.startsWith("다음 멘트 준비") ? "" : prev));
    // 예고해 둔 다음 멘트도 함께 거둔다. 버린 멘트가 싱크
    // 기기에서 발사되면 안 된다.
    if (syncSnapshotRef.current.pendingSegment) {
      announceSync({ pendingSegment: null, pendingStartsAt: null });
    }
  }, [announceSync]);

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

  useEffect(() => localStorage.setItem("radio-genre", genre), [genre]);
  useEffect(() => localStorage.setItem("radio-layout", layout), [layout]);
  const mentLengthFirstRef = useRef(true);
  useEffect(() => {
    localStorage.setItem("radio-ment-length", mentLength);
    if (mentLengthFirstRef.current) {
      mentLengthFirstRef.current = false;
      return;
    }
    // 길이가 바뀌면 준비해 둔 다음 멘트는 옛 길이로 쓴 것이라 버린다.
    discardPrefetch();
    cancelNextPrep();
  }, [mentLength, discardPrefetch, cancelNextPrep]);
  useEffect(() => {
    localStorage.setItem("radio-voice-choice", voiceChoice);
    // 목소리가 바뀌면 준비해 둔 멘트 음성이 옛 목소리라 버린다.
    // 곡이 재생 중이면 인터벌 안전망이 새 목소리로 다시 준비한다.
    discardPrefetch();
    cancelNextPrep();
  }, [voiceChoice, discardPrefetch, cancelNextPrep]);

  // 미리듣기 음성은 미리 받아 둔다. 클릭 즉시 재생해야 제한에 안 걸린다.
  useEffect(() => {
    if (voiceChoice === "off") return;
    if (previewCacheRef.current.has(voiceChoice)) return;
    let cancelled = false;
    api
      .previewVoice({ voice: voiceChoice })
      .then(({ audioUrl }) => {
        if (!cancelled && audioUrl) previewCacheRef.current.set(voiceChoice, audioUrl);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [voiceChoice]);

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
    marker: localStorage.getItem("radio-criteria-synced"),
    hasLocal: [
      "radio-topic",
      "radio-genre",
      "radio-voice-choice",
      "radio-ment-length",
    ].some((k) => localStorage.getItem(k) !== null),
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
      localStorage.setItem("radio-criteria-synced", "1");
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

  // 싱크 감지도 기기별이다. 켠 기기에서만 다른 기기 방송을
  // 감지하고, 끄면 호스트 정보를 바로 버려 버튼이 즉시 사라진다.
  // 이미 싱크 재생 중이면 감지를 꺼도 재생은 끊지 않고, 해제 뒤
  // 부터 감지가 멈춘다.
  const selectSyncDetect = (next: boolean) => {
    syncDetectRef.current = next;
    setSyncDetect(next);
    try {
      localStorage.setItem("radio-sync-detect", next ? "1" : "0");
    } catch {
      /* 저장소가 막힌 환경에서는 이번 실행에만 적용된다 */
    }
    if (!next && !followingRef.current) {
      syncHostRef.current = null;
      setSyncHost(null);
      setSyncListenerCount(0);
    }
    if (next) void syncPollRef.current?.();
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
    // 버퍼를 못 찾아 멘트 시작이 늦어지고 기기마다 어긋난다.
    const key = cacheKey || url;
    if (mentBufferCacheRef.current.has(key)) return;
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const pending = fetch(url, { signal: AbortSignal.timeout(12000) })
      .then((res) => {
        if (!res.ok) throw new Error(`audio fetch ${res.status}`);
        return res.arrayBuffer();
      })
      .then((bytes) => ctx.decodeAudioData(bytes))
      .catch(() => null);
    mentBufferCacheRef.current.set(key, pending);
    // 캐시는 최근 몇 개만 유지한다.
    while (mentBufferCacheRef.current.size > 4) {
      const oldest = mentBufferCacheRef.current.keys().next().value;
      if (oldest === undefined) break;
      mentBufferCacheRef.current.delete(oldest);
    }
  }, []);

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

  // 다음 멘트 준비 시작. 곡 재생 시작과 동시에 호출되는 것이 기본이고,
  // 1초 인터벌이 안전망(실패 재시도·일시정지 후 재개)으로
  // 같은 함수를 부른다. 이미 준비됐거나 준비 중이면 아무것도 안 한다.
  const startPrefetch = useCallback(
    (force = false) => {
      if (!broadcastingRef.current) return;
      // 싱크를 따라가는 기기는 다음 멘트를 만들지 않는다.
      // 호스트가 예고한 다음 멘트를 발사한다.
      if (followingRef.current) return;
      if (phaseRef.current !== "song") return;
      if (nextPreparingRef.current) return;
      // 채팅 답장이 주제를 바꿀 수 있어, 답장이 올 때까지는
      // 옛 주제로 다음 멘트를 준비하지 않는다.
      if (chatPendingRef.current) return;
      // 직접 누른 곡의 발사 예고가 싱크 기기에 닿을 때까지는
      // 다음 멘트 생성을 시작하지 않는다. 생성이 서버를 오래
      // 붙잡으면 예고·폴링이 밀려 다른 기기가 마지막 곡만 튼다.
      if (Date.now() < directPrefetchNotBeforeRef.current) return;
      // 선곡 기준 복원이 끝나기 전에는 기본값으로 다음 멘트를
      // 만들지 않는다. 복원이 끝나면 안전망이 다시 시작한다.
      if (!criteriaAdoptedRef.current) {
        void ensureCriteria();
        return;
      }
      if (prefetchedRef.current || prefetchPromiseRef.current) return;
      if (!force && Date.now() - prefetchFailAtRef.current < 8000) return;
      const gen = prefetchGenRef.current;
      const topicAtStart = liveRef.current.topic;
      setNextMentState("준비 중");
      let promise!: Promise<Segment | null>;
      promise = (async (): Promise<Segment | null> => {
        try {
          const avoid: string[] = [];
          const cur = currentSongRef.current;
          if (cur?.title) avoid.push(`${cur.artist} - ${cur.title}`);
          const result = await api.nextSegment({
            instanceId: instanceIdRef.current,
            label: deviceLabelRef.current,
            localTime: localTimeLabel(),
            hour: new Date().getHours(),
            prefetch: true,
            intent: "advance",
            voice: serverVoice(),
            genre: liveRef.current.genre,
            mentLength: liveRef.current.mentLength,
            topic: topicAtStart,
            avoidSongs: avoid,
          });
          const segment = result.segment;
          if (gen !== prefetchGenRef.current || !broadcastingRef.current) {
            return null;
          }
          // 준비하는 동안 주제가 바뀌었으면 옛 주제로 만든
          // 멘트·곡은 폐기한다. 안전망이 새 주제로 다시 준비한다.
          if (topicAtStart !== liveRef.current.topic) {
            setNextMentState("");
            return null;
          }
          // 곡 종료 전환이 같은 구간을 이미 실행 중이면 다음
          // 준비분으로 다시 잡지 않는다(같은 멘트·곡 반복 방지).
          if (
            segment.segmentKey &&
            segment.segmentKey === currentSegmentRef.current?.segmentKey
          ) {
            setNextMentState("");
            return null;
          }
          prefetchedRef.current = { segment, topic: topicAtStart };
          setNextMentState("준비 완료");
          // 다음 멘트 예고: 싱크 기기가 멘트 음성·전곡을 미리
          // 받아 두고 곡 종료 시각에 맞춰 발사할 수 있게 한다.
          const snap = syncSnapshotRef.current;
          announceSync({
            pendingSegment: segment,
            pendingStartsAt:
              snap.phase === "song" && snap.phaseStartedAt && timeRef.current.dur > 0
                ? snap.phaseStartedAt + Math.round(timeRef.current.dur * 1000)
                : null,
          });
          if (segment.audioUrl) preloadMentAudio(segment.audioUrl, segment.audioBlobKey);
          // 서버 다운로드가 실패로 끝났어도 여기서 다시 시도한다.
          // 현재 곡이 흐르는 동안 대체 후보까지 겹쳐 받아 두면
          // 멘트 뒤에 30초 미리듣기로 떨어지지 않는다.
          prepareSongAudio(segment.videoId, segment.songAudioUrl, segment.altVideoIds, {
            retry: true,
          });
          return segment;
        } catch {
          if (gen === prefetchGenRef.current) {
            prefetchFailAtRef.current = Date.now();
            setNextMentState("");
          }
          return null;
        } finally {
          if (prefetchPromiseRef.current === promise) {
            prefetchPromiseRef.current = null;
          }
        }
      })();
      prefetchPromiseRef.current = promise;
    },
    [announceSync, ensureCriteria, preloadMentAudio, prepareSongAudio, serverVoice],
  );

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

  // 오프닝 배경음 시작. 방송 시작 클릭(사용자 제스처) 안에서
  // 불러야 AudioContext가 바로 열린다. 코드 진행(Cmaj9→Am9→
  // Fmaj9→Gadd9)을 천천히 글라이드하는 패드 + 가끔 얹는 높은
  // 음 하나로, 멘트 생성 공백을 빈소리 없이 메운다. 볼륨은 곡
  // 볼륨 설정을 따라 낮게(기본 약 0.06) 유지한다. 반환값은
  // 패드 세대(0이면 시작 못 함).
  const startIntroPad = useCallback((): number => {
    stopIntroPad(0.15);
    const level =
      0.06 * Math.min(1.15, Math.max(0, songVolumeRef.current / 0.65));
    if (level <= 0.001) return 0;
    const ctx = ensureAudioCtx();
    if (!ctx) return 0;
    void ctx.resume().catch(() => undefined);
    const gen = ++introPadGenRef.current;
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(level, now + 1.4);
    master.connect(ctx.destination);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 950;
    filter.Q.value = 0.4;
    filter.connect(master);
    const nodes: OscillatorNode[] = [];
    // 필터를 천천히 흔들어 패드가 정적인 웅웅거림이 되지 않게 한다.
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.08;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 220;
    lfo.connect(lfoGain);
    lfoGain.connect(filter.frequency);
    lfo.start(now);
    nodes.push(lfo);
    const chords: { notes: number[]; sparkle: number }[] = [
      { notes: [130.81, 196.0, 246.94, 329.63], sparkle: 659.25 },
      { notes: [110.0, 164.81, 196.0, 246.94], sparkle: 493.88 },
      { notes: [87.31, 130.81, 164.81, 220.0], sparkle: 440.0 },
      { notes: [98.0, 146.83, 246.94, 293.66], sparkle: 587.33 },
    ];
    const voices: OscillatorNode[] = [];
    for (const freq of chords[0]?.notes ?? []) {
      const sine = ctx.createOscillator();
      sine.type = "sine";
      sine.frequency.value = freq;
      const sineGain = ctx.createGain();
      sineGain.gain.value = 0.22;
      sine.connect(sineGain);
      sineGain.connect(filter);
      sine.start(now);
      voices.push(sine);
      nodes.push(sine);
      // 살짝 디튠한 삼각파를 얹어 따뜻하게 만든다.
      const tri = ctx.createOscillator();
      tri.type = "triangle";
      tri.frequency.value = freq;
      tri.detune.value = 5;
      const triGain = ctx.createGain();
      triGain.gain.value = 0.05;
      tri.connect(triGain);
      triGain.connect(filter);
      tri.start(now);
      voices.push(tri);
      nodes.push(tri);
    }
    const sparkle = (freq: number) => {
      if (introPadRef.current?.gen !== gen) return;
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      const t = ctx.currentTime;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.22, t + 0.25);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 2.8);
      osc.connect(gain);
      gain.connect(master);
      osc.onended = () => {
        try {
          gain.disconnect();
        } catch {
          /* 무시 */
        }
      };
      osc.start(t);
      osc.stop(t + 3);
    };
    let chordIdx = 0;
    const timer = window.setInterval(() => {
      if (introPadRef.current?.gen !== gen) return;
      chordIdx = (chordIdx + 1) % chords.length;
      const chord = chords[chordIdx];
      if (!chord) return;
      const t = ctx.currentTime;
      chord.notes.forEach((freq, i) => {
        for (const voice of [voices[i * 2], voices[i * 2 + 1]]) {
          if (!voice) continue;
          try {
            voice.frequency.cancelScheduledValues(t);
            voice.frequency.setValueAtTime(voice.frequency.value, t);
            voice.frequency.exponentialRampToValueAtTime(freq, t + 2.0);
          } catch {
            /* 무시 */
          }
        }
      });
      sparkle(chord.sparkle);
    }, 4600);
    // 멘트 생성이 오래 걸리거나 실패해도 배경음이 영원히 돌지
    // 않게 상한을 둔다.
    const safety = window.setTimeout(() => {
      stopIntroPad(1.2, 0, gen);
    }, 90000);
    introPadRef.current = { ctx, gain: master, nodes, timer, safety, gen };
    window.setTimeout(() => sparkle(chords[0]?.sparkle ?? 659.25), 900);
    return gen;
  }, [ensureAudioCtx, stopIntroPad]);

  const stopMentAudio = useCallback((opts?: { keepPause?: boolean }) => {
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
    if (mentDelayTimerRef.current) {
      window.clearTimeout(mentDelayTimerRef.current);
      mentDelayTimerRef.current = null;
    }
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
      mentElRef.current.pause();
      mentElRef.current.removeAttribute("src");
    }
    mentResolveRef.current?.();
    mentResolveRef.current = null;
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
    // 멈춰 있던 시간만큼 멘트 시작 기준을 뒤로 밀어 진행바·
    // 싱크 위치가 일시정지 구간을 건너뛰지 않게 한다.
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
    if (
      el &&
      el.paused &&
      el.src &&
      !el.src.startsWith("data:audio/wav") &&
      !el.ended
    ) {
      void el.play().catch(() => undefined);
    }
  }, [setMentPaused]);

  // 지금 멘트 재생 위치(초). 일시정지 중에는 멈춘 순간에 고정된다.
  const mentPositionSec = useCallback((): number => {
    const end = mentPausedRef.current
      ? mentPauseStartedAtRef.current || Date.now()
      : Date.now();
    return Math.max(0, (end - mentPhaseStartRef.current) / 1000);
  }, []);

  // 반환값: ok(재생됨) | blocked(자동재생 정책에 실제로 막힘) |
  // failed(음성 로딩·디코딩 등 다른 실패). 막힘 안내 배지는
  // blocked일 때만 띄운다. 방송 시작 터치로 잠금을 풀어 둔 뒤의
  // 로딩 실패까지 "막혔어요 터치해 주세요"로 알리면, 이미 터치한
  // 청취자에게 엉뚱한 안내가 된다.
  const playMentAudio = useCallback(
    async (
      url: string,
      offsetSec = 0,
      delaySec = 0,
      opts?: {
        cacheKey?: string | null;
        syncCompensate?: boolean;
        // 멘트 구간 재생이면 청취자가 걸어 둔 일시정지를 유지한
        // 채 시작한다(미리듣기·다시 듣기는 일시정지와 무관하다).
        respectPause?: boolean;
      },
    ): Promise<"ok" | "blocked" | "failed"> => {
      stopMentAudio({ keepPause: !!opts?.respectPause });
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
      // 멘트는 항상 지정된 위치(offsetSec, 기본 0 = 처음)부터
      // 재생한다. 음성을 받아 오고 디코딩하는 데 걸린 시간만큼
      // 시작 위치를 앞으로 당기면 멘트 초반이 잘려 나간다.
      // (기기 동기화 시절의 타임라인 보정이었으나, 기기별 독립
      // 재생으로 바뀐 뒤에는 로딩 지연이 그대로 초반 잘림이 된다.
      // 로딩이 늦으면 시작이 늦어질 뿐, 앞부분을 건너뛰지 않는다.)
      // 단, 싱크를 따라가는 기기(syncCompensate)는 호스트 멘트
      // 위치에 붙어야 하므로, 발사 예약 시간을 넘겨 로딩에 쓴
      // 시간만큼 시작 위치를 앞당긴다. 예약 안에 준비가 끝나면
      // 앞당기지 않아 멘트 처음부터 그대로 나온다.
      const calledAt = Date.now();
      const timingNow = (leadInSec = 0) => {
        const elapsed = (Date.now() - calledAt) / 1000;
        const delayLeft = Math.max(0, delaySec - elapsed);
        const overrun = opts?.syncCompensate
          ? Math.max(0, elapsed - delaySec) + (delayLeft > 0 ? 0 : leadInSec)
          : 0;
        return {
          delayLeft,
          offsetNow: offsetSec + overrun,
        };
      };
      // 곡 재생 중 몇 분 쉬던 AudioContext는 잠들어 있을 수 있다.
      // 깨운 직후 바로 첫 샘플을 내보내면 출력 스트림이 붙는
      // 동안 첫 음절이 먹힌다. 시작을 살짝 뒤로 예약해 스트림이
      // 먼저 돌게 한다(멘트 내용은 처음부터 그대로 나온다).
      let leadInSec = 0.06;
      let fallbackOffset: number | null = null;
      try {
        const ctx = ensureAudioCtx();
        if (!ctx) throw new Error("no AudioContext");
        if (ctx.state !== "running" && !mentPausedRef.current) {
          leadInSec = 0.18;
          await Promise.race([
            ctx.resume().catch(() => undefined),
            new Promise((r) => window.setTimeout(r, 1000)),
          ]);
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
        const readyBuffer = buffer;
        // 실제 멘트 길이는 싱크 예고(durationMs)에 실어, 늦게
        // 합류한 기기가 멘트 끝난 뒤 위치까지 계산할 수 있게 한다.
        mentDurationRef.current = readyBuffer.duration;
        const { delayLeft, offsetNow } = timingNow(leadInSec);
        if (offsetNow >= readyBuffer.duration - 0.05) {
          setSpeaking(false);
          mentChannelRef.current = null;
          return "ok";
        }
        await new Promise<void>((resolve, reject) => {
          const src = ctx.createBufferSource();
          src.buffer = readyBuffer;
          const gain = ctx.createGain();
          gain.gain.value = mentVolumeRef.current;
          mentGainRef.current = gain;
          src.connect(gain);
          gain.connect(ctx.destination);
          mentSourceRef.current = src;
          mentChannelRef.current = "webaudio";
          const startCtxTime = ctx.currentTime;
          let done = false;
          let safetyTimer = 0;
          const cleanup = () => {
            if (mentWatchRef.current) {
              window.clearInterval(mentWatchRef.current);
              mentWatchRef.current = null;
            }
            if (safetyTimer) window.clearInterval(safetyTimer);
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
            fallbackOffset =
              offsetNow +
              Math.max(0, ctx.currentTime - startCtxTime - delayLeft - leadInSec);
            reject(new Error("audio context stalled"));
          };
          mentResolveRef.current = finish;
          src.onended = finish;
          src.start(
            ctx.currentTime + delayLeft + leadInSec,
            Math.max(0, offsetNow),
          );
          // 첫 멘트 음성이 실제로 나가는 순간 오프닝 배경음을
          // 접는다. 살짝 먼저 시작해 멘트와 겹쳐 시끄럽지 않게 한다.
          stopIntroPad(0.9, Math.max(0, delayLeft + leadInSec - 0.2));
          // 재생 중 AudioContext가 OS에 의해 멈추면 소리 없이
          // 멘트 단계만 흘러간다. 감시해서 다른 채널로 넘긴다.
          let stalledChecks = 0;
          mentWatchRef.current = window.setInterval(() => {
            // 청취자 일시정지로 suspend한 상태는 멈춤 사고가 아니다.
            if (mentPausedRef.current) {
              stalledChecks = 0;
              return;
            }
            if (ctx.state !== "running") {
              stalledChecks += 1;
              if (stalledChecks >= 3) stall();
            } else {
              stalledChecks = 0;
            }
          }, 250);
          safetyTimer = pauseAwareTimeout(
            (delayLeft + leadInSec) * 1000 +
              Math.max(0, readyBuffer.duration - offsetNow) * 1000 +
              5000,
            finish,
          );
        });
        setSpeaking(false);
        mentChannelRef.current = null;
        return "ok";
      } catch {
        // WebAudio가 안 되면 일반 오디오 요소로 한 번 더 시도한다.
        try {
          const audio = ensureMentAudio();
          audio.muted = false;
          const { delayLeft, offsetNow } = timingNow();
          // <audio> 채널은 seek+play가 소리로 붙기까지 시간이
          // 걸린다. 싱크 중에는 그만큼 앞 위치부터 시작한다.
          const startOffset =
            (fallbackOffset ?? offsetNow) +
            (opts?.syncCompensate && delayLeft <= 0 ? 0.3 : 0);
          mentChannelRef.current = "element";
          const result = await new Promise<"ok" | "blocked" | "failed">(
            (resolve) => {
            let done = false;
            let started = false;
            const finish = (v: "ok" | "blocked" | "failed") => {
              if (done) return;
              done = true;
              mentResolveRef.current = null;
              mentPendingBeginRef.current = null;
              resolve(v);
            };
            mentResolveRef.current = () => finish("ok");
            audio.onended = () => finish("ok");
            // 로딩 오류는 자동재생 막힘이 아니다. 막힘 안내를
            // 띄우지 않고 실패로 구분해 위쪽이 음성을 다시 만든다.
            audio.onerror = () => finish("failed");
            audio.volume = Math.min(1, mentVolumeRef.current);
            audio.src = url;
            const startFallback = () => {
              if (started || done) return;
              started = true;
              if (Number.isFinite(audio.duration) && audio.duration > 0) {
                mentDurationRef.current = audio.duration;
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
                if (done) return;
                mentPendingBeginRef.current = null;
                if (Number.isFinite(audio.duration) && audio.duration > 0) {
                  pauseAwareTimeout(
                    Math.max(0, audio.duration - audio.currentTime) * 1000 +
                      8000,
                    () => finish("ok"),
                  );
                } else {
                  pauseAwareTimeout(75000, () => finish("ok"));
                }
                stopIntroPad(0.7);
                // 방송 시작 터치로 풀어 둔 요소라 보통 바로 재생된다.
                // 잠금 해제 play()와 겹쳐 한 번 거절돼도 짧게 쉬고
                // 한 번 더 시도하고, 그래도 NotAllowedError일 때만
                // 진짜 막힘으로 본다.
                const attemptPlay = (retriesLeft: number) => {
                  audio.play().catch((err: unknown) => {
                    if (done || mentPausedRef.current) return;
                    const name =
                      err instanceof Error ? err.name : "";
                    if (name === "NotAllowedError" && retriesLeft > 0) {
                      window.setTimeout(
                        () => attemptPlay(retriesLeft - 1),
                        350,
                      );
                      return;
                    }
                    finish(
                      name === "NotAllowedError" ? "blocked" : "failed",
                    );
                  });
                };
                attemptPlay(1);
                // play()가 영영 pending이면 멘트 단계가 멈춘다.
                // 시작이 확인 안 되면 실패로 끝내 곡으로 넘어간다.
                // 일시정지 구간은 세지 않는다.
                pauseAwareTimeout(3500, () => {
                  if (!done && audio.paused && !audio.ended) {
                    finish("failed");
                  }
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
            if (delayLeft > 0.03) {
              mentDelayTimerRef.current = window.setTimeout(
                startFallback,
                delayLeft * 1000,
              );
            } else if (audio.readyState >= 1) {
              startFallback();
            } else {
              audio.onloadedmetadata = startFallback;
              window.setTimeout(startFallback, 3000);
            }
          });
          setSpeaking(false);
          mentChannelRef.current = null;
          return result;
        } catch {
          setSpeaking(false);
          mentChannelRef.current = null;
          return "failed";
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
      offsetSec = 0,
      delaySec = 0,
      opts?: {
        cacheKey?: string | null;
        syncCompensate?: boolean;
        respectPause?: boolean;
      },
    ) => {
      const choice = liveRef.current.voiceChoice;
      if (choice === "off") return;
      // 막힘 안내는 자동재생 정책에 실제로 막혔을 때만 띄운다.
      // 방송 시작 터치로 잠금을 풀어 둔 뒤의 로딩 실패는 터치
      // 안내가 아니라 음성을 다시 만들어 재생하는 쪽이 맞다.
      const handleBlocked = async () => {
        setNeedSoundTap(true);
        setNotice("멘트 음성 재생이 막혔어요. 화면을 한 번 눌러주세요.");
        // 소리가 막힌 동안에도 멘트 길이를 예상해 기다렸다가
        // 곡으로 넘어간다. 화면을 누르면 그 위치부터 다시 나온다.
        const waitSec = Math.min(35, Math.max(2, text.length / 7 - offsetSec));
        await new Promise((resolve) =>
          window.setTimeout(resolve, waitSec * 1000),
        );
      };
      if (audioUrl) {
        const result = await playMentAudio(audioUrl, offsetSec, delaySec, opts);
        if (result === "ok") {
          setNeedSoundTap(false);
          return;
        }
        if (result === "blocked") {
          await handleBlocked();
          return;
        }
        // 음성 파일을 못 읽은 경우: 같은 멘트를 다시 만들어
        // 한 번 더 재생한다. 터치 안내는 띄우지 않는다.
        try {
          const made = await api.synthesizeMentAudio({ text, voice: choice });
          if (made.audioUrl) {
            const retry = await playMentAudio(
              made.audioUrl,
              offsetSec,
              0,
              opts,
            );
            if (retry === "ok") {
              setNeedSoundTap(false);
              setNotice("");
              return;
            }
            if (retry === "blocked") {
              await handleBlocked();
              return;
            }
          }
        } catch {
          /* 아래 안내로 넘어간다 */
        }
        setNotice("멘트 음성을 재생하지 못했어요. 곡으로 넘어가요.");
        await new Promise((resolve) => window.setTimeout(resolve, 1500));
        return;
      }
      // 구간 음성이 비어 있으면 기계소리로 대신 읽지 않고,
      // 서버 음성을 그 자리에서 한 번 더 만들어 본다.
      // 긴 멘트 생성이 시간 예산에 걸려 비어 오는 경우가 있었다.
      setNotice("멘트 음성을 다시 만드는 중…");
      try {
        const made = await api.synthesizeMentAudio({
          text,
          voice: choice,
        });
        if (made.audioUrl) {
          setNotice("");
          const result = await playMentAudio(
            made.audioUrl,
            offsetSec,
            delaySec,
            opts,
          );
          if (result === "ok") {
            setNeedSoundTap(false);
            return;
          }
          if (result === "blocked") {
            await handleBlocked();
            return;
          }
          setNotice("멘트 음성을 재생하지 못했어요. 곡으로 넘어가요.");
          await new Promise((resolve) => window.setTimeout(resolve, 1500));
          return;
        }
      } catch {
        /* 아래 안내로 넘어간다 */
      }
      setNotice(
        `${voiceLabel(choice)} 음성을 만들지 못했어요. 멘트 없이 곡으로 넘어가요.`,
      );
      await new Promise((resolve) => window.setTimeout(resolve, 2500));
    },
    [playMentAudio, setNeedSoundTap],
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
        mentOffsetSec: 0,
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
    localStorage.setItem("radio-ment-volume", String(mentVolume));
    if (mentGainRef.current) mentGainRef.current.gain.value = mentVolume;
    if (mentElRef.current) {
      mentElRef.current.volume = Math.min(1, mentVolume);
    }
  }, [mentVolume]);
  useEffect(() => {
    localStorage.setItem("radio-song-volume", String(songVolume));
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
        // 화면이 꺼지면 인터벌 타이머가 늦어진다. 재생 중에는
        // timeupdate가 계속 오므로, 여기서도 싱크 폴링/하트비트를
        // 10초 간격으로 돌려 존재 기록과 전환 추적이 끊기지 않게 한다.
        if (
          followingRef.current &&
          Date.now() - lastSyncPollAtRef.current > 10000
        ) {
          void syncPollRef.current?.();
        } else if (
          broadcastingRef.current &&
          !followingRef.current &&
          Date.now() - lastSyncHeartbeatAtRef.current > 10000
        ) {
          syncHeartbeat();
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
  }, [prepareSongAudio, localSongPositionSec, markDirectSounded, syncHeartbeat]);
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
      delaySec = 0,
    ) => {
      // 곡 소리가 나기 시작하면 오프닝 배경음은 접는다(멘트 없이
      // 곡으로 바로 온 경우 포함). 패드가 없으면 아무 일도 없다.
      stopIntroPad(0.9, Math.max(0, delaySec - 0.2));
      clearWatchdog();
      setEmbed(null);
      loadedIdRef.current = null;
      userPausedRef.current = false;
      previewModeRef.current = true;
      fullSongRef.current = isFull;
      playerStateRef.current = -1;
      timeRef.current = { cur: Math.max(0, startAtSec), dur: 0 };
      setProgress({ cur: Math.max(0, startAtSec), dur: 0 });
      setPlaying(false);
      setNeedSoundTap(false);
      setPlayerLabel("버퍼링 중…");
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
      if (delaySec > 0.03) {
        window.setTimeout(attemptPlay, delaySec * 1000);
      } else {
        attemptPlay();
      }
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
        }, 10000 + Math.max(0, delaySec) * 1000),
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
    (index: number, startAtSec = 0) => {
      const id = candidatesRef.current[index];
      if (!id) return;
      stopIntroPad(0.9);
      loadedIdRef.current = id;
      userPausedRef.current = false;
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
      setPlayerLabel("버퍼링 중…");
      setEmbed({ id, nonce: Date.now(), startSec: Math.floor(Math.max(0, startAtSec)) });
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
        delaySec?: number;
        // 직접 누른 곡의 전곡이 아직 준비 안 됐을 때: 다음 멘트
        // 생성을 곡이 소리 날 때까지 미룬다. 같이 돌리면 서버
        // 자원을 나눠 써 전곡 준비가 더 늦어지고, 곡이 실패하면
        // 준비된 새 멘트가 곧바로 이어져 누른 곡이 무시된다.
        // 소리가 나면 1초 인터벌 안전망이 준비를 시작한다.
        deferPrefetchUntilPlaying?: boolean;
      },
    ) => {
      const startAtSec = Math.max(0, opts?.startAtSec ?? 0);
      const delaySec = Math.max(0, opts?.delaySec ?? 0);
      // 곡 발사 예고: 실제로 소리가 나기 전에 발사 시각을 먼저
      // 기록한다. 싱크 기기는 그 시각에 발사하거나, 늦게 보면
      // 발사 시각 기준 위치로 점프한다. 따라가는 중이면
      // announceSync가 알아서 건너뛴다.
      const announceSongStart = (startSong: Song, atSec: number, delay: number) => {
        announceSync({
          status: "live",
          phase: "song",
          segment: songToSyncSegment(startSong),
          phaseStartedAt: Math.round(serverNowMs() + delay * 1000 - atSec * 1000),
          durationMs: null,
          pausedPositionMs: null,
        });
      };
      setCurrent(song);
      currentSongRef.current = song;
      // 지금 트는 곡이 현재 구간이다. 직접 누른 곡 뒤에도 옛
      // 구간이 남아 있으면 다음 예고가 마지막 곡으로 되돌아간다.
      // 멘트 구간 곡이면 songToSyncSegment가 그 구간을 그대로 준다.
      currentSegmentRef.current = songToSyncSegment(song);
      previewUpgradeDoneRef.current = null;
      setProgress({ cur: startAtSec, dur: 0 });
      setNotice("");
      // 곡 발사 예고를 먼저 보내고 다음 멘트 준비는 그 뒤에 건다.
      // 준비 생성이 먼저 서버를 붙잡으면 예고가 밀려 싱크 기기가
      // 마지막 곡을 계속 재생한다.
      if (!opts?.deferPrefetchUntilPlaying) {
        window.setTimeout(() => startPrefetch(true), 0);
      }
      const token = ++playTokenRef.current;
      if (!forceVideo && !showVideoRef.current) {
        if (song.songAudioUrl) {
          announceSongStart(song, startAtSec, delaySec);
          playSongAudio(
            song,
            playableSongUrl(song.songAudioUrl),
            true,
            startAtSec,
            delaySec,
          );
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
          const waitMs = opts?.fullWaitMs ?? (song.previewUrl ? 15000 : 20000);
          const fallback = () => {
            announceSongStart(song, startAtSec, delaySec);
            if (song.previewUrl && startAtSec < 25) {
              playSongAudio(song, song.previewUrl, false, startAtSec, delaySec);
            } else {
              candidatesRef.current = [videoId, ...(song.altVideoIds ?? [])];
              loadCandidate(0, startAtSec);
            }
          };
          // 전곡이 늦게 준비되면 폴백 채널을 먼저 틀고, 전곡이
          // 도착하면 그 위치로 갈아탄다.
          const switchWhenReady = () => {
            if (!prep) return;
            void prep.then((audioUrl) => {
              if (!audioUrl || token !== playTokenRef.current) return;
              if (fullSongRef.current && previewModeRef.current) return;
              const ready = { ...song, songAudioUrl: audioUrl };
              currentSongRef.current = ready;
              setCurrent(ready);
              setNotice("");
              const atSec = Math.max(0, localSongPositionSec());
              announceSongStart(ready, atSec, 0);
              playSongAudio(ready, playableSongUrl(audioUrl), true, atSec);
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
          // 전곡을 받는 동안은 대기 예고. 싱크 기기도 같은 곡을
          // 준비하며 기다리고, 발사 예고가 오면 같이 시작한다.
          announceSync({
            status: "live",
            phase: "waiting",
            segment: songToSyncSegment(song),
            phaseStartedAt: null,
            pausedPositionMs: null,
          });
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
              announceSongStart(ready, startAtSec, delaySec);
              playSongAudio(
                ready,
                playableSongUrl(audioUrl),
                true,
                startAtSec,
                delaySec,
              );
            } else {
              fallback();
              switchWhenReady();
            }
          })();
          return;
        }
        if (song.previewUrl && startAtSec < 25) {
          announceSongStart(song, startAtSec, delaySec);
          playSongAudio(song, song.previewUrl, false, startAtSec, delaySec);
          return;
        }
      }
      if (!song.videoId) {
        if (song.previewUrl) {
          announceSongStart(song, startAtSec, delaySec);
          playSongAudio(song, song.previewUrl, false, startAtSec, delaySec);
          return;
        }
        setPlaying(false);
        setPlayerLabel("재생 링크 없음");
        setNotice(`「${song.title}」 재생 링크를 찾지 못했어요. 다음곡 추천을 눌러보세요.`);
        return;
      }
      candidatesRef.current = [song.videoId, ...(song.altVideoIds ?? [])];
      announceSongStart(song, startAtSec, 0);
      loadCandidate(0, startAtSec);
    },
    [
      announceSync,
      loadCandidate,
      playSongAudio,
      playableSongUrl,
      prepareSongAudio,
      sendCommand,
      serverNowMs,
      songToSyncSegment,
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

  // 구간 하나를 실행한다: 멘트 -> 곡. 호스트면 멘트 발사 시각을
  // 먼저 예고하고 그 시각에 맞춰 시작한다. 싱크를 따라가는
  // 기기도 같은 구간을 예고된 위치/시각으로 실행한다.
  const runSegment = useCallback(
    async (
      segment: Segment,
      opts?: {
        resume?: ResumeState | null;
        mentOffsetSec?: number;
        // 기록 멘트를 직접 눌러 방송을 여는 경우. 목소리를 꺼 둔
        // 상태여도 누른 멘트 자체는 들려준다.
        forceMent?: boolean;
        mentDelaySec?: number;
        songDelaySec?: number;
        // 싱크를 따라가는 기기면 멘트 로딩 지연만큼 시작 위치를
        // 앞당겨 호스트 멘트 위치에 붙는다.
        syncCompensate?: boolean;
      },
    ) => {
      const run = ++mentRunRef.current;
      const syncCompensate = opts?.syncCompensate ?? followingRef.current;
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
        createdAt: new Date().toISOString(),
      });
      const mentOffsetSec = Math.max(0, opts?.mentOffsetSec ?? 0);
      // 멘트 발사 예고: 소리가 나가기 전에 발사 시각을 먼저
      // 기록하고 그 시각에 맞춰 시작한다. 싱크 기기는 약속
      // 시각에 발사하거나, 늦게 보면 그 위치로 점프한다.
      const mentDelaySec = Math.max(
        0,
        opts?.mentDelaySec ?? SYNC_MENT_LEAD_MS / 1000,
      );
      mentDurationRef.current = 0;
      announceSync({
        status: "live",
        phase: "ment",
        segment,
        phaseStartedAt: Math.round(
          serverNowMs() + mentDelaySec * 1000 - mentOffsetSec * 1000,
        ),
        durationMs: Math.round(
          Math.min(75, Math.max(4, segment.ment.length / 6 + 1.5)) * 1000,
        ),
        pausedPositionMs: null,
      });
      mentPhaseStartRef.current =
        Date.now() + mentDelaySec * 1000 - mentOffsetSec * 1000;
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
      }
      setPlayerLabel("멘트 중");
      setProgress({
        cur: mentOffsetSec,
        dur: Math.min(75, Math.max(4, segment.ment.length / 6 + 1.5)),
      });
      if (liveRef.current.voiceChoice === "off" && !opts?.forceMent) {
        await new Promise((resolve) =>
          window.setTimeout(resolve, 500 + mentDelaySec * 1000),
        );
      } else if (opts?.forceMent && segment.audioUrl) {
        const result = await playMentAudio(
          segment.audioUrl,
          mentOffsetSec,
          mentDelaySec,
          { cacheKey: segment.audioBlobKey, syncCompensate, respectPause: true },
        );
        if (result === "blocked") {
          setNeedSoundTap(true);
          setNotice("멘트 음성 재생이 막혔어요. 화면을 한 번 눌러주세요.");
        } else if (result !== "ok") {
          setNotice("멘트 음성을 재생하지 못했어요. 곡으로 넘어가요.");
        }
      } else {
        await speak(
          segment.ment,
          segment.audioUrl,
          segment.voiceError,
          mentOffsetSec,
          mentDelaySec,
          { cacheKey: segment.audioBlobKey, syncCompensate, respectPause: true },
        );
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
      // 곡 발사도 예고 시각에 맞춘다. 호스트는 playSong이 발사
      // 시각을 예고하고, 싱크 기기는 멘트 종료에 같은 지연을
      // 더해 같은 시각에 곡을 시작한다.
      const songDelaySec = Math.max(
        0,
        opts?.songDelaySec ?? SYNC_SONG_LEAD_MS / 1000,
      );
      if (segment.playSong && segment.songTitle) {
        phaseRef.current = "song";
        userPausedRef.current = false;
        if (followingRef.current) {
          appliedSyncRef.current = `live|song|${syncSegmentKey(segment)}`;
        }
        playSong(segmentToSong(segment), false, {
          fullWaitMs: segment.songAudioUrl ? 0 : 10000,
          delaySec: songDelaySec,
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
          delaySec: songDelaySec,
        });
      } else {
        phaseRef.current = "idle";
        setPlayerLabel("대기 중");
        announceSync({
          status: "live",
          phase: "waiting",
          segment,
          phaseStartedAt: null,
          pausedPositionMs: null,
        });
      }
    },
    [
      announceSync,
      playMentAudio,
      playSong,
      preloadMentAudio,
      prepareSongAudio,
      segmentToSong,
      sendCommand,
      serverNowMs,
      setMentPaused,
      setNeedSoundTap,
      speak,
      stopPreview,
      syncSegmentKey,
    ],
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
      // 채팅 답장 대기 중에 곡이 끝나면, 옛 주제로 다음 구간을
      // 만들지 않고 답장이 올 때까지 기다린다. 답장 구간이
      // 실행되면 이 자동 전환은 세대 토큰으로 무효가 되고,
      // 답장이 곡 없이 끝나거나 실패하면 그때 이어서 만든다.
      if (intent === "advance" && chatPendingRef.current) {
        setBusy("DJ가 다음 곡을 고르는 중…");
        announceSync({
          status: "live",
          phase: "waiting",
          segment: currentSegmentRef.current,
          phaseStartedAt: null,
          pausedPositionMs: null,
        });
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
      if (!hint && !prefetchedRef.current && prefetchPromiseRef.current) {
        setBusy("DJ가 다음 곡을 고르는 중…");
        await Promise.race([
          prefetchPromiseRef.current.catch(() => null),
          new Promise((resolve) => window.setTimeout(resolve, 90000)),
        ]);
        if (myFetch !== fetchSeqRef.current || !broadcastingRef.current) {
          return;
        }
        setBusy("");
      }
      // 미리 준비해 둔 다음 멘트가 있으면 곡 종료 즉시 이어진다.
      // 단, 옛 주제로 준비된 멘트·곡은 폐기하고 새로 만든다.
      const readyEntry = !hint ? prefetchedRef.current : null;
      if (readyEntry && readyEntry.topic === liveRef.current.topic) {
        prefetchedRef.current = null;
        setNextMentState("");
        revealWithRetry(readyEntry.segment);
        setNotice("");
        await runSegment(readyEntry.segment);
        return;
      }
      if (readyEntry) {
        prefetchedRef.current = null;
        setNextMentState("");
      }
      setBusy(intent === "start" ? "DJ가 방송을 여는 중…" : "DJ가 다음 곡을 고르는 중…");
      // 생성 중 예고. 다른 기기는 싱크 버튼으로 합류해 멘트
      // 발사 예고를 기다릴 수 있다. 다음곡 준비 중에는 지금
      // 곡이 계속 흐르므로 구간은 현재 구간 그대로 둔다.
      announceSync({
        status: "live",
        phase: intent === "next" && phaseRef.current === "song" ? "song" : "waiting",
        segment: currentSegmentRef.current,
        phaseStartedAt:
          intent === "next" && phaseRef.current === "song"
            ? syncSnapshotRef.current.phaseStartedAt
            : null,
        pausedPositionMs: null,
      });
      try {
        // 생성하는 동안 주제가 바뀌면(설정에서 직접 변경 등) 옛
        // 주제로 만든 구간은 버리고 새 주제로 다시 만든다.
        for (let attempt = 0; attempt < 4; attempt++) {
          const topicAtStart = liveRef.current.topic;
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
          if (topicAtStart !== liveRef.current.topic) {
            if (attempt < 3) continue;
            // 주제가 계속 바뀌는 중이면 옛 구간을 틀지 않는다.
            // 자동 전환이면 새 주제로 한 번 더 시도한다.
            if (intent === "advance") {
              void fetchAndRunRef.current("advance");
            } else {
              setNotice("주제가 바뀌어 다음 곡을 다시 골라주세요.");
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
            announceSyncStop();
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
    [announceSync, announceSyncStop, revealWithRetry, runSegment, serverVoice],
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
      phaseRef.current = "idle";
      setPlayerLabel("대기 중");
      return;
    }
    if (phaseRef.current === "song") {
      if (followingRef.current) {
        // 싱크 기기는 다음 멘트를 만들지 않는다. 호스트가 예고한
        // 다음 멘트가 있으면 약속대로 바로 발사하고, 없으면
        // 발사 예고를 기다린다(폴링이 곧 가져온다).
        const pending = pendingSyncRef.current;
        if (pending) {
          pendingSyncRef.current = null;
          appliedSyncRef.current = `live|ment|${syncSegmentKey(pending.segment)}`;
          setPlayerLabel("멘트 중");
          // 멘트 발사 시각은 호스트 곡 종료 예정 시각(pendingStartsAt)
          // + 멘트 리드다. 이 기기 곡이 늦게 끝났으면 그만큼 대기를
          // 줄여 호스트 멘트 시작에 맞춘다. 고정 대기를 쓰면 곡에서
          // 생긴 지연이 멘트·다음 곡까지 그대로 이어진다.
          const mentDelaySec = pending.startsAt
            ? Math.min(
                3,
                Math.max(
                  0,
                  (pending.startsAt + SYNC_MENT_LEAD_MS - serverNowMs()) /
                    1000,
                ),
              )
            : Math.max(
                0,
                SYNC_MENT_LEAD_MS / 1000 - SYNC_JOIN_COMPENSATION_SEC,
              );
          void runSegmentRef.current?.(pending.segment, {
            mentDelaySec,
            songDelaySec: SYNC_SONG_LEAD_MS / 1000,
            forceMent: !!pending.segment.audioUrl,
            syncCompensate: true,
          }).catch(() => undefined);
        } else {
          phaseRef.current = "waiting";
          setPlayerLabel("다음 멘트 대기 중…");
          void syncPollRef.current?.();
        }
        return;
      }
      if (retryDirectSong()) return;
      directPlayRef.current = null;
      setPlayerLabel("곡 종료");
      void fetchAndRunRef.current("advance");
    }
  }, [clearWatchdog, retryDirectSong, serverNowMs, setNeedSoundTap, syncSegmentKey]);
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
      if (followingRef.current) {
        // 싱크 중에는 다음 곡을 만들지 않고 호스트 예고를 기다린다.
        phaseRef.current = "waiting";
        setPlayerLabel("다음 멘트 대기 중…");
        void syncPollRef.current?.();
        return;
      }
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

  // ---------- 스크롤 ----------
  // 기록이 100개 상한에 닿으면 messages.length가 그대로라, 마지막
  // 메시지 id와 임시 멘트까지 봐야 새 멘트가 올라올 때 따라 내려간다.
  const lastMessageId = messages[messages.length - 1]?.id ?? 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, lastMessageId, pendingMent?.id, busy, layout]);

  // ---------- 컨트롤 ----------
  // 싱크 해제(상태만). 재생을 멈출지는 호출 쪽이 정한다.
  const leaveSyncState = () => {
    followingRef.current = false;
    setSyncFollowing(false);
    appliedSyncRef.current = null;
    pendingSyncRef.current = null;
    syncApplySeqRef.current += 1;
  };
  // 이 기기에서 직접 조작(다음곡·채팅·직접 재생·일시정지 등)하면
  // 싱크에서 빠져나와 이 기기 방송으로 진행한다. 호스트 방송은
  // 그대로 계속된다.
  const leaveSyncForLocalAction = () => {
    if (!followingRef.current) return;
    leaveSyncState();
    // 해제 직후 호스트 기록을 다시 확인한다. 이 기기 방송이
    // 켜져 있는 동안은 싱크 버튼이 숨고, 방송을 종료하면
    // 감지 설정이 켜진 기기에서 버튼이 다시 생긴다.
    void syncPollRef.current?.();
  };
  // 미리듣기·멘트 다시 듣기처럼 곡을 잠시 멈췄다 이어 트는 경우,
  // 발사 시각 앵커를 실제 위치로 다시 예고한다.
  const announceResumeAnchor = () => {
    if (!broadcastingRef.current || followingRef.current) return;
    if (phaseRef.current !== "song") return;
    announceSync({
      status: "live",
      phase: "song",
      segment: currentSongRef.current
        ? songToSyncSegment(currentSongRef.current)
        : currentSegmentRef.current,
      phaseStartedAt: Math.round(serverNowMs() - localSongPositionSec() * 1000),
      pausedPositionMs: null,
    });
  };

  const startBroadcast = async () => {
    // 연속 클릭 방지: 기준 복원을 기다리기 전에 방송 중으로 잡아
    // 버튼을 종료로 바꾸고, 두 번째 시작은 무시한다.
    if (broadcastingRef.current) return;
    unlockAudio();
    // 첫 멘트 음성이 나오기 전 공백을 빈소리로 두지 않는다.
    // 클릭 제스처 안에서 부드러운 배경음을 먼저 깔고, 멘트
    // 시작 순간 페이드아웃한다(playMentAudio).
    const padGen = startIntroPad();
    if (padGen) setPlayerLabel("오프닝 배경음 중");
    directPlayRef.current = null;
    const token = ++intentSeqRef.current;
    broadcastingRef.current = true;
    setBroadcasting(true);
    liveRef.current.broadcasting = true;
    setNotice("");
    setBusy("DJ가 방송을 여는 중…");
    discardPrefetch();
    cancelNextPrep();
    // 방송을 여는 순간부터 존재를 예고한다. 다른 기기에 싱크
    // 버튼이 생기고, 멘트 발사 예고를 기다려 합류할 수 있다.
    announceSync({
      status: "live",
      phase: "waiting",
      segment: null,
      pendingSegment: null,
      pendingStartsAt: null,
      phaseStartedAt: null,
      durationMs: null,
      pausedPositionMs: null,
    });
    await ensureCriteria();
    // 기다리는 동안 종료했거나 다시 시작했으면 이 시작은 무효다.
    if (token !== intentSeqRef.current || !broadcastingRef.current) return;
    await fetchAndRun("start");
    // 멘트/곡이 시작됐으면 이미 접힌 뒤라 아무 일도 없고,
    // 생성이 실패했으면 배경음만 남지 않게 여기서 접는다.
    if (padGen) stopIntroPad(0.9, 0, padGen);
  };

  const stopLocalBroadcast = () => {
    // 진행 중이던 멘트 생성·채팅 답장 큐를 전부 무효로 한다.
    // 뒤늦게 도착한 구간이 방송을 되살리거나 끼어들지 않는다.
    intentSeqRef.current += 1;
    fetchSeqRef.current += 1;
    directPlayRef.current = null;
    broadcastingRef.current = false;
    setBroadcasting(false);
    liveRef.current.broadcasting = false;
    phaseRef.current = "idle";
    playTokenRef.current += 1;
    mentRunRef.current += 1;
    discardPrefetch();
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
    if (followingRef.current) {
      // 싱크 중 종료는 이 기기만 빠진다. 호스트 방송은 계속되고
      // 싱크 버튼이 다시 생겨 언제든 재합류할 수 있다.
      leaveSyncState();
      stopLocalBroadcast();
      setNotice("싱크를 해제했어요. 다른 기기 방송은 계속돼요.");
      // 호스트 재생 기록을 다시 확인해 싱크 버튼을 바로 되살린다.
      void syncPollRef.current?.();
      return;
    }
    // 종료를 예고해 다른 기기 싱크 버튼이 바로 사라지게 한다.
    announceSyncStop();
    stopLocalBroadcast();
    // 다른 기기가 방송 중이면 싱크 버튼이 다시 생기게 확인한다.
    void syncPollRef.current?.();
  };

  // 다음곡: 준비된 멘트가 있으면 바로, 없으면 현재 곡이 흐르는
  // 동안 다음 멘트를 만들어 준비되는 순간 이 기기만 전환한다.
  const nextSong = async (genreOverride?: Genre) => {
    unlockAudio();
    leaveSyncForLocalAction();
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
    unlockAudio();
    leaveSyncForLocalAction();
    // 누른 순간이 최신 조작이다. 연달아 다른 곡 버튼을 누르면
    // 마지막에 누른 곡만 남고, 먼저 누른 곡의 늦은 처리가
    // 그 곡을 덮지 않는다.
    const token = ++intentSeqRef.current;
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
    currentSegmentRef.current = songToSyncSegment(song);
    // 곡 발사 예고를 다음 멘트 생성보다 먼저 보낸다. 생성이
    // 서버를 오래 붙잡으면 예고와 싱크 폴링이 밀려, 다른
    // 기기는 누른 곡으로 바뀌지 않고 마지막 곡만 계속 튼다.
    announceSync({
      status: "live",
      phase: "song",
      segment: currentSegmentRef.current,
      pendingSegment: null,
      pendingStartsAt: null,
      phaseStartedAt: Math.round(serverNowMs() + SYNC_SONG_LEAD_MS),
      durationMs: null,
      pausedPositionMs: null,
    });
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
    // 다음 멘트 준비는 예고가 싱크 기기에 닿을 시간을 준 뒤에
    // 시작한다. 그전까지는 안전망 인터벌도 준비를 걸지 않는다.
    directPrefetchNotBeforeRef.current = Date.now() + 6000;
    if (directPrefetchTimerRef.current !== null) {
      window.clearTimeout(directPrefetchTimerRef.current);
    }
    directPrefetchTimerRef.current = window.setTimeout(() => {
      directPrefetchTimerRef.current = null;
      if (token !== intentSeqRef.current) return;
      if (!broadcastingRef.current || phaseRef.current !== "song") return;
      startPrefetch(true);
    }, 6000);
    playSong(song, withVideo, {
      fullWaitMs: song.songAudioUrl ? 0 : 15000,
      // 발사 시각을 예고하고 그 시각에 맞춰 시작한다.
      delaySec: SYNC_SONG_LEAD_MS / 1000,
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

  // 가사 버튼을 켠 동안에만 지금 곡 가사를 가져온다. 곡이 바뀌면
  // 새 곡 가사로 따라가고, 끄면 가져오지도 보여주지도 않는다.
  const lyricsTitle = lyricsTarget?.title ?? displaySong?.title ?? "";
  const lyricsArtist = lyricsTarget?.artist ?? displaySong?.artist ?? "";
  const lyricsIsCurrentSong =
    !!displaySong &&
    displaySong.title === lyricsTitle &&
    displaySong.artist === lyricsArtist;
  const lyricsKey = lyricsTitle ? `${lyricsArtist}|${lyricsTitle}` : "";
  useEffect(() => {
    if (!showLyrics || !lyricsKey) return;
    const cached = lyricsCacheRef.current.get(lyricsKey);
    if (cached && !cached.error) {
      setLyrics({ key: lyricsKey, data: cached });
      setLyricsLoading(false);
      return;
    }
    let cancelled = false;
    setLyricsLoading(true);
    const durationSec =
      lyricsIsCurrentSong && timeRef.current.dur > 0
        ? Math.round(timeRef.current.dur)
        : null;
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
          if (!data.error) lyricsCacheRef.current.set(lyricsKey, data);
          return;
        }
        const ko = await api
          .getLyrics({ title: lyricsTitle, artist: lyricsArtist, durationSec, translate: true })
          .catch(() => null);
        if (cancelled || !ko || ko.error) return;
        lyricsCacheRef.current.set(lyricsKey, ko);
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
  }, [showLyrics, lyricsKey, lyricsTitle, lyricsArtist, lyricsRetry, lyricsIsCurrentSong]);

  useEffect(() => {
    if (!playing || !displaySong?.title) return;
    const key = `${displaySong.artist}|${displaySong.title}`;
    if (lyricsCacheRef.current.has(key) || lyricsWarmedRef.current.has(key)) {
      return;
    }
    lyricsWarmedRef.current.add(key);
    const title = displaySong.title;
    const artist = displaySong.artist;
    const t = window.setTimeout(() => {
      api
        .getLyrics({
          title,
          artist,
          durationSec:
            timeRef.current.dur > 0 ? Math.round(timeRef.current.dur) : null,
          translate: true,
        })
        .then((data) => {
          if (!data.error) lyricsCacheRef.current.set(key, data);
        })
        .catch(() => undefined);
    }, 3000);
    return () => window.clearTimeout(t);
    // displaySong 객체는 렌더마다 새로 생길 수 있어 곡 키로만 본다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, displaySong?.title, displaySong?.artist]);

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

  // 곡이 바뀌면 그 곡에 맞춰 둔 오프셋을 불러온다.
  useEffect(() => {
    if (!lyricsKey) {
      setLyricsOffset(0);
      return;
    }
    const saved = Number(
      localStorage.getItem(`radio-lyrics-offset:${lyricsKey}`),
    );
    setLyricsOffset(Number.isFinite(saved) ? saved : 0);
  }, [lyricsKey]);
  const adjustLyricsOffset = (delta: number) => {
    setLyricsOffset((prev) => {
      const next = Math.round((prev + delta) * 10) / 10;
      if (lyricsKey) {
        if (next === 0) {
          localStorage.removeItem(`radio-lyrics-offset:${lyricsKey}`);
        } else {
          localStorage.setItem(
            `radio-lyrics-offset:${lyricsKey}`,
            String(next),
          );
        }
      }
      return next;
    });
  };

  // 싱크 가사면 지금 부르는 줄을 표시하고, 재생 중에는 그 줄이
  // 보이게 가사 영역 안에서만 스크롤한다(페이지·재생은 그대로).
  // 가사 출처 음원과 실제 재생 음원의 길이가 다르면(공식 MV
  // 인트로 등) 줄 시각을 길이 비율로 보정하고, 수동 오프셋을
  // 그 위에 더한다.
  const lyricsData =
    lyrics && lyrics.key === lyricsKey ? lyrics.data : null;
  const lyricsHasSync =
    !!lyricsData?.found && lyricsData.lines.some((l) => l.t !== null);
  const actualDur = progress.dur;
  const sourceDur = lyricsData?.sourceDurationSec ?? null;
  const lyricTimeScale =
    actualDur > 60 &&
    sourceDur &&
    sourceDur > 60 &&
    Math.abs(actualDur - sourceDur) > 2 &&
    actualDur / sourceDur >= 0.92 &&
    actualDur / sourceDur <= 1.08
      ? actualDur / sourceDur
      : 1;
  let liveLyricIdx = -1;
  if (
    showLyrics &&
    lyricsIsCurrentSong &&
    lyricsData?.found &&
    !speaking &&
    (playing || lyricPos > 0)
  ) {
    const pos = playing ? lyricPos : Math.max(lyricPos, progress.cur);
    lyricsData.lines.forEach((line, i) => {
      if (
        line.t !== null &&
        line.t * lyricTimeScale + lyricsOffset <= pos + 0.15
      ) {
        liveLyricIdx = i;
      }
    });
  }
  // 화면에 표시할 현재 줄. 흐르기 stop 중에는 stop 순간의 줄에
  // 얼려 둬서 강조가 계속 흘러가지 않게 한다.
  const activeLyricIdx = lyricsFlowStopped ? lyricsFrozenIdx : liveLyricIdx;
  useEffect(() => {
    if (!showLyrics || activeLyricIdx < 0) return;
    // 흐르기 stop 중에는 자동 스크롤하지 않는다(직접 스크롤 유지).
    if (lyricsFlowStopped || lyricsFlowStoppedRef.current) return;
    if (Date.now() < lyricsManualUntilRef.current) return;
    const panel = lyricsScrollRef.current;
    const active = panel?.querySelector<HTMLElement>(
      '[data-lyric-active="true"]',
    );
    if (!panel || !active) return;
    const top =
      active.offsetTop - panel.clientHeight / 2 + active.clientHeight / 2;
    panel.scrollTo({
      top: Math.max(0, top),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
    // lyricsFlowStopped를 의존성에 넣어 stop 해제 순간 현재 줄로
    // 바로 복귀하게 한다(줄이 안 바뀌었어도 스크롤이 실행됨).
  }, [showLyrics, activeLyricIdx, lyricsFlowStopped]);

  // 흐르기 stop 토글. stop하면 현재 줄을 얼리고 진행 중이던
  // 부드러운 자동 스크롤을 그 자리에서 끊는다(안 끊으면 stop을
  // 눌러도 한동안 계속 흘러간다). 재개할 때는 직접 스크롤 임시
  // 멈춤도 풀어 현재 재생 위치 줄로 즉시 복귀한다. 곡 재생은
  // 건드리지 않는다.
  const toggleLyricsFlow = () => {
    if (lyricsFlowStoppedRef.current) {
      lyricsFlowStoppedRef.current = false;
      setLyricsFlowStopped(false);
      lyricsManualUntilRef.current = 0;
      return;
    }
    lyricsFlowStoppedRef.current = true;
    setLyricsFrozenIdx(liveLyricIdx);
    setLyricsFlowStopped(true);
    const panel = lyricsScrollRef.current;
    if (panel) panel.scrollTo({ top: panel.scrollTop, behavior: "auto" });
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
    openLyrics();
  };

  const togglePlayPause = async () => {
    unlockAudio();
    // 싱크 중 직접 일시정지/건너뛰기는 이 기기만 싱크에서 빠진다.
    // 다시 맞추려면 상단 싱크 버튼을 누르면 현재 위치로 재합류한다.
    leaveSyncForLocalAction();
    if (phaseRef.current === "ment") {
      // 멘트 중 일시정지는 멘트 자체를 멈춘다. 곡으로 넘어가지
      // 않고, 다시 누르면 멈춘 위치부터 멘트가 이어진다.
      const segment = currentSegmentRef.current;
      if (mentPausedRef.current) {
        const posSec = mentPositionSec();
        resumeMent();
        setPlayerLabel("멘트 중");
        // 재개 예고: 발사 시각을 멘트 위치 기준으로 다시 잡아
        // 싱크 기기가 같은 위치부터 이어 듣는다.
        announceSync({
          status: "live",
          phase: "ment",
          segment,
          phaseStartedAt: Math.round(serverNowMs() - posSec * 1000),
          pausedPositionMs: null,
        });
      } else {
        pauseMent();
        setPlayerLabel("멘트 일시정지");
        // 일시정지 예고: 싱크 기기도 같은 멘트 위치에서 멈춘다.
        announceSync({
          status: "paused",
          phase: "ment",
          segment,
          pausedPositionMs: Math.round(mentPositionSec() * 1000),
          durationMs:
            mentDurationRef.current > 0
              ? Math.round(mentDurationRef.current * 1000)
              : syncSnapshotRef.current.durationMs,
        });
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
      // 일시정지 예고: 싱크 기기도 같은 위치에서 멈춘다.
      announceSync({
        status: "paused",
        phase: "song",
        segment: currentSongRef.current
          ? songToSyncSegment(currentSongRef.current)
          : currentSegmentRef.current,
        pausedPositionMs: Math.round(localSongPositionSec() * 1000),
        durationMs:
          timeRef.current.dur > 0
            ? Math.round(timeRef.current.dur * 1000)
            : syncSnapshotRef.current.durationMs,
      });
      return;
    }
    if (phaseRef.current === "paused") {
      userPausedRef.current = false;
      phaseRef.current = "song";
      if (previewModeRef.current && songAudioRef.current) {
        songAudioRef.current.muted = false;
        void songAudioRef.current.play().catch(() => setNeedSoundTap(true));
      } else {
        sendCommand("playVideo");
      }
      setPlaying(true);
      setPlayerLabel("재생 중");
      // 재개 예고: 발사 시각을 지금 위치 기준으로 다시 잡아
      // 싱크 기기가 같은 위치부터 이어 재생한다.
      announceSync({
        status: "live",
        phase: "song",
        segment: currentSongRef.current
          ? songToSyncSegment(currentSongRef.current)
          : currentSegmentRef.current,
        phaseStartedAt: Math.round(
          serverNowMs() - localSongPositionSec() * 1000,
        ),
        pausedPositionMs: null,
      });
      return;
    }
    if (!displaySong?.videoId && !displaySong?.previewUrl) return;
    playDirectSong(displaySong, showVideoRef.current);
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
        if (result !== "ok") setNotice("미리듣기 재생이 막혔어요. 다시 눌러보세요.");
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
        announceResumeAnchor();
      }
    }
  };

  const playMentFromMessage = async (m: Msg) => {
    unlockAudio();
    leaveSyncForLocalAction();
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
            playSong: !!m.songTitle,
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
    const result = await playMentAudio(audioUrl);
    if (result !== "ok") setNotice("멘트 음성을 재생하지 못했어요.");
    else setNotice("");
    localOverrideRef.current = false;
    if (wasPlaying) {
      if (wasPreview && songAudioRef.current) { songAudioRef.current.muted = false; songAudioRef.current.play().catch(() => undefined); }
      else sendCommand("playVideo");
      announceResumeAnchor();
    }
  };

  const chatMutation = useMutation({
    // 답장 생성(선곡·공식 음원 확인·멘트 음성)이 길어지면 앱이
    // 결과를 확인하지 못한 채 오류로 끝날 수 있다. 서버는 같은
    // requestId 재시도를 멱등하게 받아 처리 중 답장에 붙거나
    // 완성된 답장을 그대로 돌려주므로, 같은 requestId로 다시
    // 확인해 답장을 버리지 않는다. (2026-12-19 실측: 답장은
    // 서버에 기록됐는데 화면엔 영어 오류만 뜨고 곡이 안 나옴)
    mutationFn: async (vars: {
      text: string;
      requestId: string;
      intent: number;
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
          });
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            setNotice("DJ 답장이 늦어 확인하는 중이에요…");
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
      chatPendingRef.current = false;
      // 주제가 바뀌었으면 옛 주제로 준비해 둔 다음 멘트·곡은
      // 폐기한다. 새 주제 곡이 흐르는 동안 새 방향으로 다시 준비된다.
      if (result.topic !== liveRef.current.topic) discardPrefetch();
      setTopicState(result.topic);
      liveRef.current.topic = result.topic;
      await invalidate();
      if (!result.segment) return;
      // 답장이 만들어지는 동안 종료·재시작·다음곡 등 새 조작이
      // 있었으면, 답장 글자는 피드에 남기되 멘트로 끼어들거나
      // 꺼진 방송을 되살리지는 않는다.
      if (vars.intent !== intentSeqRef.current) return;
      fetchSeqRef.current += 1;
      // 곡 없는 답장이면 지금 곡 위치를 기억해 멘트 뒤 이어 튼다.
      const resume: ResumeState | null =
        !result.segment.playSong &&
        phaseRef.current === "song" &&
        currentSongRef.current
          ? {
              song: currentSongRef.current,
              positionSec: Math.max(0, localSongPositionSec()),
            }
          : null;
      broadcastingRef.current = true;
      setBroadcasting(true);
      liveRef.current.broadcasting = true;
      await runSegment(result.segment, { resume });
    },
    onError: () => {
      chatPendingRef.current = false;
      // 영어 원문 오류를 그대로 띄우지 않는다. 서버에 답장이
      // 기록돼 있을 수 있으니 기록을 다시 불러와 피드에 보이게 한다.
      setNotice("DJ 답장을 받지 못했어요. 잠시 후 다시 말씀해 주세요.");
      void invalidate();
    },
  });

  const sendChat = async (e: FormEvent) => {
    e.preventDefault();
    const text = chatText.trim();
    if (!text || chatMutation.isPending) return;
    unlockAudio();
    // 채팅 답장은 이 기기 방송으로 진행한다. 싱크 중이면 빠진다.
    leaveSyncForLocalAction();
    directPlayRef.current = null;
    // 답장이 주제를 바꿀 수 있으니, 답장이 올 때까지 다음 멘트
    // 준비를 멈추고 기존 준비분도 버린다. 안 그러면 안전망이
    // 옛 주제로 다시 준비해 새 주제 곡 뒤에 한 번 나간다.
    chatPendingRef.current = true;
    discardPrefetch();
    cancelNextPrep();
    await ensureCriteria();
    setChatText("");
    chatMutation.mutate({
      text,
      requestId: `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
      intent: ++intentSeqRef.current,
    });
  };

  const saveMutation = useMutation({
    mutationFn: (song: { title: string; artist: string; videoId: string }) =>
      api.toggleSaveSong(song),
    onSuccess: ({ saved }) => {
      invalidate();
      setNotice(saved ? "💾 저장 목록에 넣었어요." : "저장 목록에서 뺐어요.");
    },
    onError: () => setNotice("저장하지 못했어요."),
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
    leaveSyncForLocalAction();
    criteriaDirtyRef.current = true;
    discardPrefetch();
    cancelNextPrep();
    setTopicState(next);
    liveRef.current.topic = next;
    persistCriteria({ topic: next, genre: liveRef.current.genre });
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
      leaveSyncState();
      announceSyncStop();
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

  // ---- 싱크 따라가기 (팔로워 쪽) ----
  // 호스트 예고와 내 재생 위치가 어긋나면 조금씩 당겨 맞춘다.
  // 크게 어긋나면 그 위치로 점프한다. 합류 직후 재생 시작
  // 지연으로 생기는 약 0.5초 오차는 속도 보정만으로는 한참
  // 걸리므로, 0.35초를 넘으면 seek로 바로 당긴다.
  const correctSyncDrift = (host: SyncHost) => {
    if (host.status !== "live" || host.phase !== "song" || !host.phaseStartedAt) {
      return;
    }
    if (phaseRef.current !== "song" || userPausedRef.current) return;
    const expected = (serverNowMs() - host.phaseStartedAt) / 1000;
    if (expected < 0) return;
    const local = localSongPositionSec();
    const diff = expected - local;
    const audio = songAudioRef.current;
    if (previewModeRef.current && audio && audio.src) {
      if (Math.abs(diff) > 0.35 && Number.isFinite(audio.duration) && audio.duration > 0) {
        try {
          audio.currentTime = Math.min(
            Math.max(0, expected + SYNC_SEEK_COMPENSATION_SEC),
            Math.max(0, audio.duration - 0.05),
          );
        } catch {
          /* seek 불가하면 속도 보정으로 따라간다 */
        }
        audio.playbackRate = 1;
      } else if (Math.abs(diff) > 0.12) {
        audio.playbackRate = diff > 0 ? 1.04 : 0.96;
      } else {
        audio.playbackRate = 1;
      }
      if (audio.paused && !audio.ended && !needSoundTapRef.current) {
        void audio.play().catch(() => undefined);
      }
      return;
    }
    if (loadedIdRef.current && Math.abs(diff) > 1) {
      sendCommand("seekTo", [
        Math.max(0, expected + SYNC_SEEK_COMPENSATION_SEC),
        true,
      ]);
    }
  };
  // 곡 합류 뒤 재생이 실제로 붙은 시점에 위치를 다시 재서
  // 남은 오차를 당긴다. 폴링(2초)만 기다리면 그사이 0.5초
  // 지연이 그대로 들린다.
  const scheduleSyncDriftRecheck = (segmentKey: string) => {
    for (const waitMs of [1200, 3500]) {
      window.setTimeout(() => {
        if (!followingRef.current) return;
        const host = syncHostRef.current;
        if (!host?.segment) return;
        if (syncSegmentKey(host.segment) !== segmentKey) return;
        correctSyncDrift(host);
      }, waitMs);
    }
  };

  // 호스트 예고를 이 기기 재생에 적용한다. 같은 상태가 반복되면
  // 위치 보정만 하고, 단계가 바뀌면 발사 시각 기준 위치로
  // 점프하거나 약속 시각에 발사한다.
  const applySyncHost = async (host: SyncHost | null) => {
    if (!followingRef.current) return;
    if (!host) {
      leaveSyncState();
      stopLocalBroadcast();
      setNotice("다른 기기 방송이 종료돼 싱크를 해제했어요.");
      return;
    }
    if (host.pendingSegment) {
      pendingSyncRef.current = {
        segment: host.pendingSegment,
        startsAt: host.pendingStartsAt,
      };
      if (host.pendingSegment.audioUrl) {
        preloadMentAudio(
          host.pendingSegment.audioUrl,
          host.pendingSegment.audioBlobKey,
        );
      }
      prepareSongAudio(
        host.pendingSegment.videoId,
        host.pendingSegment.songAudioUrl,
        host.pendingSegment.altVideoIds,
        { retry: true },
      );
    } else {
      pendingSyncRef.current = null;
    }
    const segment = host.segment;
    const key = segment ? syncSegmentKey(segment) : "";
    const signature = `${host.status}|${host.phase}|${key}`;
    if (signature === appliedSyncRef.current) {
      correctSyncDrift(host);
      return;
    }
    const applySeq = ++syncApplySeqRef.current;
    appliedSyncRef.current = signature;
    broadcastingRef.current = true;
    setBroadcasting(true);
    liveRef.current.broadcasting = true;
    directPlayRef.current = null;
    const elapsedSec = host.phaseStartedAt
      ? (serverNowMs() - host.phaseStartedAt) / 1000
      : 0;

    if (host.status === "paused") {
      userPausedRef.current = true;
      phaseRef.current = "paused";
      mentRunRef.current += 1;
      stopMentAudio();
      if (segment?.songTitle) {
        currentSegmentRef.current = segment;
        const song = segmentToSong(segment);
        setCurrent(song);
        currentSongRef.current = song;
        prepareSongAudio(segment.videoId, segment.songAudioUrl, segment.altVideoIds, {
          retry: true,
        });
        const posSec = (host.pausedPositionMs ?? 0) / 1000;
        if (
          previewModeRef.current &&
          songAudioRef.current?.src &&
          Math.abs(localSongPositionSec() - posSec) < 2
        ) {
          songAudioRef.current.pause();
        } else if (loadedIdRef.current) {
          sendCommand("pauseVideo");
        } else {
          stopPreview();
          setEmbed(null);
          loadedIdRef.current = null;
        }
        setProgress({
          cur: posSec,
          dur: host.durationMs ? host.durationMs / 1000 : timeRef.current.dur,
        });
      }
      setPlaying(false);
      setPlayerLabel("일시정지 · 싱크 대기");
      return;
    }

    if (host.phase === "ment" && segment) {
      const mentDurSec = host.durationMs ? host.durationMs / 1000 : 0;
      if (
        segment.playSong &&
        segment.songTitle &&
        mentDurSec > 0 &&
        elapsedSec > mentDurSec + 1
      ) {
        // 멘트가 이미 끝난 뒤 합류했다. 곡 위치로 바로 점프한다.
        // 곡은 멘트 종료 + 곡 리드 뒤에 발사됐고, 이 기기 재생
        // 시작 지연만큼 위치를 앞당긴다.
        appliedSyncRef.current = `live|song|${key}`;
        phaseRef.current = "song";
        userPausedRef.current = false;
        currentSegmentRef.current = segment;
        playSong(segmentToSong(segment), false, {
          startAtSec: Math.max(
            0,
            elapsedSec -
              mentDurSec -
              SYNC_SONG_LEAD_MS / 1000 +
              SYNC_JOIN_COMPENSATION_SEC,
          ),
          fullWaitMs: 0,
        });
        scheduleSyncDriftRecheck(key);
        return;
      }
      void runSegmentRef.current?.(segment, {
        mentOffsetSec: Math.max(0, elapsedSec),
        mentDelaySec: Math.max(0, -elapsedSec),
        songDelaySec: SYNC_SONG_LEAD_MS / 1000,
        forceMent: !!segment.audioUrl,
        syncCompensate: true,
      }).catch(() => undefined);
      // 호스트가 기록한 멘트 글자가 피드에도 올라오게 한다.
      window.setTimeout(() => void invalidate(), 1500);
      return;
    }

    if (host.phase === "song" && segment?.songTitle) {
      let readySegment = segment;
      if (!segment.songAudioUrl && segment.videoId) {
        // 전곡이 이미 받아져 있으면 금방 온다. 잠깐 기다렸다
        // 발사 시각 기준 위치로 시작하는 쪽이 싱크가 정확하다.
        setPlayerLabel("싱크 맞추는 중…");
        const prep = prepareSongAudio(segment.videoId, null, segment.altVideoIds, {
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
        if (applySeq !== syncApplySeqRef.current || !followingRef.current) return;
        if (audioUrl) readySegment = { ...segment, songAudioUrl: audioUrl };
      }
      const nowElapsed = host.phaseStartedAt
        ? (serverNowMs() - host.phaseStartedAt) / 1000
        : 0;
      phaseRef.current = "song";
      userPausedRef.current = false;
      currentSegmentRef.current = readySegment;
      // 곡 중간 합류는 재생 시작 지연(약 0.5초)만큼 위치를
      // 앞당겨 시작한다. 발사 전 합류는 약속 시각에 맞춘다.
      playSong(segmentToSong(readySegment), false, {
        startAtSec:
          nowElapsed >= 0
            ? nowElapsed + SYNC_JOIN_COMPENSATION_SEC
            : 0,
        delaySec: Math.max(0, -nowElapsed),
        fullWaitMs: 0,
      });
      scheduleSyncDriftRecheck(key);
      return;
    }

    // waiting: 호스트가 다음 멘트/곡을 준비 중이다.
    const currentKey = currentSegmentRef.current
      ? syncSegmentKey(currentSegmentRef.current)
      : null;
    if (segment && key !== currentKey) {
      mentRunRef.current += 1;
      stopMentAudio();
      stopPreview();
      sendCommand("pauseVideo");
      setEmbed(null);
      loadedIdRef.current = null;
      setPlaying(false);
      currentSegmentRef.current = segment;
      if (segment.songTitle) {
        const song = segmentToSong(segment);
        setCurrent(song);
        currentSongRef.current = song;
        prepareSongAudio(segment.videoId, segment.songAudioUrl, segment.altVideoIds, {
          retry: true,
        });
      }
      phaseRef.current = "waiting";
      setPlayerLabel("다음 곡 준비 중…");
    } else if (!segment) {
      mentRunRef.current += 1;
      stopMentAudio();
      stopPreview();
      sendCommand("pauseVideo");
      setEmbed(null);
      loadedIdRef.current = null;
      setPlaying(false);
      phaseRef.current = "waiting";
      setPlayerLabel("방송 준비 중…");
    }
    // 같은 구간 waiting이면 지금 곡이 계속 흐르는 중이라 건드리지 않는다.
  };

  const pollSync = async () => {
    // 싱크 감지가 꺼져 있으면 다른 기기 호스트를 감지하지 않는다.
    // 이미 싱크 재생 중일 때만 호스트 전환을 따라가려고 폴링한다.
    if (!syncDetectRef.current && !followingRef.current) {
      if (syncHostRef.current) {
        syncHostRef.current = null;
        setSyncHost(null);
      }
      setSyncListenerCount((prev) => (prev === 0 ? prev : 0));
      return;
    }
    lastSyncPollAtRef.current = Date.now();
    const t0 = Date.now();
    try {
      const res = await api.syncPoll({
        deviceId: instanceIdRef.current,
        label: deviceLabelRef.current,
        joined: followingRef.current,
      });
      updateServerOffset(t0, res.serverNow);
      const host =
        res.host && res.host.deviceId !== instanceIdRef.current
          ? res.host
          : null;
      syncHostRef.current = host;
      setSyncHost(host);
      setSyncListenerCount(res.listenerCount);
      if (res.host?.deviceId === instanceIdRef.current) {
        isSyncHostRef.current = true;
      }
      if (followingRef.current) await applySyncHost(host);
    } catch {
      /* 다음 폴링에서 다시 확인한다 */
    }
  };
  syncPollRef.current = pollSync;

  // 싱크 버튼: 호스트 방송의 현재 위치부터 같이 듣는다.
  const joinSync = async () => {
    const host = syncHostRef.current;
    if (!host || followingRef.current) return;
    unlockAudio();
    setSyncJoining(true);
    intentSeqRef.current += 1;
    fetchSeqRef.current += 1;
    directPlayRef.current = null;
    discardPrefetch();
    cancelNextPrep();
    // 이 기기에서 독립 재생 중이었으면 그 멘트·생성을 접는다.
    // 남겨 두면 멘트가 끝나고 옛 구간 곡이 싱크 곡을 덮는다.
    mentRunRef.current += 1;
    stopMentAudio();
    setBusy("");
    followingRef.current = true;
    setSyncFollowing(true);
    broadcastingRef.current = true;
    setBroadcasting(true);
    liveRef.current.broadcasting = true;
    appliedSyncRef.current = null;
    pendingSyncRef.current = null;
    setNotice(`${host.label}에서 방송 중이에요. 싱크 재생으로 합류했어요.`);
    try {
      await pollSync();
      if (appliedSyncRef.current === null && followingRef.current) {
        await applySyncHost(syncHostRef.current);
      }
    } finally {
      setSyncJoining(false);
    }
    void invalidate();
  };

  // 존재 확인 폴링: 싱크 감지를 켠 기기에서만 다른 기기 방송을
  // 확인해 싱크 버튼을 띄우고, 합류한 뒤에는 호스트 전환을
  // 따라간다. 감지가 꺼져 있고 합류 중도 아니면 폴링 자체를
  // 돌리지 않는다. 앱 재진입(화면 복귀·bfcache 복원·포커스)
  // 때도 즉시 다시 확인해, 해제 상태가 남아 버튼이 영구히
  // 숨지 않게 한다.
  useEffect(() => {
    if (!syncDetect && !syncFollowing) return;
    void syncPollRef.current?.();
    const t = window.setInterval(() => void syncPollRef.current?.(), 2000);
    const onVisible = () => {
      if (!document.hidden) void syncPollRef.current?.();
    };
    const onReenter = () => {
      void syncPollRef.current?.();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onReenter);
    window.addEventListener("focus", onReenter);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onReenter);
      window.removeEventListener("focus", onReenter);
    };
  }, [syncDetect, syncFollowing]);

  // 호스트 하트비트 + 앱을 닫을 때 종료 예고(최선 노력).
  useEffect(() => {
    const t = window.setInterval(syncHeartbeat, 5000);
    const onHidden = () => {
      if (document.hidden) syncHeartbeat();
    };
    const onPageHide = () => {
      if (broadcastingRef.current && !followingRef.current) {
        announceSyncStop();
      }
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [announceSyncStop, syncHeartbeat]);

  // 싱크 중에는 호스트 멘트 기록이 피드에도 올라오게 주기적으로 맞춘다.
  useEffect(() => {
    const t = window.setInterval(() => {
      if (followingRef.current) void invalidate();
    }, 15000);
    return () => window.clearInterval(t);
  }, [invalidate]);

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
          {syncFollowing ? "🔗 싱크 해제" : "⏹ 방송 종료"}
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
        disabled={!!busy}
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
    <header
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
            {broadcasting
              ? syncFollowing
                ? "싱크 중"
                : "ON AIR"
              : syncHost
                ? "다른 기기 방송 중"
                : "대기 중"}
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
          className="ml-auto shrink-0 rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-bold"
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
                : syncFollowing
                  ? `싱크 재생 중${syncHost ? ` · ${syncHost.label} 방송을 따라가는 중` : ""}`
                  : broadcasting
                    ? `방송 중${nextMentState ? ` · 다음 멘트 ${nextMentState}` : ""}`
                    : syncHost
                      ? "다른 기기에서 방송 중이에요. 싱크 재생을 누르면 같은 위치부터 같이 들어요"
                      : "방송 시작을 누르면 멘트와 곡이 이어져요")}
        </p>
      </div>
    </header>
    </>
  );

  // 싱크 바: 설정에서 싱크 감지를 켠 기기에서, 다른 기기가
  // 방송 중일 때만 상단에 작은 버튼으로 생긴다. 감지가 꺼져
  // 있거나 다른 기기 호스트가 없으면 공간을 차지하지 않는다.
  // 이 기기가 단독 재생 중(방송 켜짐)이면 호스트 쪽이므로
  // 자기 방송에 대한 싱크 버튼은 절대 띄우지 않는다. 다른
  // 기기가 먼저 호스트라 이 기기 예고가 거절된 채 단독 재생
  // 중이어도 마찬가지다. 싱크에서 빠져나와 이 기기 방송으로
  // 진행 중일 때도 버튼은 숨고, 방송을 종료하면 감지 설정에
  // 따라 버튼이 다시 생겨 재합류할 수 있다.
  const syncPhaseDesc = syncHost
    ? syncHost.status === "paused"
      ? "일시정지 중"
      : syncHost.phase === "ment"
        ? "DJ 멘트 중"
        : syncHost.phase === "song" && syncHost.segment?.songTitle
          ? `${syncHost.segment.songTitle} - ${syncHost.segment.songArtist}`
          : "다음 곡 준비 중"
    : "";
  const syncElapsedSec =
    syncHost?.phaseStartedAt && syncHost.status === "live"
      ? Math.max(0, (serverNowMs() - syncHost.phaseStartedAt) / 1000)
      : null;
  const syncBarEl = syncFollowing ? (
    <div className="w-full shrink-0 px-4 pb-1.5">
      <div className="flex items-center gap-2 rounded-full bg-[var(--accent-soft)] px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-bold">
          🔗 싱크 재생 중
          {syncHost ? ` · ${syncHost.label}와 함께 듣는 중` : ""}
        </span>
        <button
          type="button"
          aria-label="싱크 해제"
          onClick={stopBroadcast}
          className="shrink-0 rounded-full bg-[var(--surface)] px-3 py-1 text-xs font-bold"
        >
          싱크 해제
        </button>
      </div>
    </div>
  ) : syncDetect && syncHost && !broadcasting ? (
    <div className="flex w-full shrink-0 justify-end px-4 pb-1.5">
      <button
        type="button"
        aria-label={`싱크 재생으로 합류하기. ${syncHost.label}에서 방송 중, ${syncPhaseDesc}`}
        disabled={syncJoining}
        onClick={() => void joinSync()}
        className="flex min-h-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-left text-[12px] disabled:opacity-60"
      >
        <span className="shrink-0 font-bold">
          🔗 {syncJoining ? "싱크 맞추는 중…" : "싱크 재생"}
        </span>
        <span className="min-w-0 truncate text-[11px] text-[var(--dim)]">
          {syncHost.label} 방송 중 · {syncPhaseDesc}
          {syncElapsedSec !== null && syncHost.phase === "song"
            ? ` · ${fmt(syncElapsedSec)}`
            : ""}
          {syncListenerCount > 0 ? ` · 함께 ${syncListenerCount}대` : ""}
        </span>
      </button>
    </div>
  ) : broadcasting && syncListenerCount > 0 ? (
    <div className="w-full shrink-0 px-4 pb-1.5">
      <p className="truncate rounded-full bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-bold">
        🔗 함께 듣는 기기 {syncListenerCount}대 · 싱크 재생 중
      </p>
    </div>
  ) : null;

  // 맨 위 조작 버튼: 방송 시작 · 재생 · 다음곡
  const controlsEl = (
    <div className="w-full shrink-0 px-4 pb-1.5">{playerControls}</div>
  );

  // 지금 곡 (작은 플레이어 + 곡 정보)
  const playerEl = (
    <section className="w-full shrink-0 px-4 pb-1.5">
      <div className="rounded-[var(--radius)] bg-[var(--surface)] p-2.5 shadow-sm">
        <div className={showVideo ? "" : isStudio ? "flex gap-3 lg:flex-col" : "flex gap-3"}>
          {/* 유튜브 임베드는 최소 200x200 뷰포트가 필요하다. 이보다
              작으면 자동재생·스크립트 재생이 막혀 검은 화면에서 멈춘다. */}
          <div
            className={`relative shrink-0 overflow-hidden rounded-lg bg-black ${
              showVideo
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
                src={`https://www.youtube.com/embed/${embed.id}?autoplay=1&mute=1&playsinline=1&rel=0&enablejsapi=1&modestbranding=1&start=${embed.startSec}${EMBED_ORIGIN ? `&origin=${encodeURIComponent(EMBED_ORIGIN)}` : ""}`}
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
          {!showVideo && (
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              {songInfo}
              {soundTapButton}
            </div>
          )}
        </div>
        {showVideo && (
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
  const feedMessages: Msg[] =
    pendingMent &&
    !messages.some((m) => m.role === "dj" && m.text === pendingMent.text)
      ? [...messages, pendingMent]
      : messages;
  const chatEl = (
    <div
      ref={scrollRef}
      className={`min-h-[160px] flex-1 overflow-y-auto px-4 py-2 ${
        isStudio ? "lg:min-h-0 lg:px-6" : ""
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
            채팅으로 신청곡이나 주제를 던져도 돼요.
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
                      {m.songTitle && m.videoId && (
                        <button
                          type="button"
                          aria-label={
                            savedIds.has(m.videoId)
                              ? `${m.songTitle} 저장 취소`
                              : `${m.songTitle} 이 노래 저장`
                          }
                          onClick={() =>
                            saveMutation.mutate({
                              title: m.songTitle as string,
                              artist: m.songArtist ?? "",
                              videoId: m.videoId as string,
                            })
                          }
                          className="shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs font-medium whitespace-nowrap"
                        >
                          {savedIds.has(m.videoId) ? "💾 저장됨" : "💾 저장"}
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
      {(busy || chatMutation.isPending) && (
        <p className="pb-2 pl-9 text-[13px] text-[var(--dim)]">
          {chatMutation.isPending ? "DJ가 답하는 중…" : busy}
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
          <span className="shrink-0 rounded-full bg-[var(--warm-soft)] px-2 py-0.5 text-[11px] font-bold">
            원문 + 한국어 번역
          </span>
        ) : lyricsData?.needsTranslation ? (
          <span className="shrink-0 rounded-full bg-[var(--surface-alt)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)]">
            한국어로 번역 중…
          </span>
        ) : null}
        <button
          type="button"
          aria-label={
            lyricsFlowStopped
              ? "가사 흐르기 다시 켜기"
              : "가사 흐르기 멈추기"
          }
          aria-pressed={lyricsFlowStopped}
          onClick={toggleLyricsFlow}
          className={`shrink-0 rounded-full px-3 py-1 text-xs font-bold ${
            lyricsFlowStopped
              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
              : "bg-[var(--surface-alt)]"
          }`}
        >
          {lyricsFlowStopped ? "▶ 흐르기" : "⏸ 흐르기 stop"}
        </button>
        <button
          type="button"
          aria-label="가사 닫기"
          onClick={closeLyrics}
          className="shrink-0 rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-bold"
        >
          ✕ 닫기
        </button>
      </div>
      {lyricsHasSync && lyricsIsCurrentSong && (
        <div
          className={`flex shrink-0 items-center gap-1.5 px-4 pb-1 ${
            isStudio ? "lg:mx-auto lg:w-full lg:max-w-[760px] lg:px-6" : ""
          }`}
        >
          <span className="text-[11px] font-medium text-[var(--dim)]">
            가사 싱크
          </span>
          <button
            type="button"
            aria-label="가사 싱크 0.5초 당기기"
            onClick={() => adjustLyricsOffset(-0.5)}
            className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-[11px] font-bold"
          >
            −0.5초
          </button>
          <span className="min-w-12 text-center text-[11px] font-bold tabular-nums">
            {lyricsOffset > 0 ? "+" : ""}
            {lyricsOffset.toFixed(1)}초
          </span>
          <button
            type="button"
            aria-label="가사 싱크 0.5초 늦추기"
            onClick={() => adjustLyricsOffset(0.5)}
            className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-[11px] font-bold"
          >
            +0.5초
          </button>
          {lyricsOffset !== 0 && (
            <button
              type="button"
              aria-label="가사 싱크 오프셋 초기화"
              onClick={() => adjustLyricsOffset(-lyricsOffset)}
              className="rounded-full bg-[var(--surface-alt)] px-2.5 py-1 text-[11px] font-medium text-[var(--dim)]"
            >
              초기화
            </button>
          )}
          <span className="min-w-0 flex-1 truncate text-right text-[11px] text-[var(--dim)]">
            {playing ? fmt(lyricPos) : ""}
          </span>
        </div>
      )}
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
                  return (
                    <div
                      key={i}
                      data-lyric-active={active ? "true" : undefined}
                      className={`-mx-2 rounded-lg px-2 whitespace-pre-wrap ${
                        translation ? "py-1" : ""
                      } ${active ? "bg-[var(--accent-soft)]" : ""}`}
                    >
                      <p
                        className={`text-[15px] ${
                          translation ? "leading-[1.45]" : "leading-[1.95]"
                        } ${
                          active
                            ? "font-bold text-[var(--accent)]"
                            : ""
                        }`}
                      >
                        {line.text}
                      </p>
                      {translation ? (
                        <p
                          className={`mt-0.5 text-[13px] leading-[1.45] ${
                            active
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
      className="shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 pt-2 pb-safe"
    >
      <div
        className={`flex items-center gap-2 pb-2 ${
          isStudio ? "lg:mx-auto lg:max-w-[760px]" : ""
        }`}
      >
        <input
          aria-label="DJ에게 메시지 보내기"
          value={chatText}
          onChange={(e) => setChatText(e.target.value)}
          onFocus={() => {
            // 키보드가 올라온 뒤 피드 맨 아래가 입력창 위에
            // 보이게 맞춘다.
            window.setTimeout(() => {
              const el = scrollRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            }, 350);
          }}
          placeholder="신청곡이나 주제를 던져보세요"
          {...FIELDS.sendChat.text}
          className="min-w-0 flex-1 rounded-full bg-[var(--surface)] px-3.5 py-2 text-sm shadow-sm outline-none placeholder:text-[var(--dim)]"
        />
        <button
          type="submit"
          aria-label="메시지 보내기"
          disabled={!chatText.trim() || chatMutation.isPending}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-lg font-bold text-[var(--on-accent)] disabled:opacity-40"
        >
          ↑
        </button>
      </div>
    </form>
  );

  const settingsEl = (
    <>
    {/* 목소리·방송 종류 설정 팝업 (모바일은 하단 시트) */}
    {showSettings && (
      <div
        className="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-4"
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
          className="relative max-h-[85dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-3xl bg-[var(--surface)] px-5 pt-4 pb-safe shadow-xl outline-none [overflow-anchor:none] sm:max-h-[calc(100dvh-2rem)] sm:rounded-3xl"
        >
          <div className="flex items-center justify-between">
            <p className="text-[15px] font-bold">방송 설정</p>
            <button
              type="button"
              aria-label="설정 팝업 닫기"
              onClick={closeSettings}
              className="rounded-full bg-[var(--surface-alt)] px-3 py-1 text-xs font-bold"
            >
              ✕ 닫기
            </button>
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
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "bg-[var(--surface-alt)] text-[var(--dim)]"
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

          <p className="mt-5 text-[13px] font-bold">🔗 싱크 감지</p>
          <button
            type="button"
            aria-label="싱크 감지"
            aria-pressed={syncDetect}
            onClick={() => selectSyncDetect(!syncDetect)}
            className={`mt-2 flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left ${
              syncDetect
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "bg-[var(--surface-alt)] text-[var(--dim)]"
            }`}
          >
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-bold">
                다른 기기 방송 감지
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug font-normal opacity-85">
                켜면 다른 기기에서 방송 중일 때 상단에 작은 싱크 재생
                버튼이 생겨요. 이 기기에서만 적용돼요.
              </span>
            </span>
            <span className="shrink-0 rounded-full bg-[var(--surface)] px-2.5 py-1 text-[11px] font-bold text-[var(--text)]">
              {syncDetect ? "켜짐" : "꺼짐"}
            </span>
          </button>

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
              onClick={() => {
                const next = !showVideo;
                setShowVideo(next);
                showVideoRef.current = next;
                unlockAudio();
                closeSettings();
                if (broadcastingRef.current && phaseRef.current === "song" && currentSongRef.current) {
                  // 채널만 바꾸고 위치는 그대로 이어 튼다.
                  playSong(currentSongRef.current, next, {
                    startAtSec: Math.max(0, localSongPositionSec()),
                    fullWaitMs: 0,
                  });
                }
              }}
              className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
            >
              {showVideo ? "🎧 소리만 듣기" : "📺 화면 보기"}
            </button>
            {displaySong?.videoId && (
              <button
                type="button"
                aria-label={
                  savedIds.has(displaySong.videoId)
                    ? "이 노래 저장 취소"
                    : "이 노래 저장"
                }
                onClick={() =>
                  saveMutation.mutate({
                    title: displaySong.title,
                    artist: displaySong.artist,
                    videoId: displaySong.videoId as string,
                  })
                }
                className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
              >
                {savedIds.has(displaySong.videoId) ? "💾 저장됨" : "💾 이 노래 저장"}
              </button>
            )}
            <button
              type="button"
              aria-label="저장한 곡 목록"
              aria-expanded={showSaved}
              onClick={() => setShowSaved(!showSaved)}
              className="rounded-full bg-[var(--surface-alt)] px-3 py-2 text-[13px] font-medium"
            >
              📂 저장한 곡 {savedSongs.length > 0 ? savedSongs.length : ""}
            </button>
          </div>
        {showSaved && (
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
      }`}
      style={
        keyboardInset > 0 ? { paddingBottom: keyboardInset } : undefined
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
          <aside className="flex min-h-0 w-full shrink-0 flex-col self-stretch lg:min-h-0">
            {syncBarEl}
            {controlsEl}
            {playerEl}
            {studioPanelEl}
          </aside>
          <main className="flex min-h-0 flex-1 flex-col">
            {/* 가사 패널은 멘트 피드 자리 위에만 얹힌다. 피드와
                재생은 뒤에서 그대로 이어진다. */}
            <div className="relative flex min-h-0 flex-1 flex-col">
              {chatEl}
              {lyricsEl}
            </div>
            {chatFormEl}
          </main>
        </div>
      </div>
      {settingsEl}
    </div>
  );
}
