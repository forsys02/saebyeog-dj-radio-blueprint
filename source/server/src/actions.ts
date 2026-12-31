import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, isNull, lte, ne, or } from "drizzle-orm";
import * as schema from "./schema";
import { voiceContracts } from "@space/privileged";

const voiceEnum = z.enum(["lily", "aria", "zippy", "tender", "saucer", "miles", "helio", "vincent"]);
// v87 공유 보안: 주인 판정은 SDK가 주는 viewer 정보가 있을 때만
// 제한한다. 복제본 주인은 그대로 쓰고, use 공유자는 주인 전용
// 기록·삭제·취향 변경을 할 수 없다.
function isOwner(ctx: Ctx): boolean {
  const c = ctx as unknown as { viewer?: { isOwner?: boolean; role?: string }; isOwner?: boolean; role?: string };
  if (typeof c.viewer?.isOwner === "boolean") return c.viewer.isOwner;
  if (typeof c.isOwner === "boolean") return c.isOwner;
  if (c.viewer?.role) return c.viewer.role === "owner";
  if (c.role) return c.role === "owner";
  return true;
}
function ownerOnly(ctx: Ctx) { if (!isOwner(ctx)) throw new Error("주인만 할 수 있어요."); }
// v89: 저장한 곡은 주인 또는 use/edit 공유자가 같은 목록에
// 저장/빼기 할 수 있다. view·게스트는 목록을 볼 수 없다.
function canSaveSongs(ctx: Ctx): boolean {
  if (isOwner(ctx)) return true;
  const c = ctx as unknown as { viewer?: { role?: string }; role?: string };
  const role = c.viewer?.role ?? c.role;
  return role === "use" || role === "edit";
}
type Voice = z.infer<typeof voiceEnum>;

const genreEnum = z.enum(["mix", "kpop", "pop", "classic", "jazz", "indie", "ost"]);
type Genre = z.infer<typeof genreEnum>;

// 장르 선택은 선곡 주제다. 멘트도 그 장르 결로 맞춘다.
const GENRE_GUIDE: Record<Genre, string> = {
  mix: "장르 제한 없이 한국 인디/발라드/시티팝/재즈/팝을 폭넓게 섞어 고른다.",
  kpop: "K-POP만 고른다. 한국 아이돌·케이팝 히트곡과 명곡 위주로, 멘트도 케이팝 이야기로 맞춘다.",
  pop: "해외 POP만 고른다. 영미 팝 히트곡과 명곡 위주로, 곡 제목과 가수는 영문 원표기로 적는다.",
  classic:
    "클래식 연주곡만 고른다. 작곡가와 작품을 소개하는 멘트로 맞추고, 곡 제목과 작곡가는 검색이 잘 되는 영문 원제로 적는다(예: songTitle='Air on the G String', songArtist='Johann Sebastian Bach').",
  jazz: "재즈만 고른다. 재즈 스탠다드와 보컬 재즈 명곡 위주로, 곡 제목과 연주자는 영문 원표기로 적는다.",
  indie: "한국 인디/발라드/시티팝만 고른다. 잔잔하고 서정적인 곡 위주로 맞춘다.",
  ost: "드라마·영화 OST만 고른다. 작품 이야기를 멘트에 살짝 녹인다.",
};

// ---------- 멘트 개편(C안): 구간 로테이션·반복 차단·코너·길이 ----------
const mentLengthEnum = z.enum(["short", "normal", "long"]);

type MentLength = z.infer<typeof mentLengthEnum>;

const MENT_LENGTH_GUIDE: Record<MentLength, string> = {
  short: "멘트는 1문장, 길어도 2문장. 곡 소개만 담백하게 하고 바로 곡으로 넘긴다.",
  normal: "멘트는 2~3문장. 소재 하나만 잡아 짧게 풀고 곡으로 넘긴다.",
  long: "멘트는 4~6문장. 소재를 깊게 풀되 빈말·수식어로 늘리지 않는다. 문장 길이는 들쭉날쭉하게.",
};

// 구간 타입 로테이션. 같은 틀이 연속되지 않게 최근 타입을 보고 고른다.
const SEGMENT_TYPES = {
  plain: {
    label: "짧은 소개",
    guide:
      "배철수식 짧은 소개. 곡 제목·가수와 사실 한 줄(발매 시기, 앨범, 연주 특징 중 하나)만 단정하게. 감상평·수식어·은유 금지.",
  },
  story: {
    label: "곡 이야기",
    guide:
      "곡이 만들어진 배경이나 알려진 사연 한 가지를 사실로 전한다. 확실히 아는 것만 말하고, 모르면 지어내지 말고 앨범 맥락이나 사운드 특징으로 대신한다.",
  },
  artist: {
    label: "가수 한 줄",
    guide:
      "가수의 다른 곡이나 활동 한 줄을 연결해 소개한다. 이 곡이 그 흐름에서 어디쯤인지 짚는다.",
  },
  daily: {
    label: "일상에서 건지기",
    guide:
      "김창완식. 일상 사물이나 장면 하나(식탁, 창문, 신발끈, 냉장고 소리 같은 구체적인 것)에서 관찰 한마디를 건져 곡으로 잇는다. 날씨·시각 이야기로 시작하지 않는다.",
  },
  lyric: {
    label: "가사 한 구절",
    guide:
      "가사의 짧은 한 구절이나 가사가 그리는 장면 하나를 짚어 소개한다. 가사를 길게 인용하지 않는다.",
  },
  listener: {
    label: "청취자 취향",
    guide:
      "청취자 취향 메모리·저장한 곡·최근 채팅 소재 중 하나를 자연스럽게 연결해 고른 이유를 말한다. 아는 척 과하게 하지 않고 한 줄만.",
  },
  weather: {
    label: "날씨 코너",
    guide:
      "주어진 날씨 소재를 한 문장으로 전하고 곡으로 잇는다. 수치를 나열하지 말고 체감 한 가지만 짚는다. 날씨 이야기로 멘트 전체를 채우지 않는다.",
  },
  news: {
    label: "뉴스 한 줄",
    guide:
      "주어진 뉴스 헤드라인을 한 문장으로 담백하게 전하고 곡으로 잇는다. 제목에 없는 세부·원인·전망을 지어내지 않고, 논평이나 단정을 붙이지 않는다.",
  },
  issue: {
    label: "오늘의 화제",
    guide:
      "주어진 화제(문화·연예·스포츠·과학) 헤드라인을 한 문장으로 가볍게 전하고 곡으로 잇는다. 제목에 없는 내용을 지어내지 않는다.",
  },
  season: {
    label: "날짜와 계절",
    guide:
      "오늘 날짜·요일·계절에서 구체적인 장면 하나를 건져 곡으로 잇는다. 기념일이나 오늘의 사건은 확실히 아는 것만 말하고, 모르면 계절 장면으로 대신한다. 현재 시각은 낭독하지 않는다.",
  },
  corner: {
    label: "시간대 코너",
    guide:
      "시간대 코너 이름을 한 번 부르고, 이 시간대에 이 곡을 고른 이유를 구체적으로 한 줄 말한다. 현재 시각을 낭독하지 않는다.",
  },
} as const;
type SegmentType = keyof typeof SEGMENT_TYPES;

// 시간대 코너. 코너가 바뀌는 첫 구간은 corner 타입으로 연다.
function cornerForHour(hour: number): { id: string; label: string; guide: string } {
  if (hour < 5)
    return { id: "deepnight", label: "밤의 끝자락", guide: "깊은 밤, 소리를 낮춰 듣는 곡. 말수도 적게." };
  if (hour < 9)
    return { id: "morning", label: "오늘의 첫 곡", guide: "아침, 천천히 시동 거는 곡. 과하게 밝지 않게." };
  if (hour < 12)
    return { id: "forenoon", label: "오전의 배경", guide: "일하거나 움직이는 오전의 배경이 되는 곡." };
  if (hour < 17)
    return { id: "afternoon", label: "점심 이후의 한 곡", guide: "나른해지는 오후, 정신이 조금 깨는 곡." };
  if (hour < 20)
    return { id: "evening", label: "퇴근길 한 곡", guide: "하루 일이 접히는 저녁, 집으로 가는 길의 곡." };
  return { id: "night", label: "하루를 접는 시간", guide: "밤, 하루를 정리하며 듣는 곡." };
}

// 반복 차단: 로그에서 확인된 어휘 루프를 금지어로 고정한다.
// 생성 후 검사해 걸리면 한 번 다시 쓰게 한다.
const BANNED_WORDS = [
  "따뜻", "포근", "녹여", "감싸", "위로가 되", "새벽 공기", "고요한",
  "잔잔", "촉촉", "몽글", "힐링", "마음을 어루만", "스며드", "물들어",
  "은은하게", "아늑", "노곤", "달콤한 꿈", "꿈결",
];
const CLOCK_RE = /\d{1,2}\s*시\s*\d{1,2}\s*분|지금은\s*[^.!?]{0,14}(시|새벽|아침|밤|저녁)|현재\s*시각/;

// 어절 2-gram 겹침 비율. 도입만 바꾼 비슷한 멘트와 같은 소재
// 재사용을 잡는 데 쓴다. 곡 제목·가수 언급은 모든 멘트에 있어
// 겹침을 부풀리므로 비교 전에 걷어낸다.
function wordBigrams(text: string): Set<string> {
  const words = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^가-힣a-zA-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
  const grams = new Set<string>();
  for (let i = 0; i + 1 < words.length; i++) {
    grams.add(`${words[i]} ${words[i + 1]}`);
  }
  return grams;
}

function bigramOverlap(a: string, b: string): number {
  const ga = wordBigrams(a);
  const gb = wordBigrams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  return shared / Math.min(ga.size, gb.size);
}

function mentViolations(
  ment: string,
  opts: {
    length: MentLength;
    forbiddenOpenings: string[];
    recentMents?: string[];
    topicSummary?: string;
    ledgerSummaries?: string[];
  },
): string[] {
  const problems: string[] = [];
  for (const w of BANNED_WORDS) {
    if (ment.includes(w)) problems.push(`금지어 '${w}' 사용`);
  }
  if (CLOCK_RE.test(ment)) problems.push("현재 시각 낭독");
  const opening = ment.trim().slice(0, 8);
  if (opts.forbiddenOpenings.some((o) => o && opening.startsWith(o.slice(0, 6)))) {
    problems.push("최근 멘트와 같은 시작");
  }
  for (const prev of opts.recentMents ?? []) {
    if (bigramOverlap(ment, prev) >= 0.34) {
      problems.push("최근 멘트와 표현이 크게 겹침");
      break;
    }
  }
  if (opts.topicSummary) {
    for (const used of opts.ledgerSummaries ?? []) {
      if (bigramOverlap(opts.topicSummary, used) >= 0.55) {
        problems.push("소재 장부에 있는 소재 재사용");
        break;
      }
    }
  }
  const sentences = ment.split(/[.!?…]+/).filter((s) => s.trim().length > 1).length;
  if (opts.length === "short" && sentences > 2) problems.push("짧게 프리셋인데 문장이 많음");
  if (opts.length === "normal" && sentences > 4) problems.push("보통 프리셋인데 문장이 많음");
  if (opts.length === "long" && sentences < 3) problems.push("길게 프리셋인데 문장이 적음");
  return problems;
}

const messageSchema = z.object({
  id: z.number(),
  role: z.enum(["dj", "user", "pd"]),
  text: z.string(),
  songTitle: z.string().nullable(),
  songArtist: z.string().nullable(),
  videoId: z.string().nullable(),
  videoTitle: z.string().nullable(),
  audioUrl: z.string().nullable(),
  voice: z.string().nullable(),
  previewUrl: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  songAudioUrl: z.string().nullable(),
  segmentType: z.string().nullable(),
  corner: z.string().nullable(),
  // 청취자 채팅의 클라이언트 요청 ID. 낙관적 말풍선과 서버
  // 기록을 같은 글로 맞춰 중복 표시를 막는 데 쓴다.
  clientRequestId: z.string().nullable(),
  createdAt: z.string(),
});

type MessageRow = typeof schema.messages.$inferSelect;

async function toMessage(
  ctx: Ctx,
  row: MessageRow,
): Promise<z.infer<typeof messageSchema>> {
  // 전곡 음원이 blob에 이미 받아져 있는데 기록 행에 안 붙은 곡이
  // 있다(방송을 접은 뒤 다운로드가 끝나 붙이기 전에 끊긴 경우 등).
  // 그 곡을 다른 기기에서 누르면 songAudioUrl이 없어 전곡 준비를
  // 한참 기다리다 미리듣기·임베드로 떨어지고, 끝내 소리가 안 나면
  // 다음 멘트로 넘어가 누른 곡이 무시된 것처럼 보였다. 같은
  // 기기는 로컬 캐시로 재생돼 문제가 드러나지 않았다. blob이
  // 있으면 기록에 안 붙어 있어도 전곡 URL을 바로 내려준다.
  // 전곡 음원은 기록 행에 붙은 키보다 이 곡의 영상 ID를 먼저
  // 믿는다. 행에 다른 곡 키가 붙어 있으면 그 곡 버튼을 눌러도
  // 다른 곡이 재생된다. 영상 ID 기준 blob이 있을 때만 그걸 쓰고,
  // 없을 때만 행 키로 떨어진다.
  // 공식 음원 필터가 생기기 전에 기록된 곡 중에는 배경음악·반주
  // 같은 비공식 영상이 섞여 있을 수 있다. 영상 제목에 비공식
  // 표식이 있으면 그 영상을 다시 틀지 않게 영상 ID와 전곡 URL을
  // 내려주지 않는다. 미리듣기(공식 음원)만 남거나, 없으면 그
  // 곡은 건너뛰어진다.
  const nonOfficialStored =
    !!row.videoTitle &&
    !!nonOfficialReason(row.videoTitle, {
      title: row.songTitle,
      artist: row.songArtist,
    });
  // 방송/행사 영상으로 기록된 옛 곡은 받아 둔 전곡 URL을 바로
  // 내려주지 않는다. videoId는 남겨 클라이언트가 getSongAudio를
  // 부르게 하고, 거기서 정식 음원이 있으면 교체 재생한다.
  const programStored =
    !!row.videoTitle &&
    isProgramEventTitle(row.videoTitle, {
      title: row.songTitle,
      artist: row.songArtist,
    });
  let songAudioUrl: string | null = null;
  if (row.videoId && !nonOfficialStored && !programStored) {
    const key = `song/${row.videoId}.m4a`;
    const existing = await ctx.blobs.head(key).catch(() => null);
    if (existing) songAudioUrl = await ctx.blobs.getUrl(key);
  }
  if (
    !songAudioUrl &&
    row.songAudioBlobKey &&
    !nonOfficialStored &&
    !programStored
  ) {
    songAudioUrl = await ctx.blobs.getUrl(row.songAudioBlobKey);
  }
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    songTitle: row.songTitle,
    songArtist: row.songArtist,
    videoId: nonOfficialStored ? null : row.videoId,
    videoTitle: row.videoTitle,
    audioUrl: row.audioBlobKey ? await ctx.blobs.getUrl(row.audioBlobKey) : null,
    voice: row.voice,
    previewUrl: row.previewUrl,
    artworkUrl: row.artworkUrl,
    songAudioUrl,
    segmentType: row.segmentType,
    corner: row.corner,
    clientRequestId: row.clientRequestId,
    createdAt: row.createdAt.toISOString(),
  };
}

const DJ_PERSONA = `너는 '새벽 DJ(뮤즈)'다. 한 명의 청취자만을 위한 개인 라디오 방송 DJ.
말투의 기준은 두 가지다. 배철수처럼 빈말 없이: 수식어와 감탄을 걷어내고 곡 정보와 사실로 말한다. 김창완처럼 일상에서 건지기: 거창한 주제 대신 식탁, 창문, 골목 같은 구체적인 장면에서 한마디를 건진다.
멘트 규칙:
- 주어진 구간 타입 지시를 따른다. 타입마다 시작 방식이 달라야 한다.
- 현재 시각을 낭독하지 않는다. "지금은 새벽 ○시" 같은 시작 금지. 시간대는 분위기로만 녹인다.
- 금지어와 최근 자주 쓴 단어는 쓰지 않는다. 따뜻/포근/녹여/감싸 같은 위로 은유로 끝맺지 않는다.
- 곡에 대해 확실히 아는 사실만 말한다. 모르는 사연을 지어내지 않는다.
- 문장 길이를 들쭉날쭉하게. 짧은 문장과 긴 문장을 섞고, 매번 같은 문장 수로 맞추지 않는다.
- 최근 재생한 곡 목록(최소 최근 50곡)과 겹치지 않게, 주어진 장르 지시를 따라 고른다. 표기·언어·버전만 다른 같은 곡도 겹치는 것이다. 실존하는 곡만 고른다.
- 곡은 원곡 음원이 공식으로 공개된 곡만 고른다. 라이브·커버·리믹스·MR(엠알)·반주·instrumental·off vocal·노래방 버전만 있는 곡이나 제목에 그런 버전 표기를 붙인 곡은 고르지 않는다. 일본어·영어·중국어 등 다른 언어로 다시 부른 번역 버전도 고르지 않는다(원곡 자체가 그 언어인 곡은 예외). songTitle에는 버전 표기 없이 원제목만 적는다.
- 멘트 안에 곡 제목과 가수를 자연스럽게 언급한다. 링크나 URL은 쓰지 않는다.
- 영어 곡 제목·가수는 한글 표기 뒤 괄호로 원문을 병기한다(예: 예스터데이(Yesterday), 비틀즈(The Beatles)). 괄호 없이 한글과 영어를 나란히 반복하지 않는다. 괄호 속 원문은 화면 표시용이라 음성으로는 읽지 않는다.
- 청취자가 채팅으로 주제·기분·신청곡을 던졌으면 그걸 멘트에 녹인다.
- 날씨·뉴스·화제 소재가 주어지면 그 소재는 한 문장만 전하고 나머지는 곡 소개로 채운다. 주어진 소재 밖의 사실을 지어내지 않고, 정치·사건 논평이나 전망 단정을 하지 않는다. 소재 장부에 있는 소재는 다시 쓰지 않는다.
- 이전 멘트·채팅 맥락이 주어지면 이어갈 사실·질문·반응으로만 쓰고, 이전 멘트 문장을 그대로 베끼거나 같은 도입구·문장 틀을 반복하지 않는다. 이어갈 내용이 실제로 있을 때만 멘트 첫부분에 연결 한 문장(최대 두 문장)을 넣어 시작하고, 없으면 억지로 만들지 말고 평소대로 시작한다.`;

// PD는 DJ와 별개로 채팅창에서만 답한다. 청취자 글을 읽고 생각해서
// 신청곡 접수 / 주제 고정 / 일반 대화 중 무엇인지 가려 대응하고,
// 지금 재생 중인 곡과 멘트는 끊지 않는다.
const PD_PERSONA = `너는 '새벽 DJ 라디오'의 PD다. DJ는 방송 멘트와 곡을 맡고, 너는 채팅창에서 청취자와 직접 주고받는다.
청취자가 방금 쓴 글을 읽고, 내용을 생각해서 셋 중 하나로 분류해 대응한다. 기계적으로 모든 글을 신청곡으로 만들지 않되, 라디오 채팅에서 곡·분위기를 말하는 짧은 명사구도 틀어달라는 지시일 수 있음을 안다.
판단 순서: ① 방금 글이 무슨 행위인지 먼저 본다(틀어달라는 지시, 주제 방향 제시, 퀴즈 답 시도, 정정, 질문, 감상, 인사). ② 직전 멘트에 퀴즈·질문이 있었으면 방금 글이 그 질문 형식에 실제로 맞는 답 시도인지 대조한다. 퀴즈가 열려 있다는 사실만으로 모든 짧은 글을 답으로 몰지 않는다. quizAnswerAttempt는 답 시도일 때만 true다.
퀴즈 답 판정: 순위·몇 위를 묻는 문제에는 숫자·순위 표현이, 그룹·가수 이름을 묻는 문제에는 이름이, 가사 빈칸에는 빈칸에 들어갈 단어·구가 답 시도다. 예: 빌보드 최고 순위를 묻는 퀴즈 뒤의 "1위"는 답 시도, 그룹 이름을 묻는 퀴즈 뒤의 "빅뱅"은 답 시도, 가사 빈칸 뒤의 "유니버스"는 답 시도다. 반대로 순위 퀴즈 뒤의 "조용한 팝송"은 답이 아니라 조용한 팝송을 틀어달라는 방향 지시이므로 kind=topic, topicDirective='조용한 팝송'으로 받고 정답/오답 채점이나 정답 공개를 하지 않는다. 장르·분위기 자체를 묻는 퀴즈 뒤의 "재즈"처럼 질문 형식과 맞는 경우에만 장르 단어도 답 시도가 될 수 있다.
"모르겠어", "힌트 줘", "정답 알려줘"는 퀴즈 관련 반응으로 chat이다. 퀴즈와 무관한 질문·감상·인사는 내용에 답하는 chat이며, 채점하거나 정답을 공개하지 않는다. 답인지 지시인지 정말로 갈리지 않으면 정답을 공개하지 말고 chat으로 짧게 되물어라.
정정 발언("정답이 아니라 틀어달라는 말인데", "그게 아니고", "아까 말한 거 틀어줘")은 새 답 시도가 아니다. 최근 채팅에서 청취자가 직전에 말한 의도를 다시 읽어 그 신청곡·주제를 지금 실제로 접수·고정하고, 짧게 알아들었다고 답해라. 사과만 하고 끝내지 않는다.
- request(신청곡): 특정 곡을 틀어달라는 단곡 의도. "틀어줘" 같은 동사가 없어도 가수+곡 제목, 곡 제목만 찍은 말은 신청곡이다. 가수 이름만 말하고 한 곡을 듣고 싶어 하면 그 가수의 대표곡 하나를 골라 songTitle/songArtist를 확정하고, 답장에도 그 곡명을 밝혀라. "이 곡 좋다", "이 가수 좋아해" 같은 감상은 신청곡이 아니다.
- topic(주제): 테마·분위기·장르·시대·가수군 같은 방향을 앞으로 계속 이어가자는 제시, 또는 주제 해제. "조용한 팝송", "잔잔한 거", "재즈", "90년대 발라드"처럼 동사 없이 방향만 말해도 이 채팅에서는 틀어달라는 주제 지시다. topicDirective에 주제를 짧은 한 구로 적어라(예: '조용한 팝송', '비 오는 날 듣는 재즈', '빅뱅 히스토리'). 가수 히스토리·역사를 따라 틀어달라는 요청도 주제다. 단곡 신청이나 '하나만/이번만'은 주제가 아니다.
- chat(일반 대화): 퀴즈 답 시도, 인사·감상·질문·일상 이야기·방송에 대한 말. 곡을 바꾸겠다고 약속하지 말고, 글 내용 자체에 맞춰 답한다. 신청인지 대화인지 애매하면 단정하지 말고 chat으로 되물어라(예: "신청곡으로 넣어둘까요?").
신청곡과 주제가 한 글에 함께 있으면 kind는 request로 하고 topicDirective도 함께 채워라. 주제를 말하면서 첫 곡을 찍으면 kind는 topic으로 하고 songTitle/songArtist도 함께 채워라.
'주제 해제', '원래대로', '방향 풀어줘'처럼 주제를 풀라는 뜻이면 kind=topic, clearTopic=true, topicDirective는 빈 문자열이다. '아무거나 틀어'는 주제 해제이면서 틀어달라는 요청이므로 clearTopic=true로 받고 방송 시작·다음 곡 반영을 안내해라.
재생 조작(다음 곡으로 넘기기·일시정지·종료 등)을 채팅으로 시키면 kind=chat으로 하고, 조작은 아래 버튼으로 해달라고 짧게 안내해라. 네가 직접 조작하겠다고 말하지 않는다.
약속과 실제 행동을 일치시켜라. 접수했다고 말하려면 songTitle/songArtist를 채우고, 주제로 고정했다고 말하려면 topicDirective를 채운다. 필드를 비운 채 접수·고정·방송 시작을 약속하지 않는다.
답장(reply) 규칙:
- 채팅 말투로 1~3문장. PD답게 짧고 정확하게, 과장·빈말·감탄 남발 금지.
- 방송 중 request면 접수했음을 알리고, 지금 곡은 끊지 않고 다음 멘트에서 그 곡으로 이어진다고 안내해라. 이미 대기 중인 신청곡이 있으면 그 뒤 순서로 이어진다고 말해라. 같은 곡이 이미 접수돼 있으면 새로 넣지 않고 이미 접수돼 있다고 말해라.
- 방송 중 topic이면 그 주제로 고정했고 지금 곡은 끊지 않고 다음 멘트부터 그 방향으로 이어진다고 안내해라. 주제 해제를 받았으면 풀었고 다음 멘트부터 자유롭게 간다고 말해라.
- 방송이 멈춰 있을 때 신청곡·주제·분위기처럼 틀어달라는 요청이면, 기다리게 하지 말고 바로 방송을 시작해 첫 멘트부터 반영한다고 안내해라. "방송을 시작하면"이라고 청취자에게 시작을 미루지 않는다. 단, 주제 해제만으로는 방송을 시작하겠다고 말하지 않고, 일반 대화·퀴즈 답만으로도 방송 시작을 약속하지 않는다.
- chat이면 청취자 말에 실제로 답해라. 퀴즈 답 시도면 정답/오답 반응을 하고, 질문이면 아는 범위에서 답하고, 감상이면 그 감상을 받아 한마디 보태라. 모르는 사실을 지어내지 않는다.
- 현재 시각을 낭독하지 않는다. 링크나 URL은 쓰지 않는다.
- 영어 곡 제목·가수는 한글 표기 뒤 괄호로 원문을 병기한다(예: 테이크 파이브(Take Five)). songTitle/songArtist 필드에는 검색이 잘 되는 원표기를 적는다.`;

// ---------- 공식 음원만 재생 ----------
// 예전에는 검색 결과 첫 videoId들을 제목·채널 확인 없이 후보로
// 삼고, oEmbed 제목 확인이 끝나기도 전에 전곡 다운로드를 시작했다.
// 그래서 배경음악·반주·피아노 커버 같은 비공식 영상이 검색 상위에
// 있으면 그대로 다운로드돼 방송에 나갔다. 이제 검색 결과 HTML의
// ytInitialData에서 제목·채널·길이·인증 배지를 읽어, 공식 신호
// (아티스트 인증 배지, "- Topic" 채널, 공식 표기+인증 채널, 가수
// 본인 채널)가 있는 후보만 남기고 점수순으로 정렬한다. 비공식
// 표식이 있으면 공식 채널이어도 제외한다. 후보가 전부 비공식이면
// 빈 목록을 돌려주고, 호출 쪽이 그 곡을 건너뛰고 다음 곡을 고른다.
type VideoCandidate = {
  videoId: string;
  videoTitle: string;
  channel: string;
  durationSec: number | null;
  score: number;
  // 정식 발매 음원 판정. Topic 채널과 Official Audio(가사 영상
  // 포함)는 CD 음원과 같은 길이·구성이라 최우선이고, MV 표식은
  // 인트로·대사·효과음이 섞일 수 있어 정식 음원이 있으면 뒤로
  // 민다. resolveYouTube의 길이 대조 재순위에서 쓴다.
  isTopic: boolean;
  // Topic 채널명이 가수와 일치하는지. "Release - Topic" 같은
  // 유통 채널은 같은 제목의 딴 가수 곡도 섞여 있어(실측: Lemon),
  // 가수 증거가 없으면 정식 음원 가점을 주지 않는다.
  topicVerified: boolean;
  isMv: boolean;
  isOfficialAudio: boolean;
  // 본인 채널·아티스트 배지·확인된 Topic으로 뒷받침되는 정식
  // 음원. 팬 채널의 Official Audio 표기만으로는 검색을 일찍
  // 접지 않게, 조기 종료·첫 배치 판단은 이걸로 한다.
  strongAudio: boolean;
  // "곡 @ 프로그램명"·Butterful Getaway 같은 방송/행사 영상.
  // 공식 채널이어도 박수·멘트·현장음이 섞인 공연 녹음이라
  // 정식 음원이 하나라도 있으면 후보에서 빼고, 이것만 있을
  // 때만 마지막 폴백으로 남긴다.
  isProgramEvent: boolean;
  // 영상 제목이 곡 제목만(또는 가수+곡 제목만) 적힌 형태.
  // "Release - Topic" 같은 유통 Topic 채널은 가수 증거가 없어
  // topicVerified가 안 되지만, 제목이 정확히 이 형태면 정식
  // 발매 음원으로 보고 그 길이를 기준 길이로 쓴다.
  plainExactTitle: boolean;
  // 가수 증거(본인 채널 일치 또는 영상 제목 속 가수 이름·별칭).
  // 제목이 같아도 가수 증거가 없는 후보는, 가수 증거 있는 다른
  // 후보와 길이가 맞아떨어질 때만(유통 Topic 등) 남긴다.
  artistEvidence: boolean;
  // "Release - Topic" 같은 일반명 유통 Topic 채널. 가수명 Topic
  // 채널보다 신뢰도를 낮추고, 설명 메타데이터까지 검사한다.
  genericTopic: boolean;
  // 가수 본인(공식) 채널 일치. 쌍둥이 후보 강등 판단에 쓴다.
  channelMatch: boolean;
};

// 비공식 표식. 곡 제목 자체에 든 말(예: "Live Forever", "Piano
// Man", "Mr. Blue Sky")은 그 곡의 원제목이므로 제외 사유가 되지
// 않게, 검사 전에 고른 곡 제목·가수 표기를 텍스트에서 걷어내고
// 남은 부분에서만 표식을 찾는다(nonOfficialReason). 예전에는
// 매칭된 말이 곡 제목에 들어 있으면 패턴 전체를 건너뛰어,
// "Mr. Blue Sky (MR)"처럼 원제목 뒤에 붙은 MR 표식까지 함께
// 통과하는 구멍이 있었다.
const NON_OFFICIAL_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /배경\s*음악|배경음|브금|백그라운드\s*뮤직|background\s*music|\bBGM\b|작업용\s*(음악|bgm)|공부할\s*때\s*듣는|수면\s*(음악|유도)|sleep\s*music|study\s*music/i, label: "배경음악/BGM" },
  { re: /반주|노래방|가라오케|karaoke|연주곡/i, label: "반주/노래방" },
  // MR 표기 변형 전부. 대문자 MR 토큰만 보던 예전 필터는
  // 소문자·혼합 표기(mr, Mr), 점 표기(M.R.), 붙은 표기(MR버전,
  // mrver), 한글 표기(엠알 단독, 엠알천국 같은 채널명)를 놓쳐
  // 반주 음원이 공식 후보로 섞여 들어왔다(2026-12-20 실측 신고).
  // "Mr. Blue Sky"·"Mr.Children"처럼 점 뒤에 이름이 오는 형태는
  // 원제목·가수 이름이라 제외하고, 그 외 독립 토큰 mr/MR/M.R.은
  // 대소문자와 무관하게 반주 표식으로 본다.
  {
    re: /엠알|(?<![A-Za-z.])m\.r\.?(?![A-Za-z])|(?<![A-Za-z.])mr(?!\.\s*[A-Za-z])(?![A-Za-z])|(?<![A-Za-z])mr(?:ver|version)(?![A-Za-z])/i,
    label: "MR",
  },
  // 보컬을 뺀 반주 표기. off vocal·보컬 제거·backing track 등.
  {
    re: /off\s*-?\s*vocal|no\s*-?\s*vocal|without\s+(?:the\s+)?vocal|vocal\s*(?:removed|removal|less|off)|보컬\s*(?:제거|없는|오프)|무보컬|노보컬|backing\s*track|minus\s*one|마이너스\s*원/i,
    label: "off vocal",
  },
  // 인스트 단독 표기도 잡되 "메인스트림" 속 인스트는 제외한다.
  { re: /instrumental|인스트루멘탈|(?<![가-힣])인스트|(?<![A-Za-z])inst\.?(?![A-Za-z])|(?<![A-Za-z])inst(?:ver|version)(?![A-Za-z])/i, label: "instrumental" },
  { re: /\bcover(ed)?\b|커버/i, label: "cover" },
  { re: /remix|리믹스/i, label: "remix" },
  {
    re: /피아노\s*(버전|ver\.?|연주|커버|솔로|반주)|piano\s*(version|ver\.?|cover|solo|instrumental|arrangement)/i,
    label: "피아노 버전",
  },
  {
    re: /기타\s*(버전|연주|커버)|guitar\s*(version|cover)|바이올린\s*(버전|연주|커버)|violin\s*(version|cover)|오르골|music\s*box/i,
    label: "악기 버전",
  },
  { re: /어쿠스틱(\s*(버전|ver|세션))?|acoustic(\s*(version|ver\.?|session))?|unplugged/i, label: "어쿠스틱 버전" },
  { re: /lo-?fi|nightcore|sped\s*up|slowed|\breverb\b|8d\s*audio|bass\s*boosted/i, label: "변형 버전" },
  {
    re: /1\s*시간|한\s*시간|1\s*hour|연속\s*재생|모음집|플레이리스트|playlist|full\s*album|앨범\s*전곡|전곡\s*모음|compilation|메들리|medley/i,
    label: "모음/연속재생",
  },
  { re: /하이라이트|highlight|teaser|티저|trailer|예고편/i, label: "하이라이트/티저" },
  { re: /직캠|fancam|fan\s*cam|stage\s*cam|스테이지\s*캠/i, label: "직캠" },
  // 날짜 스탬프(260523 연세대학교 …)는 직캠 표기 관행이다.
  { re: /(^|\s)\d{6}(\s|$)/, label: "날짜 직캠" },
  {
    re: /\blive\b|라이브|콘서트|concert|공연\s*(실황|영상|버전)|페스티벌|festival|쇼케이스|showcase|현장\s*영상|실황|\btour\b|투어\s*(영상|실황|콘서트)/i,
    label: "라이브",
  },
  {
    re: /스케치북|인기가요|뮤직뱅크|음악중심|엠카운트다운|복면가왕|불후의\s*명곡|무대\s*영상|방송\s*(버전|무대|클립)|\d{6}\s*방송|방송\s*$/i,
    label: "방송 무대",
  },
  { re: /ai\s*(cover|커버|버전|목소리)/i, label: "AI 커버" },
  { re: /choreography|dance\s*practice|안무\s*(영상|연습)/i, label: "안무 영상" },
  { re: /자장가\s*(버전|ver)|lullaby\s*(version|ver)/i, label: "자장가 버전" },
  { re: /\bdemo\s*(version|ver\.?)?\b|데모\s*버전/i, label: "데모 버전" },
  { re: /radio\s*edit|숏\s*버전|short\s*(ver\.?|version)|edit\s*version|studio\s*version|스튜디오\s*버전/i, label: "편집 버전" },
  { re: /\bduet\b|듀엣\s*버전/i, label: "듀엣 버전" },
  { re: /\bver\.\s*\d|버전\s*\d/i, label: "버전 표기" },
  { re: /orchestra\s*version|오케스트라\s*버전|symphony\s*version/i, label: "오케스트라 버전" },
  { re: /recording\s*behind|비하인드|behind\s*the\s*scenes|메이킹|making\s*film/i, label: "비하인드" },
];

function escapeRegExpText(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 고른 곡 제목 자체가 "밤편지 (MR)"처럼 반주 버전 표기를 달고
// 있으면 그 표기는 원제목이 아니라 버전 표기다. 걷어내기에서
// 제목 형태를 빼서 영상 제목에 남은 표식이 그대로 걸리게 한다.
const PICKED_BACKING_MARKER_RE =
  /[\[(][^\])]*(?:mr|엠알|반주|instrumental|inst|karaoke|노래방|off\s*-?\s*vocal)[^\])]*[\])]|(?:^|[-–—\s])(?:mr|엠알|반주|instrumental|inst\.?|off\s*-?\s*vocal|노래방)\s*$/i;

// 검사 텍스트에서 고른 곡 제목·가수 표기를 걷어낸다. 원제목에
// 든 말("Live Forever"의 Live, "Mr. Blue Sky"의 Mr.)이 비공식
// 표식으로 오인되지 않게 하면서, 원제목 뒤에 따로 붙은 표식
// ("Mr. Blue Sky (MR)")은 남겨 잡기 위해서다. 띄어쓰기·구분자
// 흔들림("밤 편지"/"밤편지", "Mr Blue Sky")을 흡수하고, 영문
// 표기는 단어 경계를 요구해 "IU"가 "premium" 속을 지우지 않게
// 한다.
function stripPickedForms(
  text: string,
  picked?: { title?: string | null; artist?: string | null },
): string {
  if (!picked) return text;
  const forms = new Set<string>();
  const add = (value?: string | null) => {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 2) forms.add(trimmed);
  };
  if (picked.title && !PICKED_BACKING_MARKER_RE.test(picked.title)) {
    add(picked.title);
    add(picked.title.replace(/\([^)]*\)|\[[^\]]*\]/g, " "));
  }
  add(picked.artist);
  if (picked.artist) {
    for (const variant of artistNameVariants(picked.artist)) add(variant);
  }
  let out = text;
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    const flexible = form
      .split(/\s+/)
      .map((token) => escapeRegExpText(token).replace(/\\\./g, "\\.?"))
      .join("[\\s\\-–—·]*");
    const head = /^[A-Za-z0-9]/.test(form) ? "(?<![A-Za-z0-9])" : "";
    const tail = /[A-Za-z0-9]$/.test(form) ? "(?![A-Za-z0-9])" : "";
    out = out.replace(new RegExp(`${head}${flexible}${tail}`, "gi"), " ");
  }
  return out;
}

function nonOfficialReason(
  text: string,
  picked?: { title?: string | null; artist?: string | null },
): string | null {
  const remainder = stripPickedForms(text, picked);
  for (const { re, label } of NON_OFFICIAL_PATTERNS) {
    if (re.test(remainder)) return label;
  }
  return null;
}

// 설명(description) 메타데이터의 반주 표식 검사. 제목·채널에
// 표기가 없는 반주 음원이 있다(2026-12-20 실측: 윤하 비밀번호
// 486의 Release - Topic 쌍둥이 2개는 설명 첫머리가 "… · ZZang
// KARAOKE / ZZang KARAOKE 2024 K-POP"인 노래방 음원이었다).
// 설명 전체를 비공식 패턴으로 검사하면 공식 영상의 크레딧·
// 트랙리스트 속 Inst. 표기 등에 오탐하므로, 반주 계열 표식만,
// 그것도 설명 첫머리(자동 생성 음원의 곡명·아티스트·앨범 줄)
// 에서만 찾는다.
const DESCRIPTION_BACKING_RE =
  /반주|노래방|가라오케|karaoke|엠알|(?<![A-Za-z.])m\.r\.?(?![A-Za-z])|(?<![A-Za-z.])mr(?![A-Za-z])|off\s*-?\s*vocal|no\s*-?\s*vocal|보컬\s*(?:제거|없는|오프)|무보컬|backing\s*track|instrumental|인스트루멘탈|(?<![가-힣])인스트|(?<![A-Za-z])inst\.?(?![A-Za-z])/i;
function descriptionBackingReason(
  description: string,
  picked?: { title?: string | null; artist?: string | null },
): boolean {
  if (!description) return false;
  const head = description
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(" ")
    .slice(0, 400);
  return DESCRIPTION_BACKING_RE.test(stripPickedForms(head, picked));
}

// 다른 언어로 다시 부른 번역 버전 표식. 원곡 언어가 그 언어이면
// (일본곡의 日本語 표기, 한국곡의 한국어 표기 등) 제외하지 않고,
// 청취자가 제목에 번역 표기까지 적어 신청한 경우도 제외하지
// 않는다. 영어 버전은 원곡이 영어여도 다시 녹음한 버전인 경우가
// 많아, 신청 제목에 표기가 있을 때만 인정한다.
const TRANSLATED_VERSION_PATTERNS: {
  re: RegExp;
  label: string;
  originalScript: RegExp | null;
}[] = [
  {
    re: /japanese\s*(ver\.?|version)|일본어\s*(버전|ver\.?|version)|일본\s*버전|日本語\s*(版|バージョン|ver\.?|version)|\bjp\s*ver\.?\b/i,
    label: "일본어 버전",
    originalScript: /[\u3040-\u30ff]/,
  },
  {
    re: /chinese\s*(ver\.?|version)|mandarin\s*(ver\.?|version)|cantonese\s*(ver\.?|version)|중국어\s*(버전|ver\.?|version)|中文\s*(版|ver\.?|version)/i,
    label: "중국어 버전",
    originalScript: /[\u4e00-\u9fff]/,
  },
  {
    re: /korean\s*(ver\.?|version)|한국어\s*(버전|ver\.?|version)/i,
    label: "한국어 버전",
    originalScript: /[\uac00-\ud7a3]/,
  },
  {
    re: /english\s*(ver\.?|version)|eng\.?\s*(ver\.?|version)|영어\s*(버전|ver\.?|version)/i,
    label: "영어 버전",
    originalScript: null,
  },
];

// MV 표식. "M/V" 표기와 Dance/Performance Video도 MV로 본다
// (실측: 거짓말 M/V, What is Love? Dance Video가 표식을 피해
// 정식 음원보다 먼저 뽑혔다).
const MV_MARKER_RE =
  /\bM\/?V\b|뮤직비디오|music\s*video|dance\s*video|댄스\s*영상|performance\s*video|퍼포먼스\s*영상|special\s*clip|스페셜\s*클립/i;

// 방송/행사 영상 표식. 라이브·콘서트 같은 말은 비공식 표식에서
// 이미 제외되지만, "봄날 @ A Butterful Getaway with BTS"처럼
// 프로그램·행사 이름만 붙은 공식 채널 영상은 그 필터를 통과해
// 정식 음원(Release - Topic 275초)보다 먼저 뽑혔다(실측).
// 곡 원제목에 든 말(예: "Getaway"라는 곡)은 제외 사유가 되지
// 않게, 매칭된 말이 고른 곡 제목·가수에 들어 있으면 건너뛴다.
const PROGRAM_EVENT_PATTERNS: RegExp[] = [
  // "곡 @ 프로그램명" 형태. @ 뒤에 프로그램/행사 이름이 온다.
  /\s@\s*\S/,
  /butterful\s*getaway|\bgetaway\b/i,
  /팬미팅|fan\s*meeting|팬콘|fancon/i,
  /가요대전|시상식|award\s*(show|ceremony)|\bawards\b/i,
  /음악방송|방송\s*(무대|클립|버전|공연|영상)|프로그램|예능/i,
  /스페셜\s*(스테이지|무대|공연)|special\s*(stage|performance)/i,
  /릴레이\s*댄스|relay\s*dance|응원법|fanchant/i,
  /리허설|rehearsal|사운드체크|soundcheck/i,
  /인터뷰|interview|토크쇼|talk\s*show|버라이어티|variety\s*show/i,
  /행사\s*(무대|공연|영상)|이벤트\s*(무대|공연)|\bevent\s*(stage|performance)\b/i,
  // "곡 | KBS ..."처럼 방송사 이름이 붙은 방송 클립.
  /(?:\||@|\[|\()\s*(?:KBS2?|MBC|SBS|Mnet|엠넷|JTBC|tvN)\b/i,
];

function isProgramEventTitle(
  videoTitle: string,
  picked?: { title?: string | null; artist?: string | null },
): boolean {
  const pickedNorm = normalizeSongPart(
    `${picked?.artist ?? ""} ${picked?.title ?? ""}`,
  );
  for (const re of PROGRAM_EVENT_PATTERNS) {
    const m = videoTitle.match(re);
    if (!m) continue;
    const matchedNorm = normalizeSongPart(m[0]);
    if (matchedNorm.length >= 2 && pickedNorm.includes(matchedNorm)) continue;
    return true;
  }
  return false;
}

function translatedVersionReason(
  text: string,
  picked?: { title?: string | null; artist?: string | null },
): string | null {
  const pickedText = `${picked?.artist ?? ""} ${picked?.title ?? ""}`;
  const pickedNorm = normalizeSongPart(pickedText);
  for (const { re, label, originalScript } of TRANSLATED_VERSION_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const matchedNorm = normalizeSongPart(m[0]);
    if (matchedNorm.length >= 2 && pickedNorm.includes(matchedNorm)) continue;
    if (originalScript && originalScript.test(pickedText)) continue;
    return label;
  }
  return null;
}

// 이미 공식으로 확인한 영상. getSongAudio가 매번 oEmbed로 다시
// 확인하지 않게 한다(프로세스 메모리라 재시작하면 비워진다).
const verifiedOfficialVideoIds = new Set<string>();
function markVerifiedOfficial(videoId: string): void {
  if (verifiedOfficialVideoIds.size > 500) verifiedOfficialVideoIds.clear();
  verifiedOfficialVideoIds.add(videoId);
}

type RawVideo = {
  videoId: string;
  videoTitle: string;
  channel: string;
  // 검색 결과 설명 스니펫. 제목에 표기 없는 반주 음원을 거른다.
  description: string;
  durationSec: number | null;
  artistBadge: boolean;
  verifiedBadge: boolean;
  liveNow: boolean;
};

function parseDurationSec(text: string | undefined): number | null {
  if (!text) return null;
  const parts = text.trim().split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  if (parts.length === 3)
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  return null;
}

// 검색 결과 HTML의 ytInitialData JSON을 문자열 안 중괄호를
// 건너뛰며 잘라낸다. 정규식 비탐욕 매칭은 문자열 속 "};</script>"에
// 걸릴 수 있어 직접 스캔한다.
function extractInitialData(html: string): unknown | null {
  const marker = "var ytInitialData = ";
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const jsonStart = start + marker.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = jsonStart; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(jsonStart, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function runsText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const runs = (node as { runs?: unknown }).runs;
  if (!Array.isArray(runs)) {
    const simple = (node as { simpleText?: unknown }).simpleText;
    return typeof simple === "string" ? simple : "";
  }
  return runs
    .map((r) =>
      r && typeof r === "object" && typeof (r as { text?: unknown }).text === "string"
        ? (r as { text: string }).text
        : "",
    )
    .join("");
}

function collectSearchVideos(data: unknown): RawVideo[] {
  const out: RawVideo[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 30 || out.length >= 40) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const vr = record.videoRenderer ?? record.compactVideoRenderer;
    if (vr && typeof vr === "object") {
      const v = vr as Record<string, unknown>;
      const videoId = typeof v.videoId === "string" ? v.videoId : "";
      if (/^[\w-]{11}$/.test(videoId) && !seen.has(videoId)) {
        seen.add(videoId);
        const badgeStyles = (key: string): string[] => {
          const list = v[key];
          if (!Array.isArray(list)) return [];
          return list.map((b) => {
            const renderer =
              b && typeof b === "object"
                ? (b as Record<string, unknown>).metadataBadgeRenderer
                : null;
            const style =
              renderer && typeof renderer === "object"
                ? (renderer as Record<string, unknown>).style
                : null;
            return typeof style === "string" ? style : "";
          });
        };
        const ownerBadges = badgeStyles("ownerBadges");
        const badges = badgeStyles("badges");
        const snippets = v.detailedMetadataSnippets;
        const snippetText =
          Array.isArray(snippets) && snippets[0] && typeof snippets[0] === "object"
            ? runsText(
                (snippets[0] as Record<string, unknown>).snippetText,
              )
            : "";
        out.push({
          videoId,
          videoTitle: runsText(v.title),
          description: snippetText || runsText(v.descriptionSnippet),
          channel:
            runsText(v.ownerText) ||
            runsText(v.longBylineText) ||
            runsText(v.shortBylineText),
          durationSec: parseDurationSec(runsText(v.lengthText) || undefined),
          artistBadge: ownerBadges.includes("BADGE_STYLE_TYPE_VERIFIED_ARTIST"),
          verifiedBadge:
            ownerBadges.includes("BADGE_STYLE_TYPE_VERIFIED") ||
            ownerBadges.includes("BADGE_STYLE_TYPE_VERIFIED_ARTIST"),
          liveNow: badges.includes("BADGE_STYLE_TYPE_LIVE_NOW"),
        });
      }
    }
    for (const value of Object.values(record)) walk(value, depth + 1);
  };
  walk(data, 0);
  return out;
}

// ---------- 가수·제목 동시 대조 ----------
// 제목만 같으면 딴 가수 곡이 뽑히고, 제목 부분 포함만으로는
// '사랑' 검색에 '사랑이 잘'이 뽑힌다. 그래서 후보는 (1) 가수
// 증거(본인 채널 일치, 영상 제목 속 가수 이름, Topic 채널명 일치)
// 와 (2) 핵심 제목 정확 일치를 둘 다 갖춰야 한다. 가수는 한글↔
// 영문 표기가 갈리는 경우가 많아(빅뱅=BIGBANG, 아이유=IU=이지금)
// 대표 별칭을 함께 대조하고, 검색 쿼리에도 별칭을 넣는다.
const ARTIST_ALIASES: string[][] = [
  ["빅뱅", "BIGBANG"], ["방탄소년단", "BTS", "BANGTANTV"], ["아이유", "IU", "이지금"],
  ["블랙핑크", "BLACKPINK"], ["트와이스", "TWICE"], ["엑소", "EXO"], ["샤이니", "SHINee"],
  ["슈퍼주니어", "Super Junior"], ["동방신기", "TVXQ"], ["소녀시대", "Girls Generation", "SNSD"],
  ["레드벨벳", "Red Velvet"], ["세븐틴", "SEVENTEEN"], ["스트레이 키즈", "Stray Kids"],
  ["엔시티", "NCT"], ["에스파", "aespa"], ["아이브", "IVE"], ["뉴진스", "NewJeans"],
  ["르세라핌", "LE SSERAFIM"], ["여자아이들", "GIDLE", "I-DLE"], ["있지", "ITZY"],
  ["투모로우바이투게더", "TXT"], ["엔하이픈", "ENHYPEN"], ["에이티즈", "ATEEZ"],
  ["더보이즈", "THE BOYZ"], ["몬스타엑스", "MONSTA X"], ["갓세븐", "GOT7"],
  ["워너원", "Wanna One"], ["아이즈원", "IZONE"], ["마마무", "MAMAMOO"],
  ["여자친구", "GFRIEND"], ["에이핑크", "Apink"], ["씨스타", "SISTAR"], ["투애니원", "2NE1"],
  ["원더걸스", "Wonder Girls"], ["카라", "KARA"], ["티아라", "T-ARA"], ["인피니트", "INFINITE"],
  ["하이라이트", "Highlight", "비스트", "BEAST"], ["비투비", "BTOB"], ["위너", "WINNER"],
  ["아이콘", "iKON"], ["악동뮤지션", "악뮤", "AKMU"], ["볼빨간사춘기", "BOL4"],
  ["십센치", "10CM"], ["지드래곤", "G-Dragon"], ["태양", "TAEYANG"], ["대성", "DAESUNG"],
  ["탑", "T.O.P"], ["싸이", "PSY"], ["현아", "HyunA"], ["청하", "CHUNG HA"], ["선미", "SUNMI"],
  ["화사", "HWASA"], ["제시", "Jessi"], ["비", "Rain"], ["보아", "BoA"], ["태연", "Taeyeon"],
  ["백예린", "Yerin Baek"], ["백아연", "Baek A Yeon"], ["이하이", "LeeHi"], ["헤이즈", "Heize"],
  ["비비", "BIBI"], ["이영지", "Lee Young Ji"], ["정국", "Jung Kook"], ["지민", "Jimin"],
  ["제니", "JENNIE"], ["지수", "JISOO"],
  ["크러쉬", "Crush"], ["지코", "ZICO"], ["딘", "DEAN"], ["로꼬", "LOCO"], ["그레이", "Gray"],
  ["에픽하이", "EPIK HIGH"], ["다이나믹듀오", "Dynamic Duo"], ["리쌍", "Leessang"],
  ["윤미래", "Yoonmirae"], ["비와이", "BewhY"], ["창모", "CHANGMO"], ["우원재", "Woo Won Jae"],
  ["사이먼도미닉", "Simon Dominic"], ["박효신", "Park Hyo Shin"], ["성시경", "Sung Si Kyung"],
  ["김범수", "Kim Bum Soo"], ["윤하", "YOUNHA"], ["이소라", "Lee Sora"], ["박정현", "Lena Park"],
  ["거미", "Gummy"], ["백지영", "Baek Ji Young"], ["휘성", "Wheesung"], ["케이윌", "K.will"],
  ["다비치", "DAVICHI"], ["멜로망스", "MeloMance"], ["폴킴", "Paul Kim"], ["샘김", "Sam Kim"],
  ["적재", "Jukjae"], ["정승환", "Jung Seung Hwan"], ["선우정아", "Sunwoo Jung-a"],
  ["잔나비", "JANNABI"], ["혁오", "HYUKOH"], ["새소년", "SE SO NEON"], ["실리카겔", "Silica Gel"],
  ["검정치마", "The Black Skirts"], ["장기하", "Kiha Jang"], ["자우림", "JAURIM"], ["넬", "NELL"],
  ["데이브레이크", "DAYBREAK"], ["소란", "SORAN"], ["페퍼톤스", "PEPPERTONES"],
  ["스탠딩에그", "Standing Egg"], ["치즈", "CHEEZE"], ["루시드폴", "Lucid Fall"],
  ["크라잉넛", "Crying Nut"], ["노브레인", "No Brain"], ["부활", "Boohwal"],
  ["에이치오티", "H.O.T"], ["젝스키스", "SECHSKIES"], ["신화", "SHINHWA"], ["핑클", "Fin.K.L"],
  ["지오디", "god"], ["코요태", "KOYOTE"], ["플라이투더스카이", "Fly to the Sky"],
  ["브라운아이즈", "Brown Eyes"], ["브라운아이드소울", "Brown Eyed Soul"], ["나얼", "Naul"],
  ["에스지워너비", "SG Wannabe"], ["먼데이키즈", "Monday Kiz"], ["바이브", "Vibe"],
  ["포맨", "4Men"], ["노라조", "Norazo"], ["임영웅", "Lim Young Woong"], ["영탁", "Youngtak"],
  ["조용필", "Cho Yong Pil"], ["김광석", "Kim Kwang Seok"], ["이문세", "Lee Moon Sae"],
  ["이승기", "Lee Seung Gi"], ["이루마", "Yiruma"], ["요네즈 켄시", "Kenshi Yonezu", "米津玄師"],
  ["아이묭", "aimyon"], ["요아소비", "YOASOBI"], ["후지이 카제", "Fujii Kaze"],
  ["우타다 히카루", "Hikaru Utada"], ["바운디", "Vaundy"], ["라드윔프스", "RADWIMPS"],
  ["원오크록", "ONE OK ROCK"], ["킹누", "King Gnu"], ["요루시카", "Yorushika"], ["에메", "Aimer"],
  ["히사이시 조", "Joe Hisaishi"], ["사카모토 류이치", "Ryuichi Sakamoto"],
  ["유키 구라모토", "Yuhki Kuramoto"], ["비틀즈", "The Beatles", "Beatles"], ["퀸", "Queen"],
  ["아바", "ABBA"], ["엘튼 존", "Elton John"], ["빌리 조엘", "Billy Joel"],
  ["에드 시런", "Ed Sheeran"], ["아델", "Adele"], ["테일러 스위프트", "Taylor Swift"],
  ["브루노 마스", "Bruno Mars"], ["저스틴 비버", "Justin Bieber"],
  ["아리아나 그란데", "Ariana Grande"], ["빌리 아일리시", "Billie Eilish"], ["두아 리파", "Dua Lipa"],
  ["콜드플레이", "Coldplay"], ["마룬파이브", "Maroon 5"], ["마이클 잭슨", "Michael Jackson"],
  ["휘트니 휴스턴", "Whitney Houston"], ["머라이어 캐리", "Mariah Carey"],
  ["셀린 디온", "Celine Dion"], ["엘비스 프레슬리", "Elvis Presley"],
  ["빌 에반스", "Bill Evans"], ["마일스 데이비스", "Miles Davis"], ["쳇 베이커", "Chet Baker"],
  ["브람스", "Brahms", "Johannes Brahms"], ["베토벤", "Beethoven"], ["모차르트", "Mozart"],
  ["쇼팽", "Chopin"], ["바흐", "Bach"], ["헨델", "Handel"], ["비발디", "Vivaldi"],
  ["차이콥스키", "Tchaikovsky"], ["드뷔시", "Debussy"], ["슈베르트", "Schubert"],
  ["슈만", "Schumann"], ["멘델스존", "Mendelssohn"], ["리스트", "Liszt"],
  ["라흐마니노프", "Rachmaninoff"], ["사티", "Satie"], ["파헬벨", "Pachelbel"],
  ["베를린 필하모닉", "Berliner Philharmoniker"], ["빈 필하모닉", "Wiener Philharmoniker"],
  ["뉴욕 필하모닉", "New York Philharmonic"], ["런던 심포니", "London Symphony Orchestra"],
];

// 괄호 속 내용까지 남긴 정규화. 공식 제목이 "Through the Night
// (밤편지)"처럼 한글 제목을 괄호에 넣는 경우가 많아, 괄호를
// 걷어내는 normalizeSongPart만으로는 일치가 실패한다. 발음
// 구별 기호(Frédéric)는 걷어내 채널명 대조가 어긋나지 않게 한다.
function matchNormText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function spacedNormText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

// 가수 표기 변형 목록. "아이유(IU)"처럼 병기된 표기는 괄호 안팎을
// 각각 변형으로 삼고, 별칭표에 있으면 같은 그룹 표기를 모두 넣는다.
function artistNameVariants(artist: string): string[] {
  const bracketContents = [...artist.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map(
    (m) => m[1] ?? m[2] ?? "",
  );
  const outside = artist.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const seeds = [artist, outside, ...bracketContents]
    .flatMap((s) => [s, ...s.split(/[/·]/)])
    .map((s) => s.trim())
    .filter(Boolean);
  const variants: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const key = matchNormText(value);
    if (!key || seen.has(key)) return;
    seen.add(key);
    variants.push(value.trim());
  };
  for (const seed of seeds) add(seed);
  for (const seed of seeds) {
    const key = matchNormText(seed);
    for (const group of ARTIST_ALIASES) {
      if (group.some((g) => matchNormText(g) === key)) {
        for (const member of group) add(member);
      }
    }
  }
  return variants;
}

// 검색에 쓸 대표 별칭(원 표기와 다른 영문 표기 우선).
function preferredArtistAlias(artist: string): string | null {
  const variants = artistNameVariants(artist);
  const own = matchNormText(artist);
  return (
    variants.find((v) => matchNormText(v) !== own && /[A-Za-z]/.test(v)) ??
    variants.find((v) => matchNormText(v) !== own) ??
    null
  );
}

// 곡 제목의 핵심 형태들. 괄호 병기("밤편지 (Through the Night)")는
// 안팎을 각각 핵심 제목으로 보고, 연도·표식만 든 괄호는 버린다.
function titleCoreForms(title: string): string[] {
  const bracketContents = [...title.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map(
    (m) => m[1] ?? m[2] ?? "",
  );
  const outside = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const markerOnly = new Set([
    "official", "audio", "video", "mv", "lyric", "lyrics", "officialaudio",
    "officialvideo", "officialmv", "musicvideo", "lyricvideo",
  ]);
  const forms = [
    normalizeSongPart(title),
    matchNormText(outside),
    ...bracketContents.flatMap((c) => [normalizeSongPart(c), matchNormText(c)]),
  ].filter(
    (f) =>
      (f.length >= 2 ||
        /[\uac00-\ud7a3\u3040-\u30ff\u4e00-\u9fff]/.test(f)) &&
      !/^\d+$/.test(f) &&
      !markerOnly.has(f),
  );
  return [...new Set(forms)];
}

function stripVideoTitleMarkers(text: string): string {
  return text
    .replace(/provided to youtube/gi, " ")
    .replace(
      /official\s*(audio|video|music\s*video|lyric\s*video|lyrics?\s*video|mv|m\/v)/gi,
      " ",
    )
    .replace(
      /music\s*video|lyric\s*video|lyrics\s*video|audio\s*only|dance\s*video|performance\s*video|special\s*clip/gi,
      " ",
    )
    .replace(/\bM\/?V\b/gi, " ")
    .replace(
      /뮤직비디오|가사\s*영상|공식\s*(음원|오디오|영상|뮤직비디오)|오피셜\s*(오디오|영상)/g,
      " ",
    )
    .replace(/\bofficial\b/gi, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/i, " ");
}

// 영상 제목에서 핵심 제목 후보 형태들을 뽑는다. 전체 제목, 구분자
// (- | @ 등)로 나눈 구간, 괄호·따옴표 속 내용을 각각 표식·feat·
// 괄호 병기를 걷어낸 형태로 만들고, 앞뒤에 붙은 가수 표기도
// 걷어낸 형태를 더한다. 이 중 하나가 곡 핵심 제목과 정확히 같아야
// 제목 일치다. 부분 포함('사랑' ⊂ '사랑이 잘')은 일치가 아니다.
function videoTitleForms(videoTitle: string, variants: string[]): string[] {
  const bracketContents = [
    ...videoTitle.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g),
  ].map((m) => m[1] ?? m[2] ?? "");
  const quoted = [...videoTitle.matchAll(/['"‘’“”]([^'"‘’“”]{2,80})['"‘’“”]/g)].map(
    (m) => m[1] ?? "",
  );
  const segments = videoTitle.split(/[-–—|/·@:]/);
  const bases = [videoTitle, ...segments, ...bracketContents, ...quoted];
  const forms = new Set<string>();
  for (const base of bases) {
    const stripped = stripVideoTitleMarkers(base);
    for (const form of [normalizeSongPart(stripped), matchNormText(stripped)]) {
      if (form) forms.add(form);
    }
  }
  // 원제목 자체에 표식이 든 곡("Official" 등)을 위해 원문 형태도 남긴다.
  forms.add(matchNormText(videoTitle));
  forms.add(normalizeSongPart(videoTitle));
  // 앞뒤 가수 표기 제거를 두 번 적용한다("아이유IU 밤편지"처럼
  // 한글·영문 표기가 겹쳐 붙은 형태까지 걷어낸다).
  const variantNorms = variants
    .map((v) => matchNormText(v))
    .filter((v) => v.length >= 2);
  for (let round = 0; round < 2; round++) {
    for (const form of [...forms]) {
      for (const v of variantNorms) {
        if (form.length > v.length && form.startsWith(v)) {
          forms.add(form.slice(v.length));
        }
        if (form.length > v.length && form.endsWith(v)) {
          forms.add(form.slice(0, form.length - v.length));
        }
      }
    }
  }
  forms.delete("");
  return [...forms];
}

// 가수 표기가 텍스트에 들어 있는지. 영문 표기는 토큰 단위로 봐서
// "IU"가 "premium" 같은 단어 속에 숨어 있어도 증거가 되지 않게 하고,
// 한글·한자 표기는 부분 문자열로 본다(한 글자 표기는 토큰 일치만).
function artistVariantInText(variant: string, text: string): boolean {
  const variantNorm = matchNormText(variant);
  if (!variantNorm) return false;
  if (/[^\x00-\x7f]/.test(variant)) {
    if (variantNorm.length >= 2) return matchNormText(text).includes(variantNorm);
    return spacedNormText(text).split(" ").includes(variantNorm);
  }
  const variantTokens = spacedNormText(variant).split(" ").filter(Boolean);
  const textTokens = spacedNormText(text).split(" ").filter(Boolean);
  if (variantTokens.length === 0) return false;
  for (let i = 0; i + variantTokens.length <= textTokens.length; i++) {
    if (variantTokens.every((t, j) => textTokens[i + j] === t)) return true;
  }
  // 띄어쓰기 없이 붙은 표기("BIGBANG하루하루")도 인정한다. 단
  // 짧은 영문 표기(IU·GD)는 다른 단어 속에 숨을 수 있어 제외한다.
  return (
    variantNorm.length >= 4 && matchNormText(text).includes(variantNorm)
  );
}

type SongMatch = {
  // 핵심 제목 정확 일치.
  coreTitleMatch: boolean;
  // 핵심 제목이 다른 제목의 부분으로만 들어간 형태('사랑'/'사랑이 잘').
  // 번역 제목과 달리 같은 언어의 다른 곡이라 제외 사유다.
  partialTitleMatch: boolean;
  // 영상 제목이 곡 제목만(또는 가수+곡 제목만) 적힌 형태.
  plainExactTitle: boolean;
  artistEvidence: boolean;
  artistInTitle: boolean;
  channelMatch: boolean;
  isTopic: boolean;
  // "Release - Topic" 같은 유통 채널. 가수 증거는 아니지만
  // 딴 가수 채널이라는 증거도 아니라 corroboration으로 살린다.
  genericTopicChannel: boolean;
};

const GENERIC_TOPIC_CHANNELS = new Set([
  "release", "releases", "variousartists", "various", "music",
  "officialmusic", "topic", "youtube",
]);

function analyzeSongMatch(
  videoTitle: string,
  channel: string,
  artist: string,
  title: string,
): SongMatch {
  const variants = artistNameVariants(artist);
  const variantNorms = variants.map((v) => matchNormText(v)).filter(Boolean);
  const channelBase = channel
    .replace(/-\s*Topic$/i, "")
    .replace(/\[.*?\]|\([^)]*\)/g, " ")
    .replace(/\bofficial\b/gi, " ")
    .replace(/vevo$/i, " ")
    .trim();
  const channelNorm = matchNormText(channelBase);
  // 가수 본인 채널 판정은 엄격하게 한다. "아이유 에델바이스" 같은
  // 팬 채널이 가수 이름을 포함한다는 이유만으로 본인 채널이 되면
  // 팬 영상이 공식으로 뽑힌다(실측). 채널 이름이 가수 표기와
  // 같거나, 두 표기가 붙은 형태(윤하YOUNHA)이거나, 가수 표기 뒤에
  // 영문 표기·official·music 같은 접미만 붙은 경우만 본인 채널이다.
  const channelMatch =
    variantNorms.includes(channelNorm) ||
    variantNorms.some((a) =>
      variantNorms.some((b) => a !== b && channelNorm === a + b),
    ) ||
    variantNorms.some((v) => {
      if (v.length < 2) return false;
      if (channelNorm.startsWith(v)) {
        const rest = channelNorm.slice(v.length);
        return (
          rest === "" ||
          (/^[a-z0-9]{1,12}$/.test(rest) &&
            !/fan|page|tube|lover|daily|clip|shorts|archive|studio|lyric|cover|edit|fancam|updates|news|world|global|support|base|central/.test(rest)) ||
          /^(official|music|records|entertainment|channel|tv|공식|공식채널|오피셜|뮤직)$/.test(
            rest,
          )
        );
      }
      if (channelNorm.endsWith(v) && v.length >= 4) {
        // "Kenshi Yonezu 米津玄師", "Johannes Brahms"처럼 영문
        // 표기 뒤에 가수 이름이 붙은 본인 채널. 짧은 표기(BTS 등)
        // 접미는 팬 채널("Joshi Archive BTS")과 구분이 안 돼 뺀다.
        const prefix = channelNorm.slice(0, channelNorm.length - v.length);
        return (
          prefix.length > 0 &&
          /^[a-z0-9]+$/.test(prefix) &&
          !/fan|page|tube|lover|daily|clip|shorts|archive|studio|lyric|cover|edit|fancam|updates|news|world|global|support|base|central/.test(
            prefix,
          )
        );
      }
      return false;
    });
  const artistInTitle =
    variants.some((v) => artistVariantInText(v, videoTitle)) ||
    variants.some((v) =>
      spacedNormText(v)
        .split(" ")
        .filter(
          (t) =>
            (t.length >= 3 || /[\uac00-\ud7a3]{2,}/.test(t)) &&
            !/^(the|official|music|band|and)$/.test(t),
        )
        .some((t) =>
          /[^\x00-\x7f]/.test(t)
            ? matchNormText(videoTitle).includes(t)
            : spacedNormText(videoTitle).split(" ").includes(t),
        ),
    );
  // 채널명 속 가수 이름 부분 포함은 증거로 치지 않는다(팬 채널).
  // 본인 채널 일치나 영상 제목 속 가수 표기만 증거다. 채널명의
  // Official 표기도 마찬가지다(레이블 채널은 딴 가수 곡도 올린다).
  const artistEvidence = channelMatch || artistInTitle;
  const titleForms = titleCoreForms(title);
  const forms = videoTitleForms(videoTitle, variants);
  const coreTitleMatch = titleForms.some((f) => forms.includes(f));
  const partialTitleMatch =
    !coreTitleMatch &&
    titleForms.some(
      (f) =>
        f.length >= 2 &&
        forms.some(
          (v) => v.length !== f.length && (v.includes(f) || f.includes(v)),
        ),
    );
  const videoTitleNorm = matchNormText(videoTitle);
  const plainExactTitle = titleForms.some(
    (f) =>
      videoTitleNorm === f ||
      videoTitleNorm === f + f ||
      variantNorms.some(
        (v) => videoTitleNorm === v + f || videoTitleNorm === f + v,
      ),
  );
  const isTopic = /-\s*Topic$/i.test(channel.trim());
  return {
    coreTitleMatch,
    partialTitleMatch,
    plainExactTitle,
    artistEvidence,
    artistInTitle,
    channelMatch,
    isTopic,
    genericTopicChannel: isTopic && GENERIC_TOPIC_CHANNELS.has(channelNorm),
  };
}

// 제목 표기 문자 체계. 번역 제목 예외는 문자 체계가 다를 때만
// 인정한다. 같은 한글 제목끼리 전혀 다르면 번역이 아니라 다른
// 곡이다(아이 봄날 검색에 아이 - Topic '가지마'가 섞인 실측).
function titleScript(text: string): string {
  if (/[\uac00-\ud7a3]/.test(text)) return "hangul";
  if (/[\u3040-\u30ff]/.test(text)) return "kana";
  if (/[A-Za-z]/.test(text)) return "latin";
  return "other";
}

function isTranslatedTitleForm(pickedTitle: string, videoTitle: string): boolean {
  const a = titleScript(pickedTitle);
  const b = titleScript(videoTitle);
  return a !== "other" && b !== "other" && a !== b;
}

// 후보 하나를 공식 음원으로 볼 수 있는지 점수화한다. 공식 신호가
// 없거나 비공식 표식이 있으면 null(제외)이다.
function scoreOfficialCandidate(
  raw: RawVideo,
  artist: string,
  title: string,
  rank: number,
): VideoCandidate | null {
  if (raw.liveNow) return null;
  if (!raw.videoTitle) return null;
  if (nonOfficialReason(`${raw.videoTitle} ${raw.channel}`, { title, artist })) {
    return null;
  }
  // 설명 첫머리에 반주·노래방·Inst. 표기가 있으면 제목·채널이
  // 공식처럼 보여도 제외한다(ZZang KARAOKE 쌍둥이 실측).
  if (descriptionBackingReason(raw.description, { title, artist })) {
    return null;
  }
  // 일본어 버전 등 번역 버전은 공식 채널이어도 원곡이 아니다.
  if (
    translatedVersionReason(`${raw.videoTitle} ${raw.channel}`, {
      title,
      artist,
    })
  ) {
    return null;
  }
  // 가수 증거와 핵심 제목 일치를 함께 본다. 제목 부분 포함
  // ('사랑' 검색의 '사랑이 잘')은 일치가 아니고, 제목이 같아도
  // 가수 증거가 없으면 resolveYouTube에서 corroboration 없이는
  // 남지 않는다.
  const match = analyzeSongMatch(raw.videoTitle, raw.channel, artist, title);
  const { channelMatch, artistInTitle, artistEvidence, plainExactTitle } = match;
  // 피아노 커버 채널처럼 채널 이름 자체가 연주 버전인 경우.
  // 가수 본인 채널 이름에 피아노가 든 경우만 예외다.
  if (/피아노|piano/i.test(raw.channel) && !channelMatch) return null;
  // 티저·쇼츠(50초 미만)와 모음·전곡 앨범(20분 초과)은 곡이 아니다.
  if (raw.durationSec !== null && (raw.durationSec < 50 || raw.durationSec > 20 * 60)) {
    return null;
  }
  const isTopic = match.isTopic;
  const isVevo = /vevo$/i.test(raw.channel.trim());
  const hasOfficial = /official|공식/i.test(raw.videoTitle);
  const hasMv = MV_MARKER_RE.test(raw.videoTitle);
  // Official Audio·가사 영상은 CD 음원과 같은 구성이라 정식
  // 음원으로 본다. MV 표식과 함께 있으면 MV로 본다. 곡 제목만
  // 적힌 업로드(Topic 음원이 아티스트 채널로 합쳐진 형태)도
  // 정식 음원으로 본다. plainExact 판정은 괄호 내용을 남기는
  // 정규화로 해 팬 가사 영상("아이유(IU) - 곡 [가사/Lyrics]")이
  // 제목만 적힌 것으로 오인되지 않게 한다(실측).
  const isOfficialAudio =
    !hasMv &&
    ((plainExactTitle &&
      (channelMatch || raw.artistBadge || raw.verifiedBadge)) ||
      /official\s*audio|audio\s*only|official\s*lyric|lyric\s*video|가사\s*영상/i.test(
        raw.videoTitle,
      ));
  // 제목만 적힌 정식 음원은 프로그램 영상이 아니다. 그 외에는
  // "@ 프로그램명"·행사 이름 표식이 있으면 방송/행사 영상으로
  // 본다(Official Audio 표기와 함께 있어도 공연 녹음이다).
  const isProgramEvent =
    !plainExactTitle && isProgramEventTitle(raw.videoTitle, { title, artist });
  // Topic 채널명은 곧 가수 이름이다. 가수 표기(별칭 포함)와
  // 맞지 않는 Topic 채널은 같은 제목의 딴 가수 곡이므로 제외한다.
  // "Release - Topic" 같은 유통 채널만 예외로, 제목 정확 일치와
  // 다른 후보 길이 corroboration으로 살린다(봄날 실측).
  if (isTopic && !channelMatch && !match.genericTopicChannel) return null;
  // 일반명 유통 Topic(Release - Topic 등)은 제목에 가수 이름이
  // 적혀 있어도 확인된 Topic으로 보지 않는다. "(By YOUNHA(윤하))"
  // 같은 표기는 노래방 음원 배포 관행이기도 해(비밀번호 486
  // 실측) 가수 증거로 삼으면 반주 쌍둥이가 정식 음원 가점을
  // 받는다. 가수명 Topic 채널만 확인된 것으로 본다.
  const topicVerified = isTopic && channelMatch;
  // 아티스트 인증 채널이어도 다른 가수의 커버일 수 있다(실측:
  // 선우정아 도망가자에 로이킴 채널, 요네즈 켄시 Lemon에 강나미
  // 채널 커버가 제목 속 원가수 이름만으로 섞였다). 아티스트
  // 배지·VEVO 채널은 채널명 자체가 가수 표기와 맞을 때만 그
  // 가수의 공식 음원으로 본다. 레이블 채널(인증 배지) MV는
  // 제목 속 가수 표기로 인정한다.
  if ((raw.artistBadge || isVevo) && !channelMatch) return null;
  const officialSignal =
    raw.artistBadge ||
    isTopic ||
    isVevo ||
    channelMatch ||
    (hasOfficial && raw.verifiedBadge) ||
    (hasMv && raw.verifiedBadge) ||
    // 인증 없는 레이블 채널의 MV(예: MAGIC STRAWBERRY SOUND)도
    // 제목에 가수·곡이 함께 적힌 MV면 원곡 음원으로 본다. 점수는
    // 공식 채널 후보보다 낮게 매겨진다.
    (hasMv && artistInTitle && match.coreTitleMatch) ||
    // 제목만 적힌 정식 음원은 아티스트 배지가 없는 공식 채널
    // (이지금 [IU Official] 등)에서도 나온다. 인증 배지와 가수
    // 증거가 함께 있으면 정식 음원으로 본다.
    (plainExactTitle && raw.verifiedBadge && artistEvidence);
  if (!officialSignal) return null;
  // 핵심 제목이 정확히 맞지 않으면 제외한다. 부분 포함은 같은
  // 언어의 다른 곡('사랑이 잘')이라 번역 제목 예외로도 살리지
  // 않는다. 제목이 번역돼 전혀 다른 형태는, 가수 본인 Topic
  // 채널의 맨 앞 순위 후보만 인정한다(Topic 제목은 발매 트랙명
  // 그대로라 검색 관련도가 높을 때만 같은 곡으로 본다).
  const translatedTopicTitle =
    !match.coreTitleMatch &&
    !match.partialTitleMatch &&
    isTranslatedTitleForm(title, raw.videoTitle) &&
    isTopic &&
    topicVerified &&
    rank <= 1;
  if (!match.coreTitleMatch && !translatedTopicTitle) return null;
  let score = 0;
  if (raw.artistBadge) score += 100;
  // Topic 채널은 정식 발매 음원 그 자체라 추가 가점을 준다.
  // 단 가수 증거 없는 유통 Topic 채널은 딴 가수 같은 제목 곡일
  // 수 있어 가점을 낮춘다(봄날처럼 실제 음원이면 그래도 뽑힌다).
  if (isTopic) score += topicVerified ? 125 : 40;
  if (isVevo) score += 80;
  if (channelMatch) score += 45;
  if (hasOfficial) score += 35;
  if (isOfficialAudio) score += channelMatch || raw.artistBadge ? 55 : 20;
  // MV는 인트로·대사·효과음이 섞일 수 있어 감점한다. 정식 음원
  // 후보가 함께 있으면 resolveYouTube 재순위에서 더 크게 밀린다.
  if (hasMv) score -= 25;
  if (raw.verifiedBadge) score += 15;
  if (match.coreTitleMatch) score += 30;
  if (artistEvidence) score += 20;
  if (artistInTitle) score += 15;
  // "곡 @ 프로그램명"·Butterful Getaway 같은 방송/행사 영상은
  // 공식 채널·아티스트 배지가 있어도 강하게 깎는다. 예전 -90은
  // 배지·제목 가점에 밀려 정식 음원보다 먼저 뽑히는 경우가
  // 있었다(봄날 실측). resolveYouTube 재순위에서는 정식 음원이
  // 있으면 후보에서 아예 빠지고, 이것만 남을 때만 폴백이 된다.
  if (isProgramEvent) score -= 220;
  if (raw.durationSec !== null) {
    if (raw.durationSec >= 90 && raw.durationSec <= 8 * 60) score += 5;
    // 90초 미만은 발췌·숏 버전일 가능성이 커 뒤로 민다.
    if (raw.durationSec < 90) score -= 30;
    // 12분 넘는 영상은 모음·긴 공연일 가능성이 커 강하게 깎는다.
    // 아티스트 인증 채널의 긴 원곡만 살아남는다.
    if (raw.durationSec > 12 * 60) score -= 60;
  }
  score -= rank * 2;
  // 방송/행사 영상은 점수가 낮아도 버리지 않는다. 다른 후보가
  // 전혀 없을 때의 마지막 폴백으로만 남기고, 재순위에서 정식
  // 음원이 있으면 제외한다.
  if (score < 40 && !isProgramEvent) return null;
  return {
    videoId: raw.videoId,
    videoTitle: raw.videoTitle,
    channel: raw.channel,
    durationSec: raw.durationSec,
    score,
    isTopic,
    topicVerified,
    isMv: hasMv,
    isOfficialAudio,
    strongAudio:
      (isTopic && topicVerified) ||
      (isOfficialAudio &&
        artistEvidence &&
        (channelMatch ||
          raw.artistBadge ||
          (plainExactTitle && raw.verifiedBadge))),
    isProgramEvent,
    plainExactTitle,
    artistEvidence,
    genericTopic: match.genericTopicChannel,
    channelMatch,
  };
}

async function fetchSearchVideos(query: string): Promise<RawVideo[]> {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ko&gl=KR`,
    {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        "Accept-Language": "ko-KR,ko;q=0.9",
        // 동의 페이지가 오면 ytInitialData에 검색 결과가 없어
        // 배지·길이를 못 읽고 oEmbed 폴백으로 떨어진다.
        Cookie: "CONSENT=YES+cb; SOCS=CAI",
      },
      signal: AbortSignal.timeout(8000),
    },
  );
  if (!res.ok) return [];
  const html = await res.text();
  const data = extractInitialData(html);
  const videos = data ? collectSearchVideos(data) : [];
  if (videos.length > 0) return videos;
  // ytInitialData를 못 읽으면(동의 페이지 등) videoId만 긁어
  // oEmbed 제목·채널로 같은 필터를 적용한다. 배지·길이는 모른다.
  const ids: string[] = [];
  for (const m of html.matchAll(/"videoId":"([\w-]{11})"/g)) {
    const id = m[1];
    if (id && !ids.includes(id)) ids.push(id);
    if (ids.length >= 8) break;
  }
  const checked = await Promise.all(
    ids.map(async (id): Promise<RawVideo | null> => {
      try {
        const oe = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`,
          { signal: AbortSignal.timeout(5000) },
        );
        if (!oe.ok) return null;
        const body = (await oe.json()) as {
          title?: string;
          author_name?: string;
        };
        if (!body.title) return null;
        return {
          videoId: id,
          videoTitle: body.title,
          channel: body.author_name ?? "",
          description: "",
          durationSec: null,
          artistBadge: false,
          verifiedBadge: false,
          liveNow: false,
        };
      } catch {
        return null;
      }
    }),
  );
  return checked.filter((v): v is RawVideo => v !== null);
}

// 일반명 Topic 후보의 영상 설명을 직접 읽는다. 검색 스니펫은
// 잘릴 수 있어, 제목에 표기 없는 반주·노래방 음원(ZZang
// KARAOKE 쌍둥이 실측)은 설명 첫머리에서만 드러난다. 실패하면
// 빈 문자열을 돌려 후보를 그대로 둔다(쌍둥이 강등이 뒤를 받친다).
async function fetchWatchDescription(videoId: string): Promise<string> {
  try {
    const res = await fetch(
      `https://www.youtube.com/watch?v=${videoId}&hl=ko`,
      {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
          "Accept-Language": "ko-KR,ko;q=0.9",
          Cookie: "CONSENT=YES+cb; SOCS=CAI",
        },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return "";
    const html = await res.text();
    const m = html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/);
    if (!m?.[1]) return "";
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return "";
  }
}

// 공식 음원 후보만 정식 발매 음원 우선 순으로 돌려준다. 후보가
// 모이면 기준 길이(Topic 후보 길이, 없으면 정식 음원 중앙값,
// 그것도 없으면 공식 후보 길이 군집)와 대조해 등급을 매긴다:
// Topic 길이가 있으면 그 길이와 ±3초 이내인 정식 음원(Topic·
// Official Audio)이 무조건 1등급이라, 아티스트 배지가 있는
// 방송/행사 영상("곡 @ 프로그램명")이 점수로 뒤집지 못한다.
// 방송/행사 영상은 다른 후보가 하나라도 있으면 후보에서 빼고
// 이것만 있을 때만 폴백으로 남긴다. MV는 정식 음원 뒤로 밀고,
// MV만 있으면 MV가 그대로 뽑힌다(재생 자체는 막지 않음).
// 첫 배치는 정식 음원이 1순위로 확인됐거나 세 번째 검색(Topic)
// 까지 본 뒤에만 알려, MV·방송 영상만 보고 다운로드를 먼저
// 시작하지 않는다.
async function resolveYouTube(
  artist: string,
  title: string,
  onFirstBatch?: (videos: VideoCandidate[]) => void,
): Promise<VideoCandidate[]> {
  // 가수 표기가 한글/영문으로 갈리면(빅뱅 하루하루는 후보 0건,
  // BIGBANG 하루하루는 Topic 1위 실측) 별칭 쿼리를 함께 던진다.
  const alias = preferredArtistAlias(artist);
  const queries = [
    ...new Set([
      `${artist} ${title} official audio`,
      ...(alias ? [`${alias} ${title} official audio`] : []),
      // Topic 음원이 아티스트 채널로 합쳐진 곡은 채널명에 Topic이
      // 없어 Topic 검색으로 안 잡힌다. 자동 생성 음원의 설명
      // 문구로 찾으면 제목만 적힌 정식 음원이 나온다(실측:
      // What is Love?, Love wins all).
      `${artist} ${title} "Provided to YouTube"`,
      `${title} ${artist} Topic`,
      ...(alias ? [`${title} ${alias} Topic`] : []),
      `${artist} ${title} official`,
      `${artist} - ${title}`,
    ]),
  ];
  const byId = new Map<string, VideoCandidate>();
  const descriptionCheckedIds = new Set<string>();
  let firstBatchSent = false;
  // 별칭 쿼리가 끼어 Topic 검색이 뒤로 밀렸으므로, MV만 잡힌
  // 상태에서는 마지막 Topic 검색까지 보고 나서야 끊는다(봄날
  // Release - Topic이 별칭 Topic 검색에서야 나오는 경우).
  const lastTopicQueryIndex = queries.reduce(
    (last, q, i) => (q.includes("Topic") ? i : last),
    0,
  );
  // 정식 발매 음원 등급. "Release - Topic"처럼 가수 증거가 없는
  // 유통 Topic도 제목이 곡 제목만 정확히 적힌 형태면 정식 음원
  // 으로 본다(봄날 275초가 이 경우다). 가수 증거 없는 Topic이
  // 딴 가수 같은 제목 곡일 위험은 제목 정확 일치 조건과 아래
  // 기준 길이 대조(다른 공식 후보 길이와 ±6초 corroboration)로
  // 줄인다.
  const isAudioGrade = (c: VideoCandidate): boolean =>
    !c.isProgramEvent &&
    (c.isOfficialAudio ||
      (c.isTopic && (c.topicVerified || c.plainExactTitle)));
  const hasAudioGrade = (): boolean =>
    [...byId.values()].some((c) => c.strongAudio);
  const sorted = (): VideoCandidate[] => {
    // 가수 증거 없는 후보(유통 Topic·레이블 Official Audio 등)는
    // 제목이 같아도 딴 가수 곡일 수 있어, 가수 증거 있는 다른
    // 후보와 길이가 ±6초로 맞아떨어질 때만 남긴다(봄날 Release -
    // Topic 275초 ↔ 방송 영상 279초). 증거 있는 후보가 하나도
    // 없으면 전부 버리고 호출 쪽이 다른 곡을 고르게 한다.
    const collected = [...byId.values()];
    const evidenceCandidates = collected.filter((c) => c.artistEvidence);
    const all = collected.filter(
      (c) =>
        c.artistEvidence ||
        ((c.plainExactTitle || c.isTopic || c.isOfficialAudio) &&
          c.durationSec !== null &&
          evidenceCandidates.some(
            (o) =>
              o.videoId !== c.videoId &&
              o.durationSec !== null &&
              Math.abs(o.durationSec - (c.durationSec as number)) <= 6,
          )),
    );
    const median = (values: number[]): number | null => {
      if (values.length === 0) return null;
      const sortedValues = [...values].sort((a, b) => a - b);
      return sortedValues[Math.floor(sortedValues.length / 2)] ?? null;
    };
    const durationsOf = (list: VideoCandidate[]): number[] =>
      list
        .filter((c) => c.durationSec !== null)
        .map((c) => c.durationSec as number);
    // 기준 길이는 Topic, 없으면 정식 음원 후보 중앙값, 그것도
    // 없으면 공식 후보 길이가 가장 많이 몰린 군집으로 잡는다
    // (동률이면 짧은 쪽). MV는 인트로만큼 길어지는 쪽이라
    // CD 길이는 짧은 쪽 군집에 있고, 짧은 편집본 하나가 기준을
    // 오염시키지 않게 군집으로 본다.
    const clusterSec = ((): number | null => {
      // MV가 여러 채널에 중복 업로드되면 MV 길이가 군집을
      // 이뤄 기준이 MV 쪽으로 기운다(실측: 하루하루). MV·방송
      // 영상이 아닌 후보가 있으면 그쪽 길이로만 군집을 잡는다.
      const nonMv = durationsOf(
        all.filter((c) => !c.isMv && !c.isProgramEvent),
      ).filter((d) => d >= 90);
      const values =
        nonMv.length > 0
          ? nonMv
          : durationsOf(all).filter((d) => d >= 90);
      if (values.length === 0) return null;
      let best: number[] = [];
      for (const center of values) {
        const cluster = values.filter((d) => Math.abs(d - center) <= 6);
        if (
          cluster.length > best.length ||
          (cluster.length === best.length &&
            (median(cluster) ?? Infinity) < (median(best) ?? Infinity))
        ) {
          best = cluster;
        }
      }
      return median(best);
    })();
    // 기준 길이는 Topic 길이를 최우선으로 쓴다. 확인된 Topic이
    // 없으면 제목만 정확히 적힌 유통 Topic(Release - Topic 등)
    // 길이를 쓰되, Topic 아닌 정식 음원이 따로 있으면 그 길이와
    // ±6초 안에 드는 다른 공식 후보가 있을 때만 믿는다(딴 가수
    // 같은 제목 Topic이 기준을 오염시키는 것을 막는다). 봄날은
    // Release - Topic 275초가 방송 영상 279초와 4초 차이라
    // corroboration을 통과한다.
    const plainTopicDurations = durationsOf(
      all.filter(
        (c) => c.isTopic && !c.topicVerified && c.plainExactTitle,
      ),
    );
    const corroboratedTopicDurations = plainTopicDurations.filter((d) =>
      all.some(
        (c) =>
          !c.isTopic &&
          c.durationSec !== null &&
          Math.abs(c.durationSec - d) <= 6,
      ),
    );
    const hasNonTopicAudio = all.some(
      (c) => !c.isTopic && c.isOfficialAudio && !c.isProgramEvent,
    );
    const topicReferenceSec =
      median(durationsOf(all.filter((c) => c.isTopic && c.topicVerified))) ??
      median(corroboratedTopicDurations) ??
      (hasNonTopicAudio ? null : median(plainTopicDurations));
    const referenceSec =
      topicReferenceSec ??
      median(durationsOf(all.filter(isAudioGrade))) ??
      clusterSec ??
      median(durationsOf(all));
    const audioGradeExists = all.some(isAudioGrade);
    // 제목·채널·길이가 똑같은 쌍둥이 후보(일반명 Topic)는 하나가
    // 표기 없는 Inst./노래방 음원일 수 있다(비밀번호 486 실측:
    // Release - Topic 230초 쌍둥이 2개가 모두 ZZang KARAOKE
    // 음원이었다). 가수 본인 공식 채널·확인된 Topic 후보가 따로
    // 있으면 쌍둥이들을 그 아래로 강등한다.
    const twinGroups = new Map<string, VideoCandidate[]>();
    for (const c of all) {
      if (!c.genericTopic || c.durationSec === null) continue;
      const key = `${matchNormText(c.videoTitle)}|${matchNormText(c.channel)}|${c.durationSec}`;
      twinGroups.set(key, [...(twinGroups.get(key) ?? []), c]);
    }
    const hasTrustedAlternative = all.some(
      (c) => c.channelMatch || (c.isTopic && c.topicVerified),
    );
    const suspectTwinIds = new Set<string>(
      hasTrustedAlternative
        ? [...twinGroups.values()]
            .filter((group) => group.length >= 2)
            .flatMap((group) => group.map((c) => c.videoId))
        : [],
    );
    const adjusted = all.map((c) => {
      let score = c.score;
      if (suspectTwinIds.has(c.videoId)) score -= 180;
      if (referenceSec !== null && c.durationSec !== null) {
        const diff = c.durationSec - referenceSec;
        if (Math.abs(diff) <= 3) score += 50;
        else if (Math.abs(diff) <= 6) score += 20;
        else if (diff >= 15) score -= 150;
        else if (diff >= 7) score -= 40;
        else if (diff <= -15) score -= 80;
        else if (diff <= -7) score -= 40;
      }
      if (audioGradeExists && !isAudioGrade(c)) {
        score -= c.isProgramEvent ? 200 : c.isMv ? 140 : 60;
      }
      // 등급이 점수보다 먼저다. Topic 길이와 ±3초 이내인 정식
      // 음원이 0등급, 같은 길이의 일반 공식 후보가 1등급, 그
      // 밖의 정식 음원 2등급, 일반 공식 3등급, MV 4등급,
      // 방송/행사 영상은 항상 마지막 등급이다. 아티스트 배지
      // 가점이 방송 영상을 정식 음원 위로 올리지 못하게 한다.
      const withinTopicReference =
        topicReferenceSec !== null &&
        c.durationSec !== null &&
        Math.abs(c.durationSec - topicReferenceSec) <= 3;
      // 가수 증거 없는 유통 Topic 중 기준 길이와도 어긋나고 다른
      // 공식 후보 길이와도 안 맞는 것은 딴 가수 같은 제목 곡일
      // 수 있어(실측: 봄날 검색의 아이 - Topic 268초) MV보다도
      // 뒤로 둔다. 기준 길이와 ±3초 이내이거나 다른 후보와
      // ±6초로 corroboration되면 정식 음원 등급을 유지한다.
      const untrustedPlainTopic =
        c.isTopic &&
        !c.topicVerified &&
        c.plainExactTitle &&
        !c.isOfficialAudio &&
        !withinTopicReference &&
        !(
          c.durationSec !== null &&
          all.some(
            (other) =>
              !other.isTopic &&
              other.durationSec !== null &&
              Math.abs(other.durationSec - (c.durationSec as number)) <= 6,
          )
        );
      const tier = c.isProgramEvent
        ? 6
        : suspectTwinIds.has(c.videoId)
          ? 5
          : withinTopicReference && isAudioGrade(c) && !c.isMv
          ? 0
          : withinTopicReference && !c.isMv
            ? 1
            : isAudioGrade(c) && !c.isMv && !untrustedPlainTopic
              ? 2
              : !c.isMv && !untrustedPlainTopic
                ? 3
                : c.isMv
                  ? 4
                  : 5;
      return { ...c, score, tier };
    });
    const ranked = adjusted.sort(
      (a, b) => a.tier - b.tier || b.score - a.score,
    );
    // 방송/행사 영상은 다른 후보가 하나라도 있으면 후보에서
    // 뺀다. 대체 후보로 남아 있다가 정식 음원 다운로드가 느릴
    // 때 헤지로 먼저 성공해 방송에 나가는 것을 막는다. 이것만
    // 있을 때만 폴백으로 남긴다.
    const usable = ranked.some((c) => !c.isProgramEvent)
      ? ranked.filter((c) => !c.isProgramEvent)
      : ranked;
    return usable.slice(0, 4).map((c) => {
      const { tier, ...candidate } = c;
      void tier;
      return candidate;
    });
  };
  // 검색이 오래 걸려 전체 생성이 앱 확인 시간을 넘기면 답장이
  // 완성돼도 화면이 오류로 끝난다(2026-12-19 실측). 후보가
  // 하나라도 있으면 14초, 없어도 22초에서 끊고 지금까지 모은
  // 후보로 판단한다.
  const resolveStartedAt = Date.now();
  // 검색을 한 줄로 순차 실행하면 쿼리 4~6개가 각각 몇 초씩 쌓여
  // 구간 생성 전체가 앱 결과 확인 시간을 넘긴다(곡 종료 뒤 멈춤의
  // 한 원인, 2026-12-19). 세 개씩 병렬로 던지고 묶음 단위로
  // 조기 종료를 판단한다. 후보 판정·등급 규칙은 그대로다.
  for (let start = 0; start < queries.length; start += 3) {
    const batchQueries = queries.slice(start, start + 3);
    const qi = start + batchQueries.length - 1;
    const rawsList = await Promise.all(
      batchQueries.map((query) =>
        fetchSearchVideos(query).catch(() => [] as RawVideo[]),
      ),
    );
    for (const raws of rawsList) {
      raws.slice(0, 12).forEach((raw, rank) => {
        const candidate = scoreOfficialCandidate(raw, artist, title, rank);
        if (!candidate) return;
        const existing = byId.get(candidate.videoId);
        if (!existing || candidate.score > existing.score) {
          byId.set(candidate.videoId, candidate);
        }
      });
    }
    // 일반명 Topic 후보는 설명까지 확인해 반주·노래방 음원이면
    // 후보에서 뺀다. 첫 배치(다운로드 시작) 전에 판단해야
    // 반주 음원이 먼저 다운로드돼 나가지 않는다.
    const uncheckedGeneric = [...byId.values()].filter(
      (c) => c.genericTopic && !descriptionCheckedIds.has(c.videoId),
    );
    if (uncheckedGeneric.length > 0) {
      await Promise.all(
        uncheckedGeneric.slice(0, 6).map(async (c) => {
          descriptionCheckedIds.add(c.videoId);
          const description = await fetchWatchDescription(c.videoId);
          if (
            description &&
            descriptionBackingReason(description, { title, artist })
          ) {
            byId.delete(c.videoId);
          }
        }),
      );
    }
    const batch = sorted();
    if (!firstBatchSent && batch.length > 0) {
      const top = batch[0];
      // 정식 음원이 1순위일 때만 일찍 다운로드를 시작한다.
      // MV·방송 영상만 잡힌 상태에서는 Topic 검색까지 보고
      // 나서야 첫 배치를 알려, 뒤늦게 찾은 정식 음원보다 방송
      // 영상이 먼저 다운로드돼 나가는 것을 막는다.
      const topIsAudio =
        !!top && isAudioGrade(top) && !top.isMv && !top.isProgramEvent;
      if (topIsAudio || qi >= lastTopicQueryIndex) {
        firstBatchSent = true;
        onFirstBatch?.(batch);
      }
    }
    // 정식 음원과 대체 후보까지 확보했으면 더 찾지 않는다.
    // MV·일반 업로드만 있으면 Topic 검색까지는 봐서 정식 음원이
    // 뒤늦게라도 나오는지 확인한다. 쓸 수 있는 후보가 아직
    // 없으면(가수 증거 없는 후보만 모인 경우 포함) 남은 검색을
    // 모두 본다.
    if (hasAudioGrade() && batch.length >= 2) break;
    if (batch.length >= 1 && qi >= lastTopicQueryIndex) break;
    const resolveElapsedMs = Date.now() - resolveStartedAt;
    if (batch.length >= 1 && resolveElapsedMs > 14000) break;
    if (resolveElapsedMs > 22000) break;
  }
  const result = sorted();
  for (const candidate of result) markVerifiedOfficial(candidate.videoId);
  if (!firstBatchSent && result.length > 0) onFirstBatch?.(result);
  return result;
}

// 멜론 TOP100(3D 방)과 같은 방식: Apple Music 30초 미리듣기를 일반
// 오디오로 재생한다. 유튜브 임베드와 달리 자동재생·재생바가 확실하다.
// KR 스토어는 이 서버에서 0건이라 US 스토어로 한글 검색어를 넣는다(실측:
// "아이유 겨울잠" → Winter Sleep/IU 첫 결과 정확).
// 미리듣기도 공식 음원만 쓴다. 커버 컴필레이션·노래방·반주 앨범이
// 검색에 섞이므로(실측: 밤편지 검색 3번째가 Cover Compilation)
// 비공식 표식이 있는 결과는 제외하고, 제목·가수가 맞는 결과를
// 먼저 고른다.
async function resolvePreview(
  artist: string,
  title: string,
): Promise<{ previewUrl: string; artworkUrl: string | null } | null> {
  type PreviewHit = {
    previewUrl: string;
    artworkUrl: string | null;
    score: number;
  };
  const variants = artistNameVariants(artist);
  const titleForms = titleCoreForms(title);
  const search = async (term: string): Promise<PreviewHit | null> => {
    let best: PreviewHit | null = null;
    for (const country of ["US", "KR"]) {
      try {
        const res = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=song&country=${country}&limit=8`,
          {
            headers: { "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(6000),
          },
        );
        if (!res.ok) continue;
        const data = (await res.json()) as {
          results?: {
            previewUrl?: string;
            artworkUrl100?: string;
            trackName?: string;
            artistName?: string;
            collectionName?: string;
          }[];
        };
        (data.results ?? []).forEach((r, rank) => {
          if (!r.previewUrl) return;
          const track = r.trackName ?? "";
          const trackArtist = r.artistName ?? "";
          const collection = r.collectionName ?? "";
          if (
            nonOfficialReason(`${track} ${trackArtist} ${collection}`, {
              title,
              artist,
            })
          ) {
            return;
          }
          if (
            /made famous by|in the style of|originally performed|tribute/i.test(
              `${trackArtist} ${collection}`,
            )
          ) {
            return;
          }
          // 미리듣기도 가수와 핵심 제목을 함께 대조한다. 제목이
          // 같아도 딴 가수면 제외하고, 제목 부분 포함('사랑'
          // 검색의 '사랑이 잘')도 다른 곡이라 제외한다.
          const artistMatch = variants.some((v) =>
            artistVariantInText(v, trackArtist),
          );
          if (!artistMatch) return;
          const trackForms = videoTitleForms(track, variants);
          const coreTitleMatch = titleForms.some((f) =>
            trackForms.includes(f),
          );
          const partialTitleMatch =
            !coreTitleMatch &&
            titleForms.some(
              (f) =>
                f.length >= 2 &&
                trackForms.some(
                  (v) =>
                    v.length !== f.length && (v.includes(f) || f.includes(v)),
                ),
            );
          if (partialTitleMatch) return;
          // 제목이 번역돼 전혀 다른 형태는 가수가 맞고 검색 맨
          // 앞 순위이며 문자 체계가 다를 때만 인정한다(밤편지 →
          // Through the Night/IU). 같은 문자 체계의 다른 제목은
          // 다른 곡이다.
          if (
            !coreTitleMatch &&
            (rank > 0 || !isTranslatedTitleForm(title, track))
          ) {
            return;
          }
          const score =
            (coreTitleMatch ? 50 : 10) + 30 + Math.max(0, 8 - rank);
          if (!best || score > best.score) {
            best = {
              previewUrl: r.previewUrl,
              artworkUrl: r.artworkUrl100
                ? r.artworkUrl100.replace("100x100", "400x400")
                : null,
              score,
            };
          }
        });
      } catch {
        continue;
      }
    }
    return best;
  };
  // 가수+제목으로 먼저 찾고, 별칭 표기(빅뱅→BIGBANG)로도 찾고,
  // 그래도 없을 때만 제목만으로 찾는다. 어느 검색이든 가수·핵심
  // 제목 대조를 통과한 결과만 쓴다.
  const alias = preferredArtistAlias(artist);
  return (
    (await search(`${artist} ${title}`)) ??
    (alias ? await search(`${alias} ${title}`) : null) ??
    (await search(title))
  );
}

// 멘트 화면 표시는 그대로 두고, 읽을 때만 괄호 속 병기를 뺀다.
// "예스터데이(Yesterday)", "비틀즈 (The Beatles)의"처럼 한글 뒤에 영어
// 원문을 병기한 부분은 내용이 같아 중복으로 읽히므로 음성에서 제외한다.
// 반대 순서 "Yesterday(예스터데이)"도 마찬가지. 한글이 든 진짜 부연
// 설명 괄호는 그대로 읽는다.
export function mentSpeechText(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(
        /\s*[(\[（【]([^()\[\]（）【】]*)[)\]）】]/g,
        (whole, inner: string) => {
          if (!/[A-Za-z]/.test(inner)) return whole;
          const hangulOnly = inner.replace(/[^가-힣]/g, "");
          const particleOnly =
            hangulOnly === "" ||
            /^(의|를|을|이|가|는|은|와|과|도|로|으로|에서|에게|라는|이라는|란|이란)$/.test(
              hangulOnly,
            );
          return particleOnly ? "" : whole;
        },
      )
      .replace(
        /([A-Za-z][A-Za-z0-9'’&.\-]*(?: [A-Za-z0-9'’&.\-]+)*)\s*[(\[（【]([가-힣][^()\[\]（）【】]*)[)\]）】]/g,
        (whole, latin: string, inner: string) =>
          /[A-Za-z]/.test(inner) ? whole : latin,
      );
    if (next === out) break;
    out = next;
  }
  out = out
    .replace(/\s+([,.!?…:;])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return out || text.replace(/[()\[\]（）【】]/g, "").trim() || text;
}

// 음성 생성은 글자 수에 비례해 오래 걸린다(실측 2026-12-26:
// 릴리 110자 약 24초, 260자 약 29초). 전체 합성이 끝나야 첫
// 소리가 나오는 게 병목이라(v75), 읽어 주기의 빠른 로직을
// 적용한다: 첫 문장(90자 이하 작은 첫 청크)을 먼저 합성해
// 바로 재생을 시작하고, 나머지 청크는 병렬 합성해 이어
// 붙인다. 한 번의 privileged 요청에는 30초 벽시계 예산이
// 있어 긴 멘트를 통째로 맡기면 예산 초과로 실패하므로,
// 나머지 청크도 110자 이하로 나눈다. 청크가 그래도 실패하면
// 반으로 쪼개 다시 시도한다(synthesizeChunk).
const FIRST_CHUNK_MAX = 90;
const REST_CHUNK_MAX = 110;

function splitSpeechChunks(text: string, max: number): string[] {
  const sentences = text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const pieces: string[] = [];
  for (const sentence of sentences.length ? sentences : [text]) {
    if (sentence.length <= max) {
      pieces.push(sentence);
      continue;
    }
    // 긴 문장은 쉼표·공백 경계에서 max 이하로 자른다.
    let rest = sentence;
    while (rest.length > max) {
      const window = rest.slice(0, max + 1);
      let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf(" "));
      if (cut < 30) cut = max;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  }
  // 짧은 조각은 다음 조각과 합쳐 호출 수를 줄인다.
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last && last.length + 1 + piece.length <= max) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.filter(Boolean);
}

// 멘트 청크 계획. 첫 청크는 첫 문장만(90자 이하)으로 작게
// 잡아 첫 소리를 앞당기고, 첫 문장이 아주 짧으면(<35자)
// 다음 문장까지 90자 안에서 합쳐 첫 청크 재생 시간이 다음
// 청크 합성 시간을 덮게 한다. 첫 문장이 90자를 넘으면
// 쉼표·공백 경계에서 자르고 나머지는 뒤 청크로 넘긴다.
function splitMentChunks(speech: string): string[] {
  const sentences = speech
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!sentences.length) return speech.trim() ? [speech.trim()] : [];
  const first = sentences[0] ?? "";
  if (first.length > FIRST_CHUNK_MAX) {
    const window = first.slice(0, FIRST_CHUNK_MAX + 1);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf(" "));
    if (cut < 30) cut = FIRST_CHUNK_MAX;
    const head = first.slice(0, cut).trim();
    const restText = [first.slice(cut).trim(), ...sentences.slice(1)]
      .filter(Boolean)
      .join(" ");
    return [head, ...splitSpeechChunks(restText, REST_CHUNK_MAX)].filter(
      Boolean,
    );
  }
  let head = first;
  let consumed = 1;
  while (
    head.length < 35 &&
    consumed < sentences.length &&
    head.length + 1 + (sentences[consumed]?.length ?? 0) <= FIRST_CHUNK_MAX
  ) {
    head = `${head} ${sentences[consumed]}`;
    consumed += 1;
  }
  const restText = sentences.slice(consumed).join(" ");
  return restText
    ? [head, ...splitSpeechChunks(restText, REST_CHUNK_MAX)]
    : [head];
}

function mentChunksFor(text: string): string[] {
  return splitMentChunks(mentSpeechText(text).slice(0, 900));
}

// 이어 붙일 때 각 조각의 ID3 태그와 Xing/Info 헤더 프레임을
// 걷어낸다. 첫 조각의 Xing 헤더에는 첫 조각만의 프레임 수·길이가
// 적혀 있어, 그대로 두면 일부 디코더(특히 <audio> 요소 채널)가
// 긴 멘트 전체가 아니라 첫 조각 길이에서 끝난 것으로 보고
// 멘트를 중간에 끊는다. 중간 조각의 Xing 프레임도 같은 이유로
// 남기지 않는다. 실제 오디오 프레임만 이어 붙인다.
function mp3FrameLength(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) return 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  if ((bytes[offset] ?? 0) !== 0xff || (b1 & 0xe0) !== 0xe0) return 0;
  const version = (b1 >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
  const layer = (b1 >> 1) & 0x03; // 1=Layer III
  if (version === 1 || layer !== 1) return 0;
  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleIndex = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) {
    return 0;
  }
  const bitrates =
    version === 3
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const sampleRates =
    version === 3
      ? [44100, 48000, 32000]
      : version === 2
        ? [22050, 24000, 16000]
        : [11025, 12000, 8000];
  const bitrate = (bitrates[bitrateIndex] ?? 0) * 1000;
  const sampleRate = sampleRates[sampleIndex] ?? 0;
  if (!bitrate || !sampleRate) return 0;
  const coefficient = version === 3 ? 144 : 72;
  return Math.floor((coefficient * bitrate) / sampleRate) + padding;
}

function stripMp3Tags(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;
  if (
    bytes.length > 10 &&
    bytes[0] === 0x49 && // I
    bytes[1] === 0x44 && // D
    bytes[2] === 0x33 // 3
  ) {
    const size =
      ((bytes[6] ?? 0) & 0x7f) * 0x200000 +
      ((bytes[7] ?? 0) & 0x7f) * 0x4000 +
      ((bytes[8] ?? 0) & 0x7f) * 0x80 +
      ((bytes[9] ?? 0) & 0x7f);
    const footer = (bytes[5] ?? 0) & 0x10 ? 10 : 0;
    start = Math.min(bytes.length, 10 + size + footer);
  }
  if (
    bytes.length > 128 &&
    bytes[bytes.length - 128] === 0x54 && // T
    bytes[bytes.length - 127] === 0x41 && // A
    bytes[bytes.length - 126] === 0x47 // G
  ) {
    end = bytes.length - 128;
  }
  // 첫 프레임이 Xing/Info 헤더 프레임이면 그 프레임만 버린다.
  // 헤더 위치는 MPEG 버전·채널 모드에 따라 정해져 있어, 오디오
  // 데이터 속 우연한 문자열과 구분된다.
  let frameOffset = start;
  while (
    frameOffset + 4 <= end &&
    mp3FrameLength(bytes, frameOffset) === 0 &&
    frameOffset - start < 1024
  ) {
    frameOffset += 1;
  }
  const frameLength = mp3FrameLength(bytes, frameOffset);
  if (frameLength > 0 && frameOffset + frameLength <= end) {
    const version = ((bytes[frameOffset + 1] ?? 0) >> 3) & 0x03;
    const mono = ((bytes[frameOffset + 3] ?? 0) >> 6) === 3;
    const headerOffset =
      frameOffset + 4 + (version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17);
    const tag = String.fromCharCode(
      bytes[headerOffset] ?? 0,
      bytes[headerOffset + 1] ?? 0,
      bytes[headerOffset + 2] ?? 0,
      bytes[headerOffset + 3] ?? 0,
    );
    if (tag === "Xing" || tag === "Info") {
      start = frameOffset + frameLength;
    } else {
      start = frameOffset;
    }
  }
  return bytes.subarray(start, end);
}

function joinMp3Parts(parts: Uint8Array[]): Uint8Array {
  const trimmed = parts.map((part) => stripMp3Tags(part));
  const total = trimmed.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of trimmed) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

async function synthesizeChunk(
  ctx: Ctx,
  text: string,
  voice: Voice,
  depth: number,
): Promise<Uint8Array> {
  try {
    const result = await ctx.executePrivileged(voiceContracts.synthesizeVoice, {
      text,
      voice,
    });
    if (!result.ok || !result.audioBase64) {
      throw new Error(result.error ?? "음성 생성 실패");
    }
    return Uint8Array.from(atob(result.audioBase64), (c) => c.charCodeAt(0));
  } catch (err) {
    // 예산 초과 등으로 실패하면 반으로 쪼개 병렬 재시도한다.
    // 음성이 느려져도 조각이 작아질수록 한 요청 안에 들어온다.
    if (depth >= 3 || text.length < 40) throw err;
    const mid = Math.floor(text.length / 2);
    let cut = text.lastIndexOf(" ", mid);
    if (cut < 15) cut = text.indexOf(" ", mid);
    if (cut < 15 || cut > text.length - 15) throw err;
    const [a, b] = await Promise.all([
      synthesizeChunk(ctx, text.slice(0, cut).trim(), voice, depth + 1),
      synthesizeChunk(ctx, text.slice(cut).trim(), voice, depth + 1),
    ]);
    return joinMp3Parts([a, b]);
  }
}

// ---------- 멘트 합성 single-flight/캐시 + 계측 (v75) ----------
// 같은 텍스트+목소리를 프리페치 배경 합성·클라이언트 청크
// 호출·재시도가 동시에 요구하면 한 번만 합성해 나눠 쓴다.
// 전체 멘트와 청크 모두 내용 주소 blob 키를 써서, 이미 만든
// 음성은 다시 합성하지 않는다. 계측은 ment_audio_metrics에
// 남긴다(본문은 저장하지 않는다).
async function mentAudioHash(voice: Voice, speech: string): Promise<string> {
  const data = new TextEncoder().encode(`${voice}\n${speech}`);
  try {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 40);
  } catch {
    // SHA-256을 못 쓰는 런타임 폴백(cyrb53 두 개 + 길이).
    const cyrb = (seed: number) => {
      let h1 = 0xdeadbeef ^ seed;
      let h2 = 0x41c6ce57 ^ seed;
      for (let i = 0; i < speech.length; i++) {
        const ch = speech.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 =
        Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
        Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 =
        Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
        Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      return (h2 >>> 0).toString(16).padStart(8, "0") +
        (h1 >>> 0).toString(16).padStart(8, "0");
    };
    return `${cyrb(1)}${cyrb(2)}-${speech.length}`;
  }
}

async function mentFullBlobKey(voice: Voice, text: string): Promise<string> {
  const speech = mentSpeechText(text).slice(0, 900);
  return `ment/full/${voice}-${await mentAudioHash(voice, speech)}.mp3`;
}

async function mentChunkBlobKey(
  voice: Voice,
  chunkSpeech: string,
): Promise<string> {
  return `ment/chunk/${voice}-${await mentAudioHash(voice, chunkSpeech)}.mp3`;
}

type MentMetric = {
  kind: string;
  voice?: string | null;
  textLen?: number;
  chunkCount?: number;
  firstSoundMs?: number | null;
  firstChunkMs?: number | null;
  maxGapMs?: number | null;
  totalMs?: number | null;
  failedChunks?: number;
  cacheHit?: boolean;
  outcome?: string;
};

async function recordMentMetric(ctx: Ctx, m: MentMetric): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    await db.insert(schema.mentAudioMetrics).values({
      kind: m.kind,
      voice: m.voice ?? null,
      textLen: m.textLen ?? 0,
      chunkCount: m.chunkCount ?? 0,
      firstSoundMs: m.firstSoundMs ?? null,
      firstChunkMs: m.firstChunkMs ?? null,
      maxGapMs: m.maxGapMs ?? null,
      totalMs: m.totalMs ?? null,
      failedChunks: m.failedChunks ?? 0,
      cacheHit: m.cacheHit ? 1 : 0,
      outcome: m.outcome ?? "ok",
      createdAt: Date.now(),
    });
    // 계측은 최근 500줄만 보관한다.
    const [cutoff] = await db
      .select({ id: schema.mentAudioMetrics.id })
      .from(schema.mentAudioMetrics)
      .orderBy(desc(schema.mentAudioMetrics.id))
      .limit(1)
      .offset(500)
      .catch(() => []);
    if (cutoff) {
      await db
        .delete(schema.mentAudioMetrics)
        .where(lte(schema.mentAudioMetrics.id, cutoff.id))
        .catch(() => undefined);
    }
  } catch {
    // 계측 실패가 방송을 끊지 않는다.
  }
}

// 청크 바이트 메모리 캐시 + 진행 중 합성 공유. blob 캐시만으로는
// 전체 멘트 조립에 쓸 바이트를 다시 받아야 해서, 최근 청크는
// 메모리에 들고 있는다(최대 32개).
const mentChunkBytesCache = new Map<string, Uint8Array>();
const mentChunkInFlight = new Map<string, Promise<Uint8Array>>();
const mentFullInFlight = new Map<
  string,
  Promise<{
    audioBlobKey: string | null;
    audioUrl: string | null;
    error: string | null;
    chunkCount: number;
    firstChunkMs: number | null;
    totalMs: number;
    cacheHit: boolean;
  }>
>();

async function synthesizeMentChunkCached(
  ctx: Ctx,
  chunkSpeech: string,
  voice: Voice,
): Promise<{ bytes: Uint8Array; cacheHit: boolean; ms: number }> {
  const startedAt = Date.now();
  const key = await mentChunkBlobKey(voice, chunkSpeech);
  const cached = mentChunkBytesCache.get(key);
  if (cached) return { bytes: cached, cacheHit: true, ms: Date.now() - startedAt };
  const running = mentChunkInFlight.get(key);
  if (running) {
    const bytes = await running;
    return { bytes, cacheHit: true, ms: Date.now() - startedAt };
  }
  let task!: Promise<Uint8Array>;
  task = (async (): Promise<Uint8Array> => {
    // 서버 재시작 뒤에도 청크 blob이 있으면 받아서 쓴다.
    const existing = await ctx.blobs.head(key).catch(() => null);
    if (existing) {
      try {
        const url = await ctx.blobs.getUrl(key);
        if (/^https?:\/\//.test(url)) {
          const res = await fetch(url, {
            signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            const bytes = new Uint8Array(await res.arrayBuffer());
            if (bytes.length >= 2048) return bytes;
          }
        }
      } catch {
        // 못 받으면 아래에서 새로 합성한다.
      }
    }
    const bytes = await synthesizeChunk(ctx, chunkSpeech, voice, 0);
    if (bytes.length < 1024) throw new Error("음성 파일이 너무 작아요");
    await ctx.blobs
      .put(key, bytes, { contentType: "audio/mpeg" })
      .catch(() => undefined);
    return bytes;
  })()
    .then((bytes) => {
      mentChunkBytesCache.set(key, bytes);
      while (mentChunkBytesCache.size > 32) {
        const oldest = mentChunkBytesCache.keys().next().value;
        if (oldest === undefined || oldest === key) break;
        mentChunkBytesCache.delete(oldest);
      }
      return bytes;
    })
    .finally(() => {
      if (mentChunkInFlight.get(key) === task) {
        mentChunkInFlight.delete(key);
      }
    });
  mentChunkInFlight.set(key, task);
  const bytes = await task;
  return { bytes, cacheHit: false, ms: Date.now() - startedAt };
}

// 청크 하나만 합성해 재생 URL을 돌려준다(클라이언트 첫 청크
// 재생용). 같은 청크를 배경 전체 합성이 이미 만들고 있으면
// 그 합성에 붙어 중복 합성을 하지 않는다.
async function synthesizeMentChunkAudio(
  ctx: Ctx,
  chunkText: string,
  voice: Voice,
): Promise<{
  audioBlobKey: string | null;
  audioUrl: string | null;
  error: string | null;
  chunkCount: number;
  firstChunkMs: number | null;
  totalMs: number;
  cacheHit: boolean;
}> {
  const startedAt = Date.now();
  const speech = mentSpeechText(chunkText).slice(0, 900);
  try {
    if (!speech) throw new Error("읽을 멘트가 없어요");
    const key = await mentChunkBlobKey(voice, speech);
    // blob 캐시가 있고 진행 중 합성이 없으면 합성 없이 바로 준다.
    if (!mentChunkInFlight.has(key)) {
      const existing = await ctx.blobs.head(key).catch(() => null);
      if (existing) {
        const totalMs = Date.now() - startedAt;
        void recordMentMetric(ctx, {
          kind: "chunk",
          voice,
          textLen: speech.length,
          chunkCount: 1,
          firstChunkMs: totalMs,
          totalMs,
          cacheHit: true,
          outcome: "ok",
        });
        return {
          audioBlobKey: key,
          audioUrl: await ctx.blobs.getUrl(key),
          error: null,
          chunkCount: 1,
          firstChunkMs: totalMs,
          totalMs,
          cacheHit: true,
        };
      }
    }
    const got = await synthesizeMentChunkCached(ctx, speech, voice);
    const totalMs = Date.now() - startedAt;
    void recordMentMetric(ctx, {
      kind: "chunk",
      voice,
      textLen: speech.length,
      chunkCount: 1,
      firstChunkMs: totalMs,
      totalMs,
      cacheHit: got.cacheHit,
      outcome: "ok",
    });
    return {
      audioBlobKey: key,
      audioUrl: await ctx.blobs.getUrl(key),
      error: null,
      chunkCount: 1,
      firstChunkMs: totalMs,
      totalMs,
      cacheHit: got.cacheHit,
    };
  } catch (err) {
    const totalMs = Date.now() - startedAt;
    void recordMentMetric(ctx, {
      kind: "chunk",
      voice,
      textLen: speech.length,
      chunkCount: 1,
      totalMs,
      failedChunks: 1,
      outcome: "failed",
    });
    return {
      audioBlobKey: null,
      audioUrl: null,
      error: err instanceof Error ? err.message : String(err),
      chunkCount: 1,
      firstChunkMs: null,
      totalMs,
      cacheHit: false,
    };
  }
}

// 선택한 목소리로 멘트 전체 음성을 만들어 blob에 저장한다.
// 청크는 전부 병렬로 시작하되(첫 청크 포함) 한꺼번에 너무
// 많이 띄우지 않는다. 실패하면 audioUrl 없이 돌려주고,
// 클라이언트는 기계소리로 대신 읽지 않고 청크 재시도 뒤
// 그래도 안 되면 곡으로 넘어간다.
async function synthesizeMent(
  ctx: Ctx,
  text: string,
  voice: Voice,
): Promise<{
  audioBlobKey: string | null;
  audioUrl: string | null;
  error: string | null;
  chunkCount: number;
  firstChunkMs: number | null;
  totalMs: number;
  cacheHit: boolean;
}> {
  const startedAt = Date.now();
  const speech = mentSpeechText(text).slice(0, 900);
  const chunks = splitMentChunks(speech);
  const fullKey = await mentFullBlobKey(voice, text);
  const running = mentFullInFlight.get(fullKey);
  if (running) return running;
  let task!: ReturnType<typeof synthesizeMent>;
  task = (async () => {
    try {
      if (!chunks.length) throw new Error("읽을 멘트가 없어요");
      const existing = await ctx.blobs.head(fullKey).catch(() => null);
      if (existing) {
        const totalMs = Date.now() - startedAt;
        void recordMentMetric(ctx, {
          kind: "synthesis",
          voice,
          textLen: speech.length,
          chunkCount: chunks.length,
          firstChunkMs: totalMs,
          totalMs,
          cacheHit: true,
          outcome: "ok",
        });
        return {
          audioBlobKey: fullKey,
          audioUrl: await ctx.blobs.getUrl(fullKey),
          error: null,
          chunkCount: chunks.length,
          firstChunkMs: totalMs,
          totalMs,
          cacheHit: true,
        };
      }
      const parts: Uint8Array[] = new Array(chunks.length);
      let firstChunkMs: number | null = null;
      let failedChunks = 0;
      let next = 0;
      const workers = Array.from(
        { length: Math.min(4, chunks.length) },
        async () => {
          while (next < chunks.length) {
            const i = next;
            next += 1;
            const chunk = chunks[i];
            if (!chunk) continue;
            try {
              const got = await synthesizeMentChunkCached(ctx, chunk, voice);
              parts[i] = got.bytes;
              if (i === 0) firstChunkMs = Date.now() - startedAt;
            } catch (err) {
              failedChunks += 1;
              throw err;
            }
          }
        },
      );
      await Promise.all(workers);
      const bytes = joinMp3Parts(parts);
      if (bytes.length < 2048) throw new Error("음성 파일이 너무 작아요");
      await ctx.blobs.put(fullKey, bytes, { contentType: "audio/mpeg" });
      const totalMs = Date.now() - startedAt;
      void recordMentMetric(ctx, {
        kind: "synthesis",
        voice,
        textLen: speech.length,
        chunkCount: chunks.length,
        firstChunkMs,
        totalMs,
        failedChunks,
        outcome: "ok",
      });
      return {
        audioBlobKey: fullKey,
        audioUrl: await ctx.blobs.getUrl(fullKey),
        error: null,
        chunkCount: chunks.length,
        firstChunkMs,
        totalMs,
        cacheHit: false,
      };
    } catch (err) {
      const totalMs = Date.now() - startedAt;
      void recordMentMetric(ctx, {
        kind: "synthesis",
        voice,
        textLen: speech.length,
        chunkCount: chunks.length,
        totalMs,
        failedChunks: 1,
        outcome: "failed",
      });
      return {
        audioBlobKey: null,
        audioUrl: null,
        error: err instanceof Error ? err.message : String(err),
        chunkCount: chunks.length,
        firstChunkMs: null,
        totalMs,
        cacheHit: false,
      };
    }
  })().finally(() => {
    if (mentFullInFlight.get(fullKey) === task) {
      mentFullInFlight.delete(fullKey);
    }
  });
  mentFullInFlight.set(fullKey, task);
  return task;
}

// ---------- 최근 재생한 곡 목록(최소 최근 50곡 반복 금지) ----------
// 방송 기록(messages)과 따로 played_songs에 쌓는다. 기록을 지워도
// 남고, 기기가 달라도 같은 목록을 본다. 선곡 프롬프트에 최근
// 50곡(중복 제거 기준)을 통째로 넣고, 생성 뒤에도 같은 곡인지
// 검사해 걸리면 다시 고르게 한다. 청취자가 직접 신청한 곡만 예외다.
const RECENT_PLAYED_WINDOW = 50;
// 목록 자체는 넉넉히 300행까지만 보관한다(50곡 창 계산에 충분).
const PLAYED_KEEP = 300;

type PlayedEntry = {
  id: number;
  title: string;
  artist: string;
  videoId: string | null;
  playedAt: Date;
};

// 표기 흔들림 흡수: 괄호 병기 "(Spring Day)", feat. 이후, 공백·
// 문장부호를 걷어내고 소문자로 맞춘다.
function normalizeSongPart(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(feat|ft|featuring)\b.*$/i, " ")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function songKeyOf(artist: string, title: string): string {
  return `${normalizeSongPart(artist)}|${normalizeSongPart(title)}`;
}

// 같은 곡 판정. 제목이 같으면 가수 표기가 달라도(BTS/방탄소년단,
// 커버 버전) 같은 곡으로 본다. 최근 50곡 안에서 다른 곡 하나를
// 건너뛰는 쪽이 같은 곡을 반복하는 쪽보다 낫다.
function isSameSong(
  a: { title: string; artist: string; videoId?: string | null },
  b: { title: string; artist: string; videoId?: string | null },
): boolean {
  if (a.videoId && b.videoId && a.videoId === b.videoId) return true;
  const titleA = normalizeSongPart(a.title);
  const titleB = normalizeSongPart(b.title);
  if (!titleA || !titleB) return false;
  if (titleA === titleB) return true;
  const artistA = normalizeSongPart(a.artist);
  const artistB = normalizeSongPart(b.artist);
  const sameArtist =
    !!artistA && !!artistB && (artistA === artistB || artistA.includes(artistB) || artistB.includes(artistA));
  // 같은 가수의 "봄날"과 "봄날 - Spring Day" 같은 제목 변형.
  return (
    sameArtist &&
    Math.min(titleA.length, titleB.length) >= 3 &&
    (titleA.includes(titleB) || titleB.includes(titleA))
  );
}

// 저장 판정용 같은 곡. isSameSong보다 엄격하게, 제목이 같아도
// 가수가 다르면 다른 곡으로 본다. 같은 곡의 다른 공식 음원
// (videoId만 다름)은 저장된 곡으로 판정해 중복 저장을 막는다.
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

// "가수 - 제목" 문자열(클라이언트 avoidSongs)을 항목으로 푼다.
function parseSongLabel(label: string): { title: string; artist: string } {
  const idx = label.indexOf(" - ");
  if (idx === -1) return { title: label.trim(), artist: "" };
  return { artist: label.slice(0, idx).trim(), title: label.slice(idx + 3).trim() };
}

function findDuplicateSong(
  candidate: { title: string; artist: string; videoId?: string | null },
  entries: { title: string; artist: string; videoId?: string | null }[],
): boolean {
  return entries.some((e) => isSameSong(candidate, e));
}

// 청취자 말이 그 곡 제목을 직접 찍었는지(신청곡 예외 판정).
// 가수 이름만 언급한 방향 제시("아이유 위주로")는 예외가 아니다.
// 그 가수의 최근 곡이 아닌 다른 곡을 골라야 한다.
function mentionsSongTitle(
  text: string,
  song: { title: string; artist: string },
): boolean {
  const haystack = normalizeSongPart(text);
  const title = normalizeSongPart(song.title);
  return title.length >= 2 && haystack.includes(title);
}

// 최근 재생 목록을 중복 제거해 최신순으로 돌려준다. 같은 곡을
// 신청으로 다시 틀면 가장 최근 자리로 올라온다.
async function loadRecentPlayed(
  ctx: Ctx,
  window: number = RECENT_PLAYED_WINDOW,
): Promise<PlayedEntry[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.playedSongs)
    .orderBy(desc(schema.playedSongs.id))
    .limit(PLAYED_KEEP);
  const kept: PlayedEntry[] = [];
  for (const row of rows) {
    if (kept.length >= window) break;
    const entry: PlayedEntry = {
      id: row.id,
      title: row.title,
      artist: row.artist,
      videoId: row.videoId,
      playedAt: row.playedAt,
    };
    if (!kept.some((k) => isSameSong(k, entry))) kept.push(entry);
  }
  return kept;
}

async function recordPlayedSong(
  ctx: Ctx,
  song: {
    title: string;
    artist: string;
    videoId?: string | null;
    source: string;
    deviceId?: string;
  },
): Promise<void> {
  const title = song.title.trim().slice(0, 200);
  if (!title) return;
  const artist = song.artist.trim().slice(0, 200);
  const db = ctx.db<typeof schema>();
  await db.insert(schema.playedSongs).values({
    title,
    artist,
    songKey: songKeyOf(artist, title),
    videoId:
      song.videoId && /^[\w-]{11}$/.test(song.videoId) ? song.videoId : null,
    source: song.source,
    deviceId: song.deviceId ?? null,
  });
  // 오래된 행은 잘라 목록이 무한히 자라지 않게 한다.
  const [cutoff] = await db
    .select({ id: schema.playedSongs.id })
    .from(schema.playedSongs)
    .orderBy(desc(schema.playedSongs.id))
    .limit(1)
    .offset(PLAYED_KEEP);
  if (cutoff) {
    await db
      .delete(schema.playedSongs)
      .where(lte(schema.playedSongs.id, cutoff.id));
  }
}

// 청취자가 잡아준 방송 주제. 채팅 맥락으로만 흘리면 한 곡 뒤에
// 원래 주제로 돌아가 버리므로, 별도 상태로 저장해 해제/변경 전까지
// 모든 구간 선곡에 최우선으로 적용한다.
// 방송 맥락. DJ 멘트 원문은 넣지 않는다 — 넣으면 모델이 직전 멘트를
// 모방해 같은 틀이 반복된다(로그 검토 결론). 대신 반복 차단 재료
// (최근 오프닝·자주 쓴 단어)와 청취자 쪽 정보만 넘긴다.
async function recentContext(ctx: Ctx, deviceId?: string, topic?: string | null) {
  const db = ctx.db<typeof schema>();
  const allRows = await db
    .select()
    .from(schema.messages)
    .orderBy(desc(schema.messages.id))
    .limit(200);
  // 기록은 양쪽 기기에 보이지만, 선곡 맥락은 이 기기에서 만든
  // 멘트·채팅만 쓴다. 다른 기기 방송이 이 기기 선곡에 끼어들지 않는다.
  const rows = deviceId
    ? allRows.filter((r) => r.deviceId === deviceId).slice(0, 60)
    : allRows.slice(0, 60);
  const djRows = rows.filter((r) => r.role === "dj");
  // 최근 곡은 이 기기 기록이 아니라 따로 저장한 재생 목록 전체를
  // 본다. 다른 기기에서 튼 곡도, 방송 기록을 지운 뒤에도 최근
  // 50곡 안에서는 다시 고르지 않는다.
  const recentPlayed = await loadRecentPlayed(ctx);
  const recentSongs = recentPlayed.map((s) => `${s.artist} - ${s.title}`);
  const userChat = rows
    .filter((r) => r.role === "user")
    .slice(0, 6)
    .reverse()
    .map((r) => r.text.slice(0, 200));
  // PD 채팅 맥락. 청취자 글과 PD 답장을 주고받은 순서 그대로
  // 넘겨, PD가 앞 대화를 이어받아 생각하게 한다.
  const chatTurns = rows
    .filter((r) => r.role === "user" || r.role === "pd")
    .slice(0, 10)
    .reverse()
    .map((r) => ({ id: r.id, role: r.role, text: r.text.slice(0, 300) }));
  // PD 분류용 최근 DJ 멘트(최대 3개, 오래된 것부터). 직전 멘트가
  // 퀴즈·질문을 던졌으면 청취자 채팅이 그 답일 수 있어, 멘트
  // 맥락 없이 단어 하나짜리 답을 신청곡으로 오인하지 않게 한다.
  // 선곡 프롬프트에는 넣지 않는다(직전 멘트 모방 방지). 이 기기
  // 멘트가 없으면 다른 기기에서 만든 최근 멘트라도 맥락으로 쓴다.
  const mentSource =
    djRows.length > 0 ? djRows : allRows.filter((r) => r.role === "dj");
  const recentMents = mentSource
    .slice(0, 3)
    .reverse()
    .map((r) => ({
      text: r.text.slice(0, 800),
      songTitle: r.songTitle,
      songArtist: r.songArtist,
    }));
  // 직전 멘트 이후의 채팅 교환(청취자+PD, 오래된 것부터 최대
  // 6개). 다음 멘트 첫부분에서 퀴즈 답·채팅 흐름을 이어받을지
  // 판단하는 재료다. 멘트 기록이 없으면 최근 교환을 그대로 쓴다.
  const chatAfterLastMent: { role: string; text: string }[] = [];
  for (const r of rows) {
    if (r.role === "dj") break;
    if (r.role === "user" || r.role === "pd") {
      chatAfterLastMent.push({ role: r.role, text: r.text.slice(0, 300) });
    }
    if (chatAfterLastMent.length >= 6) break;
  }
  chatAfterLastMent.reverse();
  const recentTypes = djRows
    .map((r) => r.segmentType)
    .filter((t): t is string => !!t)
    .slice(0, 8);
  const lastCorner = djRows.find((r) => r.corner)?.corner ?? null;
  const forbiddenOpenings = djRows.slice(0, 10).map((r) => r.text.trim().slice(0, 12));
  // 최근 멘트에서 3회 이상 나온 단어는 이번 구간에서 금지한다.
  const wordCount = new Map<string, number>();
  const stop = new Set(["곡을", "곡이", "노래", "오늘", "지금", "다음", "그리고", "이곡", "한곡", "들려드릴게요", "소개합니다"]);
  for (const r of djRows.slice(0, 15)) {
    for (const w of r.text.match(/[가-힣]{2,}/g) ?? []) {
      if (stop.has(w)) continue;
      wordCount.set(w, (wordCount.get(w) ?? 0) + 1);
    }
  }
  const frequentWords = [...wordCount.entries()]
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([w]) => w);
  const saved = await db
    .select()
    .from(schema.savedSongs)
    .orderBy(desc(schema.savedSongs.id))
    .limit(12);
  const taste = await db
    .select()
    .from(schema.tasteNotes)
    .orderBy(desc(schema.tasteNotes.id))
    .limit(12);
  // 소재 장부 최근 24건. 기기가 달라도 같은 청취자라 전역으로
  // 본다. 같은 사연·헤드라인·날씨를 다시 꺼내지 않게 프롬프트와
  // 중복 검사 양쪽에 쓴다.
  const ledger = await db
    .select()
    .from(schema.mentTopics)
    .orderBy(desc(schema.mentTopics.id))
    .limit(24)
    .catch(() => [] as (typeof schema.mentTopics.$inferSelect)[]);
  return {
    topic: topic ?? null,
    recentPlayed,
    recentSongs,
    userChat,
    chatTurns,
    recentMents,
    chatAfterLastMent,
    recentTypes,
    lastCorner,
    forbiddenOpenings,
    frequentWords,
    savedSongs: saved.map((s) => `${s.artist} - ${s.title}`),
    tasteNotes: taste.map((t) => t.note).reverse(),
    ledgerSummaries: ledger.map((t) => t.summary),
    ledgerKeys: ledger.map((t) => t.topicKey).filter(Boolean),
    // n-gram 중복 검사용 최근 멘트 원문. 프롬프트에는 넣지 않는다
    // (모방 방지). 검사에서만 쓴다.
    recentMentTexts: djRows.slice(0, 10).map((r) => r.text),
    hasHistory: djRows.length > 0 || recentPlayed.length > 0,
  };
}

type RecentContext = Awaited<ReturnType<typeof recentContext>>;

// PD가 접수한 신청곡 대기열(이 기기 것만, 접수 순서대로).
// 다음 멘트 구간이 맨 앞 신청곡을 이어 틀고, 실제로 공개될 때
// 그 행이 done이 된다. 프리페치만 되고 버려진 구간은 접수곡을
// 소비하지 않는다.
type PendingRequestRow = typeof schema.pendingRequests.$inferSelect;

async function loadPendingRequests(
  ctx: Ctx,
  deviceId?: string,
): Promise<PendingRequestRow[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.pendingRequests)
    .where(eq(schema.pendingRequests.status, "pending"))
    .orderBy(asc(schema.pendingRequests.id));
  return deviceId ? rows.filter((r) => r.deviceId === deviceId) : rows;
}

// 선곡 프롬프트용 최근 재생 목록. 최소 최근 50곡 안에서는 같은
// 곡을 다시 고르지 않는 것이 규칙이라 목록을 통째로 보여준다.
function recentPlayedPrompt(rc: RecentContext): string {
  if (rc.recentPlayed.length === 0) return "";
  const list = rc.recentPlayed
    .map((s, i) => `${i + 1}. ${s.artist} - ${s.title}`)
    .join("\n");
  return `최근 재생한 곡 ${rc.recentPlayed.length}곡(가장 최근부터). 최소 최근 50곡 안에서는 같은 곡을 절대 다시 고르지 마라. 제목 표기·언어·리믹스/라이브/커버 버전만 다른 같은 곡도 금지다:\n${list}`;
}

// 구간 타입 로테이션: 코너가 바뀌었거나 방송 첫 구간이면 코너로 열고,
// 그 외에는 최근 2개 타입을 제외하고 가장 오래 안 쓴 타입을 고른다.
// 방송 주제가 잡혀 있으면 코너 오프닝이 선곡을 자유 주제로 끌고 가지
// 않게 코너 타입을 건너뛴다(주제 곡이 코너 멘트에 밀려 딴곡이 나옴).
function chooseSegmentType(
  rc: RecentContext,
  cornerLabel: string,
): SegmentType {
  if (!rc.topic && (!rc.hasHistory || rc.lastCorner !== cornerLabel)) return "corner";
  const pool: SegmentType[] = ["plain", "story", "daily", "artist", "lyric"];
  // 날짜·계절 각도는 방송 주제가 없을 때만 섞는다(주제 우선).
  if (!rc.topic) pool.push("season");
  if (rc.tasteNotes.length > 0 || rc.savedSongs.length > 0 || rc.userChat.length > 0) {
    pool.push("listener");
  }
  const recent2 = rc.recentTypes.slice(0, 2);
  const candidates = pool.filter((t) => !recent2.includes(t));
  const usable = candidates.length > 0 ? candidates : pool;
  // 가장 오래전에 쓴(또는 한 번도 안 쓴) 타입 우선, 동률이면 무작위.
  const scored = usable.map((t) => {
    const idx = rc.recentTypes.indexOf(t);
    return { t, score: (idx === -1 ? 99 : idx) + Math.random() * 2 };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.t ?? "plain";
}

// 외부 코너(날씨·뉴스·화제)는 곡 멘트 본연을 해치지 않게
// 서너 곡에 한 번만 연다. 최근 3구간에 외부 코너가 없으면
// 이번 구간이 그 차례다. 방송 주제·신청곡·힌트 구간에서는
// 열지 않는다(주제와 신청이 우선).
const EXTERNAL_TYPES = ["weather", "news", "issue"];
function externalCornerDue(rc: RecentContext): boolean {
  if (rc.topic || !rc.hasHistory) return false;
  return !rc.recentTypes
    .slice(0, 3)
    .some((t) => EXTERNAL_TYPES.includes(t));
}

// ---------- 외부 소재 풀: 한 번 수집·정제해 서너 번 나눠 쓰기 ----------
// 매 구간 수집하지 않는다. 풀이 비었을 때만 날씨(Open-Meteo)와
// 뉴스/화제 RSS를 한 번에 가져와 정제(무거운 기사·낚시 제목 제외,
// 비슷한 헤드라인 중복 제거, 장부에 있는 소재 제외)한 뒤 날씨 1·
// 뉴스 1·화제 2건 안팎을 풀에 넣는다. 외부 코너 차례마다 하나씩
// 꺼내 쓰므로 한 번 수집으로 멘트 서너 번을 친다. 수집이 전부
// 실패하면 그 구간은 평소 곡 멘트로 폴백하고 방송은 끊기지 않는다.
type MaterialKind = "weather" | "news" | "issue";
interface MaterialItem {
  kind: MaterialKind;
  category: string;
  summary: string;
  source: string;
  topicKey: string;
  expiresAt: number;
}

// 날씨 기준 지역(시 단위). 다른 지역이면 좌표와 이름만 바꾸면 된다.
const WEATHER_PLACE = { name: "용인", lat: 37.2411, lon: 127.1776 };
const WEATHER_TTL_MS = 3 * 60 * 60_000;
const HEADLINE_TTL_MS = 18 * 60 * 60_000;
// 수집이 전부 실패하면 10분 동안 다시 시도하지 않는다. 외부
// 코너 차례마다 실패한 수집을 반복해 방송 시작을 늦추지 않는다.
let lastCollectFailAt = 0;

const WEATHER_CODES: Record<number, string> = {
  0: "맑음", 1: "대체로 맑음", 2: "구름 조금", 3: "흐림",
  45: "안개", 48: "안개", 51: "이슬비", 53: "이슬비", 55: "이슬비",
  56: "어는 이슬비", 57: "어는 이슬비", 61: "비", 63: "비", 65: "굵은 비",
  66: "어는 비", 67: "어는 비", 71: "눈", 73: "눈", 75: "많은 눈",
  77: "눈", 80: "소나기", 81: "소나기", 82: "강한 소나기",
  85: "눈 소나기", 86: "눈 소나기", 95: "천둥번개", 96: "우박 동반 천둥번개",
  99: "우박 동반 천둥번개",
};

async function fetchWeatherMaterial(): Promise<MaterialItem | null> {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${WEATHER_PLACE.lat}` +
      `&longitude=${WEATHER_PLACE.lon}` +
      "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m" +
      "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
      "&timezone=Asia%2FSeoul&forecast_days=1";
    const res = await fetch(url, { signal: AbortSignal.timeout(3500) });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        apparent_temperature?: number;
        weather_code?: number;
        wind_speed_10m?: number;
      };
      daily?: {
        temperature_2m_max?: number[];
        temperature_2m_min?: number[];
        precipitation_probability_max?: number[];
      };
    };
    const cur = data.current;
    if (!cur || typeof cur.temperature_2m !== "number") return null;
    const cond = WEATHER_CODES[cur.weather_code ?? -1] ?? "날씨";
    const temp = Math.round(cur.temperature_2m);
    const feels =
      typeof cur.apparent_temperature === "number"
        ? Math.round(cur.apparent_temperature)
        : temp;
    const max = data.daily?.temperature_2m_max?.[0];
    const min = data.daily?.temperature_2m_min?.[0];
    const rainProb = data.daily?.precipitation_probability_max?.[0];
    const parts = [
      `${WEATHER_PLACE.name} ${cond}, 지금 ${temp}도(체감 ${feels}도)`,
    ];
    if (typeof max === "number" && typeof min === "number") {
      parts.push(`오늘 ${Math.round(min)}~${Math.round(max)}도`);
    }
    if (typeof rainProb === "number" && rainProb >= 30) {
      parts.push(`강수 확률 ${Math.round(rainProb)}%`);
    }
    if (typeof cur.wind_speed_10m === "number" && cur.wind_speed_10m >= 20) {
      parts.push("바람이 센 편");
    }
    const day = new Date(Date.now() + 9 * 60 * 60_000)
      .toISOString()
      .slice(0, 10);
    return {
      kind: "weather",
      category: "날씨",
      summary: parts.join(", "),
      source: "Open-Meteo",
      topicKey: `weather:${day}:${cond}:${temp}`,
      expiresAt: Date.now() + WEATHER_TTL_MS,
    };
  } catch {
    return null;
  }
}

// 라디오 멘트에 맞지 않는 무거운·낚시성 헤드라인은 정제 단계에서
// 뺀다. 정치 공방, 사건·사고, 사망, 전쟁, 주가 급변, 운세·로또.
const HEADLINE_REJECT =
  /탄핵|대통령|여당|야당|민주당|국민의힘|국회|검찰|경찰|사망|숨져|숨진|살인|화재|전쟁|미사일|북한|트럼프|푸틴|시진핑|재판|구속|수사|의혹|논란|갈등|파업|시위|재난|지진|폭락|급락|운세|로또|소름|충격|경악|알고 ?보니|결국|눈물|분노|폭로|스캔들|이혼|열애|결별|사고로|참사|피해자|유족|음주운전|손절/;
const HEADLINE_PREFER =
  /음악|노래|앨범|공연|콘서트|영화|드라마|책|소설|축제|전시|미술|사진|우주|과학|연구|발견|동물|반려|음식|맛집|여행|야구|축구|농구|골프|테니스|올림픽|기록|우승|신곡|컴백|차트|빌보드|그래미|아카데미|칸|베니스|문학|시인|작가|기술|인공지능|로봇|전기차|날씨|계절|꽃|단풍|눈|바다|산/;

function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

interface Headline {
  title: string;
  source: string;
  score: number;
}

async function fetchHeadlines(
  feedUrl: string,
): Promise<Headline[]> {
  try {
    const res = await fetch(feedUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const out: Headline[] = [];
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const item = m[1] ?? "";
      const rawTitle = decodeEntities(
        item.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "",
      );
      const pubDate = item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1];
      if (pubDate) {
        const at = Date.parse(pubDate);
        if (Number.isFinite(at) && Date.now() - at > 36 * 60 * 60_000) {
          continue;
        }
      }
      // "제목 - 매체"에서 매체를 떼어 출처로 따로 든다.
      const splitAt = rawTitle.lastIndexOf(" - ");
      const title = (splitAt > 8 ? rawTitle.slice(0, splitAt) : rawTitle)
        .replace(/^\[[^\]]{1,12}\]\s*/, "")
        .replace(/^단독\s+/, "")
        .replace(/\s+/g, " ")
        .trim();
      const source = splitAt > 8 ? rawTitle.slice(splitAt + 3).trim() : "";
      if (title.length < 12 || title.length > 72) continue;
      if (HEADLINE_REJECT.test(title)) continue;
      if (/[?？]$|\.\.\.$|…$/.test(title)) continue;
      let score = HEADLINE_PREFER.test(title) ? 2 : 0;
      if (title.length >= 18 && title.length <= 48) score += 1;
      out.push({ title, source, score });
    }
    return out.sort((a, b) => b.score - a.score);
  } catch {
    return [];
  }
}

const NEWS_FEEDS: { kind: MaterialKind; category: string; url: string }[] = [
  {
    kind: "news",
    category: "주요 뉴스",
    url: "https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko",
  },
  {
    kind: "news",
    category: "기술",
    url: "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=ko&gl=KR&ceid=KR:ko",
  },
  {
    kind: "issue",
    category: "문화·연예",
    url: "https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=ko&gl=KR&ceid=KR:ko",
  },
  {
    kind: "issue",
    category: "스포츠",
    url: "https://news.google.com/rss/headlines/section/topic/SPORTS?hl=ko&gl=KR&ceid=KR:ko",
  },
  {
    kind: "issue",
    category: "과학",
    url: "https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=ko&gl=KR&ceid=KR:ko",
  },
];

// 한 번 수집해 정제한 소재 서너 건을 풀에 넣는다. 날씨 1·뉴스 1·
// 화제 2 구성을 목표로 하되, 어느 쪽이 실패하면 다른 쪽으로
// 채우고, 전부 실패하면 0건을 돌려줘 곡 멘트로 폴백하게 한다.
async function collectMaterials(
  ctx: Ctx,
  rc: RecentContext,
): Promise<number> {
  if (Date.now() - lastCollectFailAt < 10 * 60_000) return 0;
  const [weather, ...feedResults] = await Promise.all([
    fetchWeatherMaterial(),
    ...NEWS_FEEDS.map((f) => fetchHeadlines(f.url)),
  ]);
  const picked: MaterialItem[] = [];
  const seenSummaries = [...rc.ledgerSummaries];
  const tryAdd = (item: MaterialItem | null): boolean => {
    if (!item || picked.length >= 4) return false;
    if (rc.ledgerKeys.includes(item.topicKey)) return false;
    if (
      seenSummaries.some((s) => bigramOverlap(item.summary, s) >= 0.5)
    ) {
      return false;
    }
    picked.push(item);
    seenSummaries.push(item.summary);
    return true;
  };
  const headlineItem = (
    feedIdx: number,
    skip: number,
  ): MaterialItem | null => {
    const feed = NEWS_FEEDS[feedIdx];
    const list = feedResults[feedIdx] ?? [];
    if (!feed) return null;
    for (let i = skip; i < list.length; i++) {
      const h = list[i];
      if (!h) continue;
      const item: MaterialItem = {
        kind: feed.kind,
        category: feed.category,
        summary: h.title,
        source: h.source,
        topicKey: `${feed.kind}:${h.title.replace(/\s+/g, "")}`,
        expiresAt: Date.now() + HEADLINE_TTL_MS,
      };
      if (
        !rc.ledgerKeys.includes(item.topicKey) &&
        !seenSummaries.some((s) => bigramOverlap(item.summary, s) >= 0.5)
      ) {
        return item;
      }
    }
    return null;
  };
  tryAdd(weather);
  // 뉴스 1건(주요 뉴스에서 가벼운 것, 없으면 기술), 화제 2건
  // (문화·연예 1 + 스포츠/과학 중 점수 높은 쪽 1).
  if (!tryAdd(headlineItem(0, 0))) tryAdd(headlineItem(1, 0));
  tryAdd(headlineItem(2, 0));
  const sports = headlineItem(3, 0);
  const science = headlineItem(4, 0);
  const sportsScore = feedResults[3]?.[0]?.score ?? -1;
  const scienceScore = feedResults[4]?.[0]?.score ?? -1;
  if (!tryAdd(sportsScore >= scienceScore ? sports : science)) {
    tryAdd(sportsScore >= scienceScore ? science : sports);
  }
  // 구성이 모자라면 남은 피드에서 채워 서너 건을 맞춘다.
  for (let f = 0; f < NEWS_FEEDS.length && picked.length < 4; f++) {
    for (let skip = 1; skip < 6 && picked.length < 4; skip++) {
      if (tryAdd(headlineItem(f, skip))) break;
    }
  }
  if (picked.length === 0) {
    lastCollectFailAt = Date.now();
    return 0;
  }
  const db = ctx.db<typeof schema>();
  const now = Date.now();
  let inserted = 0;
  for (const item of picked) {
    const rows = await db
      .insert(schema.mentMaterials)
      .values({
        kind: item.kind,
        category: item.category,
        summary: item.summary,
        source: item.source,
        topicKey: item.topicKey,
        fetchedAt: now,
        expiresAt: item.expiresAt,
      })
      .onConflictDoNothing()
      .returning({ id: schema.mentMaterials.id })
      .catch(() => []);
    inserted += rows.length;
  }
  // 오래된 풀 행은 잘라 무한히 자라지 않게 한다.
  await db
    .delete(schema.mentMaterials)
    .where(lte(schema.mentMaterials.expiresAt, now - HEADLINE_TTL_MS))
    .catch(() => undefined);
  if (inserted === 0) lastCollectFailAt = Date.now();
  return inserted;
}

// 풀에서 소재 하나를 꺼낸다. 풀이 비어 있으면 그때 한 번 수집한다.
// 종류가 한쪽으로 치우치지 않게 최근 외부 코너에서 안 쓴 종류를
// 먼저 고르고, 꺼낸 소재는 그 자리에서 사용 표시해 다시 안 나온다.
async function pickMaterial(
  ctx: Ctx,
  rc: RecentContext,
): Promise<MaterialItem | null> {
  const db = ctx.db<typeof schema>();
  const loadUnused = () =>
    db
      .select()
      .from(schema.mentMaterials)
      .where(
        and(
          isNull(schema.mentMaterials.usedAt),
          gt(schema.mentMaterials.expiresAt, Date.now()),
        ),
      )
      .orderBy(asc(schema.mentMaterials.id))
      .catch(() => [] as (typeof schema.mentMaterials.$inferSelect)[]);
  let unused = await loadUnused();
  if (unused.length === 0) {
    const got = await collectMaterials(ctx, rc).catch(() => 0);
    if (got === 0) return null;
    unused = await loadUnused();
  }
  // 장부에 이미 오른 소재(다른 기기가 먼저 쓴 경우)는 건너뛴다.
  const fresh = unused.filter((r) => !rc.ledgerKeys.includes(r.topicKey));
  if (fresh.length === 0) return null;
  const recentExternal = rc.recentTypes.filter((t) =>
    EXTERNAL_TYPES.includes(t),
  );
  const ranked = [...fresh].sort((a, b) => {
    const ai = recentExternal.indexOf(a.kind);
    const bi = recentExternal.indexOf(b.kind);
    const as = ai === -1 ? 99 : ai;
    const bs = bi === -1 ? 99 : bi;
    return bs - as || a.id - b.id;
  });
  const chosen = ranked[0];
  if (!chosen) return null;
  await db
    .update(schema.mentMaterials)
    .set({ usedAt: Date.now() })
    .where(eq(schema.mentMaterials.id, chosen.id))
    .catch(() => undefined);
  return {
    kind: chosen.kind as MaterialKind,
    category: chosen.category,
    summary: chosen.summary,
    source: chosen.source,
    topicKey: chosen.topicKey,
    expiresAt: chosen.expiresAt,
  };
}

// 마지막 선곡 기준(방송 주제·장르·목소리·멘트 길이)은 서버 settings
// 한 행에 저장한다. 기기 localStorage에만 두면 앱을 다시 열 때
// 저장소가 비거나 다른 기기에서 열면 기준이 사라져, 잡아 둔 주제와
// 다른 곡이 나간다. 재생 자체는 기기별 독립이고, 기준만 마지막
// 사용값을 이어받는다.
type CriteriaPatch = {
  genre?: Genre;
  topic?: string | null;
  voice?: string;
  mentLength?: MentLength;
};

async function loadCriteria(ctx: Ctx): Promise<{
  genre: string | null;
  topic: string | null;
  voice: string | null;
  mentLength: string | null;
}> {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.id, 1));
  return {
    genre: row?.genre ?? null,
    topic: row?.topic ?? null,
    // 옛 저장값 "device"(기기 음성)는 기본 목소리로 돌려준다.
    voice: row?.voice === "device" ? "lily" : (row?.voice ?? null),
    mentLength: row?.mentLength ?? null,
  };
}

async function saveCriteria(ctx: Ctx, patch: CriteriaPatch): Promise<void> {
  const values: {
    genre?: Genre;
    topic?: string | null;
    voice?: string;
    mentLength?: MentLength;
  } = {};
  if (patch.genre !== undefined) values.genre = patch.genre;
  if ("topic" in patch) values.topic = patch.topic ?? null;
  // 기기 음성(기계소리)은 제거됐다. 옛 클라이언트가 보내도 저장하지 않는다.
  if (patch.voice !== undefined)
    values.voice = patch.voice === "device" ? "lily" : patch.voice;
  if (patch.mentLength !== undefined) values.mentLength = patch.mentLength;
  if (Object.keys(values).length === 0) return;
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.id, 1));
  if (row) {
    await db
      .update(schema.settings)
      .set(values)
      .where(eq(schema.settings.id, 1));
    // 주제·장르(팝송 등)·목소리·멘트 길이가 실제로 바뀌면, 옛
    // 기준으로 미리 준비해 둔 멘트·곡은 재사용하지 않고 폐기한다.
    // 같은 값을 다시 저장하는 호출(nextSegment·채팅마다 온다)은
    // 준비분을 건드리지 않아 종료 후 재시작 때 그대로 이어진다.
    const storedVoice = row.voice === "device" ? "lily" : row.voice;
    const changed =
      (values.genre !== undefined && values.genre !== row.genre) ||
      ("topic" in values && (values.topic ?? null) !== (row.topic ?? null)) ||
      (values.voice !== undefined && values.voice !== storedVoice) ||
      (values.mentLength !== undefined &&
        values.mentLength !== row.mentLength);
    if (changed) await invalidatePreparedSegments(ctx);
  } else {
    await db.insert(schema.settings).values({ id: 1, ...values });
  }
}

// PD 의도 판정 보조. 퀴즈가 열려 있을 때 "조용한 팝송" 같은
// 방향 명사구를 오답으로 채점하던 사고(v55)를 막는다. 모델
// 분류가 흔들려도, 장르·분위기·시대 방향이 분명한 짧은 말은
// 서버가 주제로 확정한다. 단 장르·분위기 자체를 묻는 퀴즈의
// 답일 수 있으면 모델 판정을 존중한다.
type MusicDirection = { topic: string; oneSong: boolean };

const MUSIC_GENRE =
  "팝송|팝|재즈|발라드|록|락|힙합|랩|알앤비|R&B|클래식|트로트|인디|포크|블루스|소울|펑크|디스코|댄스곡|댄스|케이팝|K-?POP|제이팝|시티팝|보사노바|뉴에이지|피아노곡|연주곡|OST|캐럴|샹송|칸초네";
const MUSIC_MOOD =
  "조용한|잔잔한|신나는|밝은|우울한|슬픈|따뜻한|시원한|몽환적인|감성적인|편안한|차분한|경쾌한|애절한|달달한|쓸쓸한|흥겨운|포근한|아련한|청량한|나른한|고요한|부드러운|강렬한|시끄러운|잔잔|조용|차분|편안";

function musicDirectionOf(raw: string): MusicDirection | null {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text || text.length > 40) return null;
  if (/[?？]|좋아|좋네|싫어|어때|뭐야|왜|어떻게/.test(text)) return null;
  const oneSong = /하나만|한\s*곡만|한곡만|이번만|한\s*곡$|한곡$/.test(text);
  const cleaned = text
    .replace(
      /\s*(으로\s*틀어줘|로\s*틀어줘|틀어줘|틀어 줘|틀어|들려줘|들려 줘|재생해줘|재생해 줘|재생|플레이해줘|플레이|골라줘|해줘|해 줘|부탁해|부탁|좀|하나만|한\s*곡만|한곡만|이번만)\s*$/,
      "",
    )
    .replace(/\s*(으로|로)\s*$/, "")
    .trim();
  if (cleaned.length < 2) return null;
  const genreRe = new RegExp(`(?:${MUSIC_GENRE})`, "i");
  const moodRe = new RegExp(`^(?:${MUSIC_MOOD})(?=\\s|$)`);
  const eraRe = /^(?:\d{2,4}년대|옛날|추억의|최신|요즘)(?=\s|$)/;
  const songNounRe = /(?:노래|곡|음악|팝송|발라드)(?:들)?$/;
  const bareMoodRe = new RegExp(
    `^(?:${MUSIC_MOOD})(?:\\s*(?:거|것|노래|곡|음악))?$`,
  );
  const direction =
    genreRe.test(cleaned) ||
    bareMoodRe.test(cleaned) ||
    eraRe.test(cleaned) ||
    (moodRe.test(cleaned) && songNounRe.test(cleaned)) ||
    /^(?:비\s*오는\s*날|새벽|밤|아침|저녁|드라이브|운동|공부|잠|휴식).*(?:노래|곡|음악|재즈|팝|발라드)$/.test(
      cleaned,
    );
  if (!direction) return null;
  // 긴 문장 속 장르 언급("재즈는 왜 어려울까")은 방향 지시가
  // 아니다. 짧은 명사구이거나 틀어달라는 동사가 붙은 경우만.
  const hasPlayVerb = /틀어|들려|재생|플레이|골라|해줘|부탁/.test(text);
  if (cleaned.split(" ").length > 4 && !hasPlayVerb) return null;
  return { topic: cleaned.slice(0, 120), oneSong };
}

// 직전 멘트의 마지막 질문이 장르·분위기 자체를 묻는지. 그렇다면
// "재즈" 같은 답은 방향 지시가 아니라 퀴즈 답일 수 있다.
function quizAsksGenre(ment: string): boolean {
  const sentences = ment.split(/(?<=[?？.。!])\s+/);
  const question =
    [...sentences].reverse().find((s) => /[?？]/.test(s)) ?? ment;
  return /장르|분위기|스타일|어떤\s*음악|무슨\s*음악/.test(question);
}

function isCorrectionIntent(text: string): boolean {
  return /정답.*아니|답.*아니|틀어달라는|틀어 달라는|그\s*말\s*아니|그게\s*아니|아까\s*(?:말한|한)\s*거|오해/.test(
    text,
  );
}

function directionReply(
  topic: string,
  broadcasting: boolean,
  firstSong: { title: string; artist: string } | null,
  correction: boolean,
): string {
  const head = correction
    ? `아, 정답이 아니라 틀어달라는 말씀이었네요. ‘${topic}’ 방향으로 고정했어요.`
    : `알겠어요. ‘${topic}’ 방향으로 고정했어요.`;
  const song = firstSong
    ? ` 첫 곡은 ${firstSong.artist} - ${firstSong.title}로 접수했어요.`
    : "";
  return broadcasting
    ? `${head}${song} 지금 곡은 끊지 않고 다음 멘트부터 그쪽으로 이어갈게요.`
    : `${head}${song} 바로 방송 시작할게요. 첫 멘트부터 그쪽으로 이어갈게요.`;
}

// 모델이 topicDirective를 비워도, 청취자 말이 명백히 계속 이어갈
// 방향이면 주제로 확정한다. 예: "빅뱅 히스토리와 함께 플레이"는
// 멘트에서 "이 방향으로 계속 이어가죠"라고 약속해 놓고 주제가
// 저장되지 않아 다음 곡부터 딴곡(아이유·이소라)이 나갔다.
function deriveTopicFallback(text: string, ment: string): string | null {
  const t = text.trim();
  if (/하나만|한\s*곡만|한곡만|이번만/.test(t)) return null;
  const history = /히스토리|역사|연대기|디스코그래피|전곡/.test(t);
  const ongoing =
    /위주로|테마로|쭉|계속|곡들만|노래들만|만\s*(틀|재생|플레이)|방향으로|스타일로|분위기로/.test(t);
  const playIntent = /틀어|플레이|재생|들려|가자|해줘|해\s*줘|부탁/.test(t);
  const mentPromise = /이 방향으로 계속|계속 이어가|이대로 계속|계속 이 방향/.test(ment);
  if (!((history || ongoing) && playIntent) && !(mentPromise && (history || ongoing))) {
    return null;
  }
  const cleaned = t
    .replace(/\s*(플레이|재생해줘|재생해 줘|재생|틀어줘|틀어 줘|틀어|들려줘|들려 줘|해줘|해 줘|부탁해|부탁)\s*$/, "")
    .replace(/\s*(와 함께|과 함께)\s*$/, "")
    .trim()
    .slice(0, 120);
  return cleaned.length >= 2 ? cleaned : null;
}

const segmentSchema = z.object({
  segmentKey: z.string().min(1).max(80).default(""),
  ment: z.string().min(1),
  songTitle: z.string(),
  songArtist: z.string(),
  videoId: z.string().nullable(),
  videoTitle: z.string().nullable(),
  altVideoIds: z.array(z.string()),
  audioBlobKey: z.string().nullable(),
  audioUrl: z.string().nullable(),
  voice: z.string().nullable(),
  voiceError: z.string().nullable(),
  previewUrl: z.string().nullable(),
  artworkUrl: z.string().nullable(),
  songAudioBlobKey: z.string().nullable(),
  songAudioUrl: z.string().nullable(),
  // 서버가 전곡 다운로드를 시도했다가 실패로 끝난 경우 true.
  // 클라이언트가 같은 다운로드를 또 기다리지 않고 바로 폴백한다.
  songDownloadFailed: z.boolean(),
  segmentType: z.string().nullable().default(null),
  corner: z.string().nullable().default(null),
  genre: z.string().nullable().default(null),
  // 이번 멘트 소재(장부 기록용). 외부 소재는 풀 소재 키, 그 외는
  // 모델이 적은 소재 한 줄이다. 옛 준비분 JSON에는 없어 기본값 null.
  topicKey: z.string().nullable().default(null),
  topicSummary: z.string().nullable().default(null),
  // 채팅 답장처럼 곡이 없는 구간은 멘트 뒤 이전 곡으로 돌아간다.
  playSong: z.boolean().default(true),
  // v75 청크 계획. 구간은 전체 멘트 합성을 기다리지 않고 먼저
  // 반환되고, 클라이언트는 첫 청크부터 합성·재생하며 나머지를
  // 병렬로 이어 붙인다. 옛 준비분 JSON에는 없어 기본값 []다.
  mentChunks: z.array(z.string()).default([]),
  // 프리페치 중 클라이언트가 미리 합성해 둔 청크 재생 URL.
  // 서버가 채우지 않고 클라이언트 메모리에서만 채워진다.
  mentChunkAudioUrls: z.array(z.string().nullable()).default([]),
});

// 전곡 음원 다운로드(냥튜브 방식). videoId 단위로 blob에 캐시해
// 같은 곡은 다시 받지 않는다. 실패하면 null — 클라이언트가
// 30초 미리듣기/유튜브 임베드로 폴백한다.
// 같은 곡을 프리페치와 클라이언트가 동시에 받으려 하면 한 번만 받는다.
const downloadInFlight = new Map<
  string,
  Promise<{ blobKey: string; url: string } | null>
>();

async function downloadSongAudio(
  ctx: Ctx,
  videoId: string,
): Promise<{ blobKey: string; url: string } | null> {
  const running = downloadInFlight.get(videoId);
  if (running) return running;
  const task = downloadSongAudioInner(ctx, videoId).finally(() => {
    if (downloadInFlight.get(videoId) === task) {
      downloadInFlight.delete(videoId);
    }
  });
  downloadInFlight.set(videoId, task);
  return task;
}

async function downloadSongAudioInner(
  ctx: Ctx,
  videoId: string,
): Promise<{ blobKey: string; url: string } | null> {
  const key = `song/${videoId}.m4a`;
  try {
    const existing = await ctx.blobs.head(key).catch(() => null);
    if (existing) return { blobKey: key, url: await ctx.blobs.getUrl(key) };
    const result = await ctx.executePrivileged(voiceContracts.downloadSong, {
      videoId,
    });
    if (!result.ok || !result.audioBase64) return null;
    const bytes = Uint8Array.from(atob(result.audioBase64), (c) =>
      c.charCodeAt(0),
    );
    await ctx.blobs.put(key, bytes, { contentType: "audio/mp4" });
    return { blobKey: key, url: await ctx.blobs.getUrl(key) };
  } catch {
    return null;
  }
}

// 후보 영상 중 전곡 다운로드가 되는 곡을 고른다. 한 후보를 끝까지
// 기다리면 그 영상이 늦거나 실패할 때(yt-dlp 재시도까지 수십 초)
// 멘트 시간이 다 가도 전곡이 없어 30초 미리듣기로 떨어진다.
// 첫 후보가 8초 안에 안 끝나면 다음 후보를 겹쳐 시작하고(헤지),
// 실패하면 즉시 다음 후보로 넘어간다. 먼저 성공한 쪽을 쓴다.
async function downloadFirstCandidate(
  ctx: Ctx,
  videos: { videoId: string; videoTitle: string }[],
): Promise<{
  videoId: string;
  videoTitle: string;
  blobKey: string;
  url: string;
} | null> {
  const candidates = videos.slice(0, 3);
  if (candidates.length === 0) return null;
  return new Promise((resolve) => {
    let settled = false;
    let pending = 0;
    const launched = new Array<boolean>(candidates.length).fill(false);
    const launch = (i: number) => {
      if (settled || i >= candidates.length || launched[i]) return;
      launched[i] = true;
      pending += 1;
      const v = candidates[i];
      if (!v) return;
      const hedgeTimer = setTimeout(() => launch(i + 1), 8000);
      void downloadSongAudio(ctx, v.videoId)
        .catch(() => null)
        .then((got) => {
          clearTimeout(hedgeTimer);
          pending -= 1;
          if (settled) return;
          if (got) {
            settled = true;
            resolve({ ...v, blobKey: got.blobKey, url: got.url });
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
}

type SongDownload = {
  videoId: string;
  videoTitle: string;
  blobKey: string;
  url: string;
} | null;

// 영상 해결과 전곡 다운로드를 한 번에 건다. 첫 후보 배치가 나오는
// 즉시 다운로드를 시작하고(전체 후보 조회 완료를 기다리지 않음),
// 다운로드가 구간 반환 뒤에 끝나도 기록 행에 전곡 음원을 붙여 둔다.
// 안 붙이면 그 곡을 나중에 기록에서 다시 틀 때 songAudioUrl이 없어
// 또 미리듣기부터 나가고, 잠시 뒤에야 전곡이 되는 일이 반복된다.
function attachSongAudioLater(
  ctx: Ctx,
  messageId: number,
  downloadPromise: Promise<SongDownload>,
): void {
  void downloadPromise
    .then(async (got) => {
      if (!got) return;
      const db = ctx.db<typeof schema>();
      // 기록의 videoId는 구간이 확정한 정식 음원을 그대로 둔다.
      // 대체 후보(MV 등) 다운로드가 먼저 끝나도 videoId까지
      // 그쪽으로 바꿔 버리면 기록에서 다시 틀 때 MV·방송 영상이
      // 나가므로, 전곡 키만 붙인다. 같은 영상 키가 이미 있으면
      // 덮지 않고, 비어 있을 때만 대체 후보 음원을 폴백으로 둔다
      // (toMessage가 videoId 기준 blob을 먼저 믿는다).
      await db
        .update(schema.messages)
        .set({ songAudioBlobKey: got.blobKey })
        .where(
          and(
            eq(schema.messages.id, messageId),
            or(
              eq(schema.messages.videoId, got.videoId),
              isNull(schema.messages.songAudioBlobKey),
            ),
          ),
        );
      ctx.invalidateQueries();
    })
    .catch(() => undefined);
}

// 옛 기록·저장한 곡에 남은 비공식 영상(배경음악·반주 등)을 직접
// 재생할 때의 가드. 기록에서 곡 제목·가수를 알 수 있을 때만
// oEmbed 제목·채널을 확인하고, 비공식 표식이 있으면 공식 음원을
// 새로 찾아 그 전곡을 돌려주며 기록의 영상도 공식 것으로 바꾼다.
// 공식 후보를 못 찾으면 재생하지 않는다. 확인 자체가 실패하면
// (oEmbed 장애) 재생을 끊지 않고 원래 경로로 진행한다.
async function replaceNonOfficialAudio(
  ctx: Ctx,
  videoId: string,
): Promise<{ audioUrl: string | null; error: string | null } | null> {
  if (verifiedOfficialVideoIds.has(videoId)) return null;
  const db = ctx.db<typeof schema>();
  const [messageRow] = await db
    .select({ title: schema.messages.songTitle, artist: schema.messages.songArtist })
    .from(schema.messages)
    .where(eq(schema.messages.videoId, videoId))
    .limit(1);
  const [savedRow] = messageRow?.title
    ? []
    : await db
        .select({ title: schema.savedSongs.title, artist: schema.savedSongs.artist })
        .from(schema.savedSongs)
        .where(eq(schema.savedSongs.videoId, videoId))
        .limit(1);
  const [playedRow] =
    messageRow?.title || savedRow?.title
      ? []
      : await db
          .select({ title: schema.playedSongs.title, artist: schema.playedSongs.artist })
          .from(schema.playedSongs)
          .where(eq(schema.playedSongs.videoId, videoId))
          .limit(1);
  const context = messageRow?.title
    ? { title: messageRow.title, artist: messageRow.artist ?? "" }
    : savedRow?.title
      ? { title: savedRow.title, artist: savedRow.artist }
      : playedRow?.title
        ? { title: playedRow.title, artist: playedRow.artist }
        : null;
  // 곡 맥락을 모르는 영상(구간 대체 후보 등)은 선곡 단계에서 이미
  // 공식 필터를 통과한 것으로 본다.
  if (!context) return null;
  let oeTitle = "";
  let oeAuthor = "";
  try {
    const oe = await fetch(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!oe.ok) return null;
    const body = (await oe.json()) as { title?: string; author_name?: string };
    oeTitle = body.title ?? "";
    oeAuthor = body.author_name ?? "";
  } catch {
    return null;
  }
  if (!oeTitle) return null;
  // 옛 기록 영상이 같은 제목의 딴 가수 곡이거나 제목 부분 포함
  // ('사랑' 기록에 '사랑이 잘' 영상)이면 다른 곡이라 재생하지
  // 않고 공식 음원으로 교체한다. 가수 증거가 없거나 핵심 제목이
  // 어긋나는 정도는(레이블 채널·번역 제목) 정식 음원이 있을
  // 때만 교체하고 없으면 원래 영상을 유지한다.
  const match = analyzeSongMatch(
    oeTitle,
    oeAuthor,
    context.artist,
    context.title,
  );
  const wrongSong =
    match.partialTitleMatch ||
    (match.isTopic && !match.channelMatch && !match.genericTopicChannel) ||
    (!match.coreTitleMatch &&
      match.isTopic &&
      match.channelMatch &&
      !isTranslatedTitleForm(context.title, oeTitle));
  const softMismatch =
    !wrongSong &&
    ((!match.coreTitleMatch && !(match.isTopic && match.channelMatch)) ||
      (!match.artistEvidence &&
        !(match.isTopic && match.genericTopicChannel && match.plainExactTitle)));
  const hardReason =
    nonOfficialReason(`${oeTitle} ${oeAuthor}`, context) ??
    (wrongSong ? "다른 곡" : null);
  // MV·번역 버전·방송/행사 영상으로 기록된 옛 곡은 정식 음원이
  // 있으면 그걸로 바꿔 튼다. 정식 음원을 못 찾으면 재생을 막지
  // 않고 원래 영상으로 진행한다(배경음악 같은 비공식만 재생을
  // 막는다).
  const softReason =
    !hardReason &&
    (softMismatch ||
      MV_MARKER_RE.test(oeTitle) ||
      isProgramEventTitle(oeTitle, context) ||
      !!translatedVersionReason(`${oeTitle} ${oeAuthor}`, context));
  if (!hardReason && !softReason) {
    markVerifiedOfficial(videoId);
    return null;
  }
  const videos = await resolveYouTube(context.artist, context.title);
  const usable = softReason
    ? videos.filter(
        (v) =>
          v.videoId !== videoId &&
          !v.isProgramEvent &&
          (v.isOfficialAudio ||
            (v.isTopic && (v.topicVerified || v.plainExactTitle))),
      )
    : videos;
  const got = await downloadFirstCandidate(ctx, usable);
  if (!got) {
    if (softReason) return null;
    return {
      audioUrl: null,
      error: "공식 음원을 찾지 못해 이 곡은 재생하지 않았어요.",
    };
  }
  await db
    .update(schema.messages)
    .set({
      videoId: got.videoId,
      videoTitle: got.videoTitle || null,
      songAudioBlobKey: got.blobKey,
    })
    .where(eq(schema.messages.videoId, videoId))
    .catch(() => undefined);
  await db
    .update(schema.savedSongs)
    .set({ videoId: got.videoId })
    .where(eq(schema.savedSongs.videoId, videoId))
    .catch(() => undefined);
  await db
    .update(schema.playedSongs)
    .set({ videoId: got.videoId })
    .where(eq(schema.playedSongs.videoId, videoId))
    .catch(() => undefined);
  ctx.invalidateQueries();
  return { audioUrl: got.url, error: null };
}

// 완성된 다음 구간을 서버가 붙잡아 둔다. 생성이 길어 앱이 결과
// 확인 시간을 넘기면 화면은 오류로 끝나지만 구간 자체는 완성돼
// 있다. 예전에는 그 구간이 버려져 프리페치가 곡 내내 실패하고
// 곡 종료 뒤에도 같은 생성을 반복하다 방송이 멈췄다(2026-12-19
// 실측: 곡 종료·"곡 준비가 늦어 다시 확인하는 중"에서 정지).
// 이제 같은 기기·같은 선곡 기준의 재확인 요청은 완성 구간을
// 곧바로 받고, 진행 중인 생성에는 새 생성을 겹치지 않고 붙는다.
// 완성 구간은 DB(prepared_segments)에도 기기별로 보관해, 곡을
// 듣다가 방송을 종료해도 준비된 멘트·곡을 폐기하지 않고 다음에
// 방송을 시작할 때(앱을 다시 열어도) 바로 이어 튼다. 단
// 주제·장르(팝송 등)·목소리·멘트 길이가 바뀌면(saveCriteria)
// 전부 폐기하고, 준비 뒤 채팅이 들어왔거나 최근 재생 목록에
// 이미 있는 곡이면 낡은 것으로 버린다. 실제로 재생이 확정되면
// (revealSegment) 캐시와 DB에서 지운다.
type PreparedSegment = {
  segment: z.infer<typeof segmentSchema>;
  downloadPromise: Promise<SongDownload>;
};
// 준비 큐 칸(v80): 0=다음, 1=다다음. 앞 칸이 재생 확정되면
// 뒤 칸 캐시·생성 중 항목·DB 행이 0번으로 승격된다.
type PreparedKeyArgs = {
  deviceId: string;
  queueSlot: number;
  genre?: string;
  voice?: string;
  mentLength?: string;
  topic?: string | null;
  pendingRequestId?: number | null;
};
const preparedSegmentCache = new Map<
  string,
  {
    prepared: PreparedSegment;
    at: number;
    // contextAt: 생성이 시작돼 맥락을 읽은 시각. 그 뒤에 채팅이
    // 들어왔으면 준비분 멘트가 그 맥락을 모르므로 낡은 것으로 본다.
    contextAt: number;
    // 승격 시 키를 다시 만들 재료.
    keyArgs: PreparedKeyArgs;
  }
>();
type SegmentGenerationEntry = {
  promise: Promise<PreparedSegment>;
  contextAt: number;
  // 승격으로 칸이 바뀌면 key·keyArgs.queueSlot도 함께 바뀐다.
  // 완성 핸들러는 이 현재 키 기준으로 캐시·DB에 보관한다.
  key: string;
  keyArgs: PreparedKeyArgs;
};
const segmentGenerationInFlight = new Map<string, SegmentGenerationEntry>();
const PREPARED_SEGMENT_TTL_MS = 15 * 60_000;

function preparedSegmentKey(args: PreparedKeyArgs): string {
  return [
    args.deviceId,
    // 큐 칸이 다르면 같은 기준이어도 다른 구간이다(다음/다다음).
    `slot:${args.queueSlot}`,
    args.genre ?? "mix",
    args.voice ?? "",
    args.mentLength ?? "normal",
    args.topic ?? "",
    // PD가 접수한 신청곡이 있으면 그 곡 구간만 준비분으로 인정한다.
    // 접수 전에 만든 준비분·생성 중 구간을 신청곡 구간으로 착각해
    // 돌려주면 신청곡이 한 곡 뒤로 밀린다.
    args.pendingRequestId ? `req:${args.pendingRequestId}` : "",
  ].join("|");
}

function forgetPreparedSegment(segmentKey: string | null | undefined): void {
  if (!segmentKey) return;
  for (const [key, entry] of preparedSegmentCache) {
    if (entry.prepared.segment.segmentKey === segmentKey) {
      preparedSegmentCache.delete(key);
    }
  }
}

// 준비분을 만든 선곡 기준. 꺼낼 때 지금 기준과 전부 같을 때만
// 재사용한다(하나라도 다르면 폐기하고 새로 만든다).
type PreparedCriteria = {
  genre: Genre;
  voice?: Voice;
  mentLength: MentLength;
  topic: string | null;
  pendingRequestId: number | null;
};

async function savePreparedSegment(
  ctx: Ctx,
  deviceId: string,
  queueSlot: number,
  segment: z.infer<typeof segmentSchema>,
  criteria: PreparedCriteria,
  contextAt: number,
): Promise<void> {
  const values = {
    deviceId,
    queueSlot,
    segmentKey: segment.segmentKey,
    segmentJson: JSON.stringify(segment),
    genre: criteria.genre,
    voice: criteria.voice ?? null,
    mentLength: criteria.mentLength,
    topic: criteria.topic,
    pendingRequestId: criteria.pendingRequestId,
    contextAt,
    createdAt: Date.now(),
  };
  try {
    const db = ctx.db<typeof schema>();
    // 이미 재생돼 기록에 오른 구간은 보관하지 않는다(보관 저장이
    // 재생 확정보다 늦게 도착한 경우).
    if (segment.segmentKey) {
      const [recorded] = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(eq(schema.messages.segmentKey, segment.segmentKey));
      if (recorded) return;
    }
    await db
      .insert(schema.preparedSegments)
      .values(values)
      .onConflictDoUpdate({
        target: [
          schema.preparedSegments.deviceId,
          schema.preparedSegments.queueSlot,
        ],
        set: values,
      });
  } catch {
    // 보관에 실패해도 이번 구간 재생은 그대로 간다. 다음 시작에
    // 새로 만들 뿐이다.
  }
}

async function deletePreparedSegmentRow(
  ctx: Ctx,
  deviceId: string,
  queueSlot: number,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .delete(schema.preparedSegments)
    .where(
      and(
        eq(schema.preparedSegments.deviceId, deviceId),
        eq(schema.preparedSegments.queueSlot, queueSlot),
      ),
    )
    .catch(() => undefined);
}

async function loadPreparedSegment(
  ctx: Ctx,
  deviceId: string,
  queueSlot: number,
): Promise<{
  segment: z.infer<typeof segmentSchema>;
  genre: string;
  voice: string | null;
  mentLength: string;
  topic: string | null;
  pendingRequestId: number | null;
  contextAt: number;
} | null> {
  try {
    const db = ctx.db<typeof schema>();
    const [row] = await db
      .select()
      .from(schema.preparedSegments)
      .where(
        and(
          eq(schema.preparedSegments.deviceId, deviceId),
          eq(schema.preparedSegments.queueSlot, queueSlot),
        ),
      );
    if (!row) return null;
    const parsed = segmentSchema.safeParse(JSON.parse(row.segmentJson));
    if (!parsed.success || parsed.data.segmentKey !== row.segmentKey) {
      await deletePreparedSegmentRow(ctx, deviceId, queueSlot);
      return null;
    }
    return {
      segment: parsed.data,
      genre: row.genre,
      voice: row.voice,
      mentLength: row.mentLength,
      topic: row.topic,
      pendingRequestId: row.pendingRequestId,
      contextAt: row.contextAt,
    };
  } catch {
    return null;
  }
}

// 재생이 확정된 구간은 메모리 캐시와 DB 보관분에서 함께 지운다.
// 안 지우면 다음 방송 시작이 같은 멘트·곡을 다시 돌려준다.
async function forgetPreparedSegmentDurable(
  ctx: Ctx,
  segmentKey: string | null | undefined,
): Promise<void> {
  forgetPreparedSegment(segmentKey);
  if (!segmentKey) return;
  const db = ctx.db<typeof schema>();
  await db
    .delete(schema.preparedSegments)
    .where(eq(schema.preparedSegments.segmentKey, segmentKey))
    .catch(() => undefined);
}

// 앞 칸 구간이 재생 확정되면 뒤 칸(다다음) 준비분을 앞 칸으로
// 승격한다(v80). 메모리 캐시·생성 중 항목·DB 행 모두 1번에서
// 0번으로 옮겨, 다음 준비 요청(queueSlot 0)이 같은 구간을
// 돌려주고 새 뒤 칸(queueSlot 1)은 새로 만든다. 재생 확정된
// 구간이 앞 칸 준비분이 아니었는데 앞 칸 준비분이 따로 있으면
// (직접 재생 등) 승격하지 않고 확정 구간만 지운다.
async function promotePreparedQueue(
  ctx: Ctx,
  deviceId: string,
  revealedSegmentKey: string | null | undefined,
): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.preparedSegments)
    .where(eq(schema.preparedSegments.deviceId, deviceId))
    .catch(() => []);
  const cacheEntries = [...preparedSegmentCache.entries()].filter(
    ([, entry]) => entry.keyArgs.deviceId === deviceId,
  );
  const frontRow = rows.find((row) => row.queueSlot === 0);
  const frontCache = cacheEntries.find(
    ([, entry]) => entry.keyArgs.queueSlot === 0,
  );
  const revealedWasFront =
    (!!revealedSegmentKey &&
      (frontRow?.segmentKey === revealedSegmentKey ||
        frontCache?.[1].prepared.segment.segmentKey ===
          revealedSegmentKey)) ||
    (!frontRow && !frontCache);
  await forgetPreparedSegmentDurable(ctx, revealedSegmentKey);
  if (!revealedWasFront) return;
  // 캐시 승격: 뒤 칸 항목의 키를 0번 칸으로 다시 만든다.
  for (const [key, entry] of cacheEntries) {
    if (entry.keyArgs.queueSlot !== 1) continue;
    preparedSegmentCache.delete(key);
    entry.keyArgs = { ...entry.keyArgs, queueSlot: 0 };
    preparedSegmentCache.set(preparedSegmentKey(entry.keyArgs), entry);
  }
  // 생성 중 승격: 완성 핸들러가 현재 키·칸으로 보관하게 한다.
  for (const [key, entry] of [...segmentGenerationInFlight.entries()]) {
    if (entry.keyArgs.deviceId !== deviceId || entry.keyArgs.queueSlot !== 1) {
      continue;
    }
    segmentGenerationInFlight.delete(key);
    entry.keyArgs = { ...entry.keyArgs, queueSlot: 0 };
    entry.key = preparedSegmentKey(entry.keyArgs);
    segmentGenerationInFlight.set(entry.key, entry);
  }
  // DB 승격: 남은 0번 행(낡은 잔재)을 비우고 1번 행을 옮긴다.
  await deletePreparedSegmentRow(ctx, deviceId, 0);
  await db
    .update(schema.preparedSegments)
    .set({ queueSlot: 0 })
    .where(
      and(
        eq(schema.preparedSegments.deviceId, deviceId),
        eq(schema.preparedSegments.queueSlot, 1),
      ),
    )
    .catch(() => undefined);
}

// 선곡 기준이 바뀌거나 기록을 지우면 준비분을 전부 폐기한다.
// 진행 중인 옛 기준 생성도 완성 시 보관되지 않게 함께 끊는다
// (완성 핸들러가 자기 항목이 아직 등록돼 있을 때만 저장한다).
async function invalidatePreparedSegments(ctx: Ctx): Promise<void> {
  preparedSegmentCache.clear();
  segmentGenerationInFlight.clear();
  const db = ctx.db<typeof schema>();
  await db.delete(schema.preparedSegments).catch(() => undefined);
}

async function makeSegment(
  ctx: Ctx,
  args: {
    localTime: string;
    hour?: number;
    hint?: string;
    voice?: Voice;
    genre?: Genre;
    mentLength?: MentLength;
    downloadWaitMs?: number;
    deviceId?: string;
    topic?: string | null;
    avoidSongs?: string[];
    // 신청곡 공식 음원을 끝내 못 찾아 접수곡을 접은 뒤, 같은
    // 호출에서 일반 선곡으로 이어갈 때만 쓴다.
    skipPendingRequest?: boolean;
    // 큐 칸별 신청곡 지정(v80). undefined면 대기열 첫 곡,
    // null이면 신청곡 없음, id면 그 접수곡만 이번 구간으로 쓴다.
    // 다다음 칸은 두 번째 접수곡을 받아 앞 칸 신청곡과 겹치지 않는다.
    pendingRequestId?: number | null;
  },
): Promise<{
  segment: z.infer<typeof segmentSchema>;
  downloadPromise: Promise<SongDownload>;
}> {
  const segmentStartedAt = Date.now();
  const rc = await recentContext(ctx, args.deviceId, args.topic);
  const hour = args.hour ?? new Date().getHours();
  const corner = cornerForHour(hour);
  // PD가 접수한 신청곡이 대기 중이면 이번 구간은 그 곡이다.
  // 지금 곡을 끊지 않고 다음 멘트에서 이어지는 것이 접수 약속이다.
  const pendingRequest = args.skipPendingRequest
    ? null
    : args.pendingRequestId !== undefined
      ? args.pendingRequestId === null
        ? null
        : ((await loadPendingRequests(ctx, args.deviceId)).find(
            (row) => row.id === args.pendingRequestId,
          ) ?? null)
      : ((await loadPendingRequests(ctx, args.deviceId))[0] ?? null);
  let segType: string = pendingRequest
    ? "request"
    : chooseSegmentType(rc, corner.label);
  // 외부 코너 차례(서너 곡에 한 번)면 소재 풀에서 하나 꺼낸다.
  // 풀이 비었을 때만 수집하고, 수집까지 실패하면 평소 곡 멘트
  // 타입으로 폴백한다. 방송 시작·신청곡·힌트 구간은 건드리지 않는다.
  let material: MaterialItem | null = null;
  if (
    !pendingRequest &&
    !args.hint &&
    segType !== "corner" &&
    externalCornerDue(rc)
  ) {
    material = await pickMaterial(ctx, rc).catch(() => null);
    if (material) segType = material.kind;
  }
  const length = args.mentLength ?? "normal";
  const genre = args.genre ?? "mix";
  const monthMatch = args.localTime.match(/(\d{1,2})월/);
  const month = monthMatch ? Number(monthMatch[1]) : 0;
  const season =
    month >= 3 && month <= 5
      ? "봄"
      : month >= 6 && month <= 8
        ? "여름"
        : month >= 9 && month <= 11
          ? "가을"
          : month
            ? "겨울"
            : "";
  const contextLines = [
    `오늘 날짜 재료: ${args.localTime}${season ? `, ${season}` : ""}. 날짜·요일·계절은 소재로만 쓰고 현재 시각은 낭독하지 않는다. 기념일·오늘의 사건은 확실히 아는 것만 말한다.`,
    `시간대 코너: 「${corner.label}」 — ${corner.guide} (시각 자체는 말하지 않는다)`,
    material
      ? `이번 구간 외부 소재(${material.category}${material.source ? `, 출처 ${material.source}` : ""}): "${material.summary}". 이 소재를 한 문장으로만 전하고 나머지는 곡 소개로 채워라. 소재에 없는 세부·원인·전망을 지어내지 말고, 논평·단정을 붙이지 마라. 곡 선정은 이 소재와 억지로 맞추지 않아도 된다.`
      : "",
    rc.ledgerSummaries.length
      ? `소재 장부(최근 방송에서 이미 쓴 소재, 같은 사연·장면·헤드라인·날씨를 다시 쓰지 마라): ${rc.ledgerSummaries.slice(0, 20).join(" / ")}`
      : "",
    pendingRequest
      ? `이번 구간 타입: 신청곡. 청취자가 채팅으로 신청해 PD가 접수한 곡이다: ${pendingRequest.artist} - ${pendingRequest.title}. 이번 구간 곡은 반드시 이 곡이며 다른 곡으로 바꾸지 않는다. PD가 채팅에서 이미 접수 안내를 했으니 접수 안내를 반복하지 말고, 신청곡이 지금 이어진다는 것을 한 번만 자연스럽게 언급한 뒤 곡 소개로 넘어가라.`
      : `이번 구간 타입: ${SEGMENT_TYPES[segType as SegmentType].label}. ${SEGMENT_TYPES[segType as SegmentType].guide}`,
    `멘트 길이: ${MENT_LENGTH_GUIDE[length]}`,
    rc.topic
      ? pendingRequest
        ? `현재 방송 주제: "${rc.topic}". 단, 이번 한 곡은 청취자 신청곡이라 주제 밖이어도 신청을 우선한다. 신청곡 다음 구간부터 다시 주제를 따른다. 멘트에서 주제를 선언하지는 마라.`
        : `★ 현재 방송 주제(청취자가 잡아준 방향): "${rc.topic}". 청취자가 바꾸거나 해제할 때까지 모든 곡은 반드시 이 주제 안에서 골라라. 장르 지시·시간대 코너·취향 메모리·최근 청취자 말과 충돌하면 주제가 우선이다. 주제에서 벗어난 곡은 고르지 마라. 같은 곡 반복은 피하되 주제 안에서는 폭넓게 골라라. 멘트에서 주제를 매번 선언하지는 말고 가끔 자연스럽게 이어가라.${
          /히스토리|역사|연대기|디스코그래피/.test(rc.topic)
            ? " 이 주제는 가수 히스토리를 따라가는 방송이다. 그 가수의 곡만 고르고, 데뷔 초기부터 최근까지 시대 흐름이 이어지게 순서를 잡아라. 멘트에서는 그 시기 이야기로 곡을 소개해라."
            : ""
        }`
      : "",
    pendingRequest
      ? "신청곡은 최근 재생 목록에 있어도 청취자가 직접 신청한 곡이라 그대로 튼다."
      : rc.recentPlayed.length
        ? recentPlayedPrompt(rc)
        : "아직 튼 곡이 없다. 방송 오프닝으로 시작해라.",
    !pendingRequest && args.avoidSongs?.length
      ? `지금 재생 중이거나 준비 중인 곡(겹치지 마라): ${args.avoidSongs.join(" / ")}`
      : "",
    rc.userChat.length
      ? `청취자가 최근에 한 말:
${rc.userChat.map((t) => `- ${t}`).join("\n")}`
      : "",
    rc.recentMents.length
      ? `최근 DJ 멘트 맥락(오래된 것부터, 마지막이 직전 멘트). 이어갈 주제·질문·퀴즈 출제 여부를 파악하는 재료로만 쓰고, 문장을 그대로 베끼거나 같은 도입구·문장 틀을 반복하지 마라:
${rc.recentMents
  .map(
    (m, i) =>
      `${i + 1}. ${m.songArtist || m.songTitle ? `(${m.songArtist ?? ""} - ${m.songTitle ?? ""}) ` : ""}${m.text.slice(0, 500)}`,
  )
  .join("\n")}`
      : "",
    rc.chatAfterLastMent.length
      ? `직전 멘트 이후 채팅 교환(오래된 것부터):
${rc.chatAfterLastMent
  .map((t) => `${t.role === "pd" ? "PD" : "청취자"}: ${t.text}`)
  .join("\n")}`
      : "",
    rc.recentMents.length || rc.chatAfterLastMent.length
      ? "멘트 첫부분 연결: 이어갈 내용이 실제로 있을 때만 첫부분에 자연스러운 연결 한 문장(최대 두 문장)을 넣어 시작해라. 직전 멘트가 퀴즈·질문을 던졌고 청취자가 실제로 답을 시도했으며 PD도 그렇게 받았을 때만 정답/오답 반응으로 열어라. PD가 청취자 말을 신청곡·주제·분위기 방향이나 일반 대화로 받았으면 그 말을 퀴즈 답으로 채점하거나 정답을 공개하지 마라. 청취자 채팅과 PD 답장 흐름이 있으면 그 반응을 짧게 받아 이어가고, 직전 곡·멘트 주제와 이번 곡이 연결되면 그 연결을 짚어라. 이어갈 게 없으면 억지로 콜백을 만들지 말고 평소대로 시작해라. PD가 채팅에서 이미 한 신청곡 접수 안내·주제 고정을 멘트 첫부분에서 중복 반복하지 마라."
      : "",
    rc.tasteNotes.length
      ? `청취자 취향 메모리(선곡에 가끔 반영하되 매번 언급하지 마라): ${rc.tasteNotes.join(" / ")}`
      : "",
    rc.savedSongs.length
      ? `청취자가 저장한 곡(취향 참고): ${rc.savedSongs.join(" / ")}`
      : "",
    pendingRequest
      ? "장르 지시는 신청곡 한 곡에는 적용하지 않는다."
      : rc.topic
        ? `장르 지시(방송 주제와 충돌하면 무시해라): ${GENRE_GUIDE[genre]}`
        : `장르 지시: ${GENRE_GUIDE[genre]}`,
    `금지어(절대 쓰지 마라): ${BANNED_WORDS.join(", ")}`,
    rc.frequentWords.length
      ? `최근 멘트에서 자주 쓴 단어(이번엔 쓰지 마라): ${rc.frequentWords.join(", ")}`
      : "",
    rc.forbiddenOpenings.length
      ? `최근 멘트 시작들(이와 같은 방식으로 시작하지 마라): ${rc.forbiddenOpenings.map((o) => `"${o}…"`).join(" ")}`
      : "",
    args.hint ? `청취자 요청/힌트: ${args.hint}` : "",
  ].filter(Boolean);
  // 최근 50곡 중복 검사는 프롬프트 지시만으로 끝내지 않는다.
  // 골라온 곡이 목록(또는 지금 재생/준비 중인 곡)과 겹치면 버리고
  // 다시 고르게 한다. 힌트로 청취자가 직접 찍은 곡만 예외다.
  const avoidEntries = (args.avoidSongs ?? []).map(parseSongLabel);
  const rejectedSongs: string[] = [];
  const pickOnce = async (): Promise<{
    ment: string;
    songTitle: string;
    songArtist: string;
    topicSummary: string;
  }> => {
    // 신청곡 구간은 곡이 이미 정해져 있어 멘트만 만든다. 모델이
    // 다른 곡을 골라 접수 약속이 깨지는 일을 구조로 막는다.
    if (pendingRequest) {
      const { ment, topicSummary } = await ctx.inference.complete(
        [
          ...contextLines,
          `신청곡 ${pendingRequest.artist} - ${pendingRequest.title}를 소개하는 멘트만 써라. 곡 제목과 가수를 멘트에 언급해라.`,
        ].join("\n\n"),
        {
          system: DJ_PERSONA,
          schema: z.object({
            ment: z.string().describe("DJ 멘트, 신청곡 제목과 가수 언급 포함"),
            topicSummary: z
              .string()
              .describe("이번 멘트 소재 한 줄(장부 기록용, 40자 이내)"),
          }),
          timeout_secs: 30,
        },
      );
      return {
        ment,
        songTitle: pendingRequest.title,
        songArtist: pendingRequest.artist,
        topicSummary: topicSummary ?? "",
      };
    }
    return ctx.inference.complete(
      [
        ...contextLines,
        rejectedSongs.length
          ? `방금 고른 곡은 버렸다: ${rejectedSongs.join(" / ")}. 그 곡들과 겹치지 않고, 원곡 공식 음원이 있는 다른 곡을 골라라.`
          : "",
        "다음 방송 구간 멘트와 곡을 골라라. ment는 곡 소개까지 포함한 완성된 멘트다.",
      ]
        .filter(Boolean)
        .join("\n\n"),
      {
        system: DJ_PERSONA,
        schema: z.object({
          ment: z.string().describe("DJ 멘트, 곡 제목과 가수 언급 포함"),
          songTitle: z.string().describe("곡 제목"),
          songArtist: z.string().describe("가수 이름"),
          topicSummary: z
            .string()
            .describe("이번 멘트 소재 한 줄(장부 기록용, 40자 이내)"),
        }),
        timeout_secs: 30,
      },
    );
  };
  let picked = await pickOnce();
  let videos: VideoCandidate[] = [];
  // 재선곡을 거듭해 생성이 앱 결과 확인 시간을 넘기면 완성돼도
  // 버려진다. 오래 걸린 생성은 빨리 실패로 돌려 재확인 요청이
  // 새 선곡으로 다시 시작하게 한다.
  const repick = async () => {
    if (Date.now() - segmentStartedAt > 45000) {
      throw new Error(
        "다음 곡 준비가 오래 걸려 다시 확인해 주세요.",
      );
    }
    return pickOnce();
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const candidate = { title: picked.songTitle, artist: picked.songArtist };
    const duplicate =
      findDuplicateSong(candidate, rc.recentPlayed) ||
      findDuplicateSong(candidate, avoidEntries);
    const explicitHint =
      !!pendingRequest ||
      (!!args.hint && mentionsSongTitle(args.hint, candidate));
    if (duplicate && !explicitHint) {
      // 마지막 재선곡까지 검사한다. 그래도 최근 50곡과 겹치면
      // 같은 곡을 트는 대신 실패로 돌려 다시 시도하게 한다.
      if (attempt === 3) {
        throw new Error(
          "최근 50곡과 겹치지 않는 곡을 고르지 못했어요. 잠시 후 다시 시도해 주세요.",
        );
      }
      rejectedSongs.push(
        `${picked.songArtist} - ${picked.songTitle}(최근 50곡 안에 있음)`,
      );
      picked = await repick();
      continue;
    }
    // 공식 음원 후보가 없으면 그 곡은 틀지 않는다. 배경음악·반주
    // 같은 비공식 영상으로 대신 트는 대신 버리고 다음 곡을 고른다.
    // 미리듣기만 있는 곡도 방송에서는 건너뛴다(전곡이 방송의 기본).
    videos = await resolveYouTube(picked.songArtist, picked.songTitle);
    if (videos.length > 0) break;
    if (pendingRequest) {
      // 접수 때 공식 음원을 확인한 곡이라 한 번은 다시 조회한다.
      // 그래도 없으면 비공식 영상으로 대신 틀지 않고 접수를 접고,
      // PD가 채팅으로 알린 뒤 일반 선곡으로 이어간다. 접수를
      // 남겨 두면 매 구간 같은 곡에서 막힌다.
      if (attempt < 1) continue;
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.pendingRequests)
        .set({ status: "failed" })
        .where(eq(schema.pendingRequests.id, pendingRequest.id))
        .catch(() => undefined);
      await db
        .insert(schema.messages)
        .values({
          role: "pd",
          text: `접수한 ${pendingRequest.artist} - ${pendingRequest.title} 공식 음원을 찾지 못해 이 곡은 건너뛰고 다음 곡으로 이어갈게요.`,
          segmentType: "pd-chat",
          deviceId: args.deviceId ?? null,
        })
        .catch(() => undefined);
      ctx.invalidateQueries();
      return makeSegment(ctx, { ...args, skipPendingRequest: true });
    }
    if (attempt === 3) {
      throw new Error(
        "공식 음원이 있는 곡을 고르지 못했어요. 잠시 후 다시 시도해 주세요.",
      );
    }
    rejectedSongs.push(
      `${picked.songArtist} - ${picked.songTitle}(공식 음원을 찾지 못함)`,
    );
    picked = await repick();
  }
  // 곡과 공식 후보가 정해졌다. 전곡 다운로드·미리듣기는 멘트
  // 재작성 검사와 병렬로 지금 시작한다. 재작성이 끝난 뒤에 부르면
  // 그만큼 다운로드 호출이 늦어져 멘트 뒤 곡 시작이 밀린다.
  const rawDownload = downloadFirstCandidate(ctx, videos);
  const previewPromise = resolvePreview(picked.songArtist, picked.songTitle);
  let downloadSettled = false;
  let downloadFailed = false;
  const downloadPromise = rawDownload
    .then((got) => {
      downloadSettled = true;
      if (!got) downloadFailed = true;
      return got;
    })
    .catch(() => {
      downloadSettled = true;
      downloadFailed = true;
      return null;
    });
  // 반복 차단 검사: 금지어·시각 낭독·같은 시작·길이 위반이면
  // 같은 곡으로 멘트만 한 번 다시 쓰게 한다.
  let ment = picked.ment;
  const topicSummary = material
    ? material.summary
    : (picked.topicSummary ?? "").trim().slice(0, 80);
  const problems = mentViolations(ment, {
    length,
    forbiddenOpenings: rc.forbiddenOpenings,
    recentMents: rc.recentMentTexts,
    topicSummary: material ? undefined : topicSummary,
    ledgerSummaries: rc.ledgerSummaries,
  });
  if (problems.length > 0) {
    try {
      const rewritten = await ctx.inference.complete(
        [
          ...contextLines,
          `고를 곡은 이미 정해졌다: ${picked.songArtist} - ${picked.songTitle}`,
          `방금 쓴 멘트: "${ment}"`,
          `문제: ${problems.join(", ")}. 이 문제들을 모두 고쳐 같은 곡으로 멘트만 다시 써라.`,
        ].join("\n\n"),
        {
          system: DJ_PERSONA,
          schema: z.object({ ment: z.string().describe("고쳐 쓴 DJ 멘트") }),
          timeout_secs: 30,
        },
      );
      if (rewritten.ment.trim()) ment = rewritten.ment;
    } catch {
      // 재작성 실패 시 원래 멘트를 쓴다. 방송을 끊지 않는다.
    }
  }
  // 멘트 합성은 배경에서 시작만 하고 구간 반환을 붙잡지 않는다
  // (v75). 전체 합성이 끝나야 첫 소리가 나오는 게 병목이라,
  // 구간은 청크 계획과 함께 먼저 반환되고 클라이언트가 첫
  // 청크부터 재생한다. 배경 합성과 클라이언트 청크 호출은
  // 같은 single-flight에 붙어 중복 합성하지 않고, 완성된
  // 전체 음성은 내용 주소 캐시에 남아 기록·재사용에 붙는다.
  // 캐시 히트면 250ms 안에 끝나므로 그때만 전체 음성을 실어
  // 청크 간격 없이 바로 틀게 한다.
  const mentChunks = args.voice ? mentChunksFor(ment) : [];
  const mentAudioPromise = args.voice
    ? synthesizeMent(ctx, ment, args.voice)
    : null;
  if (mentAudioPromise) void mentAudioPromise.catch(() => undefined);
  // 전곡 다운로드는 위에서 이미 시작됐다. 구간 반환을 오래 붙잡지
  // 않으려고 대기 상한만 둔다. 제한 안에 못 끝나면 클라이언트가
  // 구간을 받는 즉시 같은 다운로드를 이어서 기다린다(공유).
  const waitMs = args.downloadWaitMs ?? 0;
  const [preview, audio, downloaded] = await Promise.all([
    previewPromise,
    mentAudioPromise
      ? Promise.race([
          mentAudioPromise,
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), 250),
          ),
        ])
      : Promise.resolve(null),
    waitMs > 0
      ? Promise.race([
          downloadPromise,
          new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), waitMs),
          ),
        ])
      : Promise.resolve(null),
  ]);
  const first = downloaded ?? videos[0];
  const segment = {
    segmentKey: newSegmentKey(),
    ment,
    songTitle: picked.songTitle,
    songArtist: picked.songArtist,
    videoId: first?.videoId ?? null,
    videoTitle:
      first?.videoTitle ||
      videos.find((v) => v.videoId === first?.videoId)?.videoTitle ||
      null,
    altVideoIds: videos
      .filter((v) => v.videoId !== first?.videoId)
      .map((v) => v.videoId),
    audioBlobKey: audio?.audioBlobKey ?? null,
    audioUrl: audio?.audioUrl ?? null,
    voice: args.voice ?? null,
    voiceError: audio?.error ?? null,
    previewUrl: preview?.previewUrl ?? null,
    artworkUrl: preview?.artworkUrl ?? null,
    songAudioBlobKey: downloaded?.blobKey ?? null,
    songAudioUrl: downloaded?.url ?? null,
    songDownloadFailed: downloadSettled && downloadFailed && !downloaded,
    segmentType: segType,
    corner: corner.label,
    genre,
    topicKey: material?.topicKey ?? null,
    topicSummary: topicSummary || null,
    playSong: true,
    mentChunks,
    mentChunkAudioUrls: mentChunks.map(() => null),
  };
  // 배경 합성이 끝나면 서버가 들고 있는 구간 객체에도 전체
  // 음성을 채워, 준비분 캐시 재확인 때 바로 실어 보낸다.
  if (mentAudioPromise) {
    void mentAudioPromise.then((done) => {
      if (done.audioBlobKey) {
        segment.audioBlobKey = done.audioBlobKey;
        segment.audioUrl = done.audioUrl;
      }
      if (done.error) segment.voiceError = done.error;
    });
  }
  return { segment, downloadPromise };
}

function newSegmentKey(): string {
  return `seg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// 배경 합성이 이미 완성해 둔 전체 멘트 음성이 내용 주소 캐시에
// 있으면 그 키를 돌려준다. 구간 반환 뒤에 합성이 끝난 경우
// 기록·준비분 재사용에 전체 음성을 붙이는 데 쓴다.
async function cachedMentFullKey(
  ctx: Ctx,
  ment: string,
  voice: string | null,
): Promise<string | null> {
  if (!voice || !voiceEnum.safeParse(voice).success) return null;
  const key = await mentFullBlobKey(voice as Voice, ment);
  const existing = await ctx.blobs.head(key).catch(() => null);
  return existing ? key : null;
}

async function insertDj(
  ctx: Ctx,
  seg: z.infer<typeof segmentSchema>,
  deviceId?: string,
): Promise<z.infer<typeof messageSchema>> {
  const db = ctx.db<typeof schema>();
  const segmentKey = seg.segmentKey?.trim() ? seg.segmentKey.trim() : null;
  if (segmentKey) {
    const [existing] = await db
      .select()
      .from(schema.messages)
      .where(eq(schema.messages.segmentKey, segmentKey));
    if (existing) return toMessage(ctx, existing);
  }
  // 구간 반환 뒤 배경 합성이 완성됐으면 전체 음성을 기록에
  // 붙인다. 아직이면 청크 재생이 끝나고 전체 캐시가 채워진 뒤
  // 다시 듣기 때 synthesizeMentAudio가 붙인다.
  const audioBlobKey =
    seg.audioBlobKey ??
    (await cachedMentFullKey(ctx, seg.ment, seg.voice).catch(() => null));
  try {
    const [row] = await db
      .insert(schema.messages)
      .values({
        role: "dj",
        text: seg.ment,
        songTitle: seg.songTitle || null,
        songArtist: seg.songArtist || null,
        videoId: seg.videoId,
        videoTitle: seg.videoTitle,
        audioBlobKey,
        voice: seg.voice,
        previewUrl: seg.previewUrl,
        artworkUrl: seg.artworkUrl,
        songAudioBlobKey: seg.songAudioBlobKey,
        segmentType: seg.segmentType,
        corner: seg.corner,
        genre: seg.genre,
        segmentKey,
        deviceId: deviceId ?? null,
      })
      .returning();
    if (!row) throw new Error("메시지 저장에 실패했어요.");
    // 재생 확정 시점(기록 공개)에 최근 재생 목록에도 쌓는다.
    // 프리페치만 되고 버려진 구간은 여기 오지 않으므로 목록에
    // 들어가지 않는다. 기록 실패가 방송을 끊지는 않게 한다.
    if (seg.songTitle) {
      await recordPlayedSong(ctx, {
        title: seg.songTitle,
        artist: seg.songArtist,
        videoId: seg.videoId,
        source: seg.segmentType === "request" ? "request" : "broadcast",
        deviceId,
      }).catch(() => undefined);
      // PD 접수 신청곡이 실제로 공개된 시점에 대기열에서 뺀다.
      // 프리페치만 되고 버려진 구간은 여기 오지 않으므로 접수가
      // 사라지지 않고 다음 구간에서 다시 이어진다.
      const pending = await loadPendingRequests(ctx, deviceId).catch(
        () => [] as PendingRequestRow[],
      );
      const consumed = pending.find((p) =>
        isSameSong(
          { title: seg.songTitle, artist: seg.songArtist },
          { title: p.title, artist: p.artist },
        ),
      );
      if (consumed) {
        await db
          .update(schema.pendingRequests)
          .set({ status: "done" })
          .where(eq(schema.pendingRequests.id, consumed.id))
          .catch(() => undefined);
      }
    }
    // 소재 장부: 실제로 방송에 나간 멘트의 소재만 남긴다.
    // 기록 실패가 방송을 끊지 않게 조용히 넘긴다.
    if (seg.topicSummary) {
      await db
        .insert(schema.mentTopics)
        .values({
          angle: seg.segmentType ?? "",
          topicKey: seg.topicKey ?? "",
          summary: seg.topicSummary.slice(0, 120),
          segmentKey,
          deviceId: deviceId ?? null,
          createdAt: Date.now(),
        })
        .onConflictDoNothing()
        .catch(() => undefined);
      const [cutoff] = await db
        .select({ id: schema.mentTopics.id })
        .from(schema.mentTopics)
        .orderBy(desc(schema.mentTopics.id))
        .limit(1)
        .offset(200)
        .catch(() => []);
      if (cutoff) {
        await db
          .delete(schema.mentTopics)
          .where(lte(schema.mentTopics.id, cutoff.id))
          .catch(() => undefined);
      }
    }
    ctx.invalidateQueries();
    return toMessage(ctx, row);
  } catch (err) {
    // 같은 구간을 재시도로 다시 공개하면 unique 키가 한쪽만
    // 통과시킨다. 진 쪽은 이미 기록된 같은 멘트를 돌려받는다.
    if (segmentKey) {
      const [existing] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.segmentKey, segmentKey));
      if (existing) return toMessage(ctx, existing);
    }
    throw err;
  }
}


type SegmentPayload = z.infer<typeof segmentSchema>;
async function refreshSegmentUrls(
  ctx: Ctx,
  segment: SegmentPayload | null,
): Promise<SegmentPayload | null> {
  if (!segment) return null;
  const out = { ...segment };
  // 구간에 비공식 영상이 실려 있으면 그걸 재생하지 않게
  // 영상과 전곡을 비운다(미리듣기만 남는다).
  if (
    out.videoTitle &&
    nonOfficialReason(out.videoTitle, {
      title: out.songTitle,
      artist: out.songArtist,
    })
  ) {
    out.videoId = null;
    out.altVideoIds = [];
    out.songAudioBlobKey = null;
    out.songAudioUrl = null;
  }
  if (out.audioBlobKey) {
    out.audioUrl = await ctx.blobs.getUrl(out.audioBlobKey).catch(() => out.audioUrl);
  } else {
    // 준비분 보관 뒤 배경 합성이 완성됐으면 전체 음성을 실어
    // 청크 간격 없이 바로 틀게 한다.
    const fullKey = await cachedMentFullKey(ctx, out.ment, out.voice).catch(
      () => null,
    );
    if (fullKey) {
      out.audioBlobKey = fullKey;
      out.audioUrl = await ctx.blobs.getUrl(fullKey).catch(() => out.audioUrl);
    } else if (out.voice && voiceEnum.safeParse(out.voice).success) {
      // 아직 합성 전이면 배경 합성을 다시 걸어 둔다(single-flight라
      // 이미 도는 합성과 겹치지 않는다). 청크 계획도 채운다.
      if (!out.mentChunks.length) out.mentChunks = mentChunksFor(out.ment);
      void synthesizeMent(ctx, out.ment, out.voice as Voice).catch(
        () => undefined,
      );
    }
  }
  // 영상 ID 기준 음원을 먼저 맞춘다. 구간에 다른 곡 음원이
  // 실려 있으면 그 곡이 재생되기 때문이다.
  if (out.videoId) {
    const key = `song/${out.videoId}.m4a`;
    const existing = await ctx.blobs.head(key).catch(() => null);
    if (existing) {
      out.songAudioBlobKey = key;
      out.songAudioUrl = await ctx.blobs.getUrl(key).catch(() => out.songAudioUrl);
      return out;
    }
  }
  if (out.songAudioBlobKey) {
    out.songAudioUrl = await ctx.blobs
      .getUrl(out.songAudioBlobKey)
      .catch(() => out.songAudioUrl);
  }
  return out;
}

// ---------- 가사 (눈으로만 보는 표시용, 멘트/TTS와 무관) ----------
// 가사 버튼을 눌렀을 때만 클라이언트가 getLyrics를 부른다. 평소에는
// 가사를 가져오지도, 보여주지도 않는다. 출처는 LRCLIB(커뮤니티
// 가사 DB)이고, 싱크 가사가 있으면 줄마다 시작 시각을 함께 준다.
// 한국어 가사는 그대로, 외국어 가사는 원문 한 줄 바로 아래에
// 한국어 번역 한 줄을 붙여 두 줄씩 교차로 보여준다.

interface LrclibTrack {
  trackName?: string;
  artistName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

interface LyricLine {
  t: number | null;
  // 원문 줄. 외국어 가사도 번역으로 바꿔 끼우지 않고 그대로 둔다.
  text: string;
  // 원문 바로 아래에 보여줄 한국어 번역. 한국어 가사·번역 전
  // 원문·빈 줄은 null이다.
  translation: string | null;
}

interface LyricsResult {
  found: boolean;
  title: string;
  artist: string;
  lines: LyricLine[];
  translated: boolean;
  // 외국어 가사라 한국어 번역이 아직 필요하다는 표시. 클라이언트는
  // 원문을 먼저 띄우고, 번역이 오면 각 원문 줄 아래에 붙인다.
  needsTranslation: boolean;
  sourceDurationSec: number | null;
  instrumental: boolean;
  error: string | null;
}

// 같은 곡 가사를 버튼 토글/곡 반복 때마다 다시 받지 않게 서버
// 메모리에 캐시한다(번역 포함). 방송 기록에는 남기지 않는다.
const lyricsCache = new Map<string, LyricsResult>();
// 실제 재생 길이와 10초 넘게 다른 버전만 찾은 곡은, 같은 길이로
// 다시 물어볼 때마다 LRCLIB 전 단계를 다시 뒤지지 않게 시도
// 기록을 남긴다. 하루가 지나면 새 후보가 올라왔을 수 있어 다시
// 찾는다. 길이가 달라지면(다른 음원) 즉시 다시 찾는다.
const lyricsDurationAttempts = new Map<
  string,
  { durationSec: number; at: number }
>();

async function fetchLrclib(params: Record<string, string>): Promise<LrclibTrack[]> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`https://lrclib.net/api/search?${qs}`, {
    headers: { "User-Agent": "saebyeog-dj-radio/1.0 (personal radio lyrics)" },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`lrclib ${res.status}`);
  const data: unknown = await res.json();
  return Array.isArray(data) ? (data as LrclibTrack[]) : [];
}

// 제목·가수 표기의 핵심 형태들(정규화). 괄호 병기
// ("Bam Yang Gang (밤양갱)", "IU (아이유)")는 안팎을 각각 핵심
// 표기로 보고, 대시·슬래시 병기("밤양갱 - Bam Yang Gang")도
// 나눈다. 연도·표식만 든 조각은 핵심 표기로 보지 않는다.
const LYRICS_MARKER_NORMS = new Set([
  "official", "audio", "video", "mv", "lyric", "lyrics", "officialaudio",
  "officialvideo", "officialmv", "musicvideo", "lyricvideo", "inst",
  "instrumental", "remix", "live", "ver", "version",
]);

function nameVariantNorms(value: string): string[] {
  const bracketContents = [...value.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map(
    (m) => m[1] ?? m[2] ?? "",
  );
  const outside = value.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const fullNorm = matchNormText(value);
  const norms: string[] = [];
  const seen = new Set<string>();
  for (const seed of [value, outside, ...bracketContents]) {
    for (const part of seed.split(/\s[-–—]\s|[/·]/)) {
      const norm = matchNormText(part);
      if (!norm || seen.has(norm)) continue;
      if (LYRICS_MARKER_NORMS.has(norm) || /^\d{4}$/.test(norm)) continue;
      if (/^(feat|ft|featuring)/.test(norm)) continue;
      // 한 글자 조각은 괄호·병기에서 우연히 겹치기 쉬워 전체
      // 표기 자체일 때만 핵심으로 인정한다.
      if (norm.length < 2 && norm !== fullNorm) continue;
      seen.add(norm);
      norms.push(norm);
    }
  }
  return norms;
}

// 검색에 던질 제목 표기 변형(원문 그대로). 괄호 안팎을 각각
// 변형으로 삼아 "밤양갱 (Bam Yang Gang)"이면 두 표기 모두로
// 검색할 수 있게 한다.
function titleNameVariants(title: string): string[] {
  const bracketContents = [...title.matchAll(/\(([^)]*)\)|\[([^\]]*)\]/g)].map(
    (m) => m[1] ?? m[2] ?? "",
  );
  const outside = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const variants: string[] = [];
  const seen = new Set<string>();
  for (const seed of [outside, ...bracketContents, title]) {
    for (const part of seed.split(/\s[-–—]\s|[/·]/)) {
      const trimmed = part.trim();
      const norm = matchNormText(trimmed);
      if (!trimmed || !norm || seen.has(norm)) continue;
      if (LYRICS_MARKER_NORMS.has(norm) || /^\d{4}$/.test(norm)) continue;
      if (/^(feat|ft|featuring)\b/i.test(trimmed)) continue;
      seen.add(norm);
      variants.push(trimmed);
    }
  }
  return variants.length > 0 ? variants : [title];
}

interface EvaluatedLrclibTrack {
  track: LrclibTrack;
  score: number;
  durationDiff: number | null;
  acceptable: boolean;
}

// 요청한 곡과 후보가 같은 곡인지 판정한다. 가수는 한글↔영문
// 별칭(비비=BIBI, 아이유=IU)과 괄호 병기를 모두 대조하고, 제목은
// 괄호 안팎 핵심 표기가 하나라도 정확히 같으면 핵심 일치로 본다.
// 가수가 맞지 않는 후보는 제목 핵심 일치 + 길이 ±10초 근접을
// 둘 다 갖출 때만 받아들여 같은 제목의 딴 가수 곡을 막는다.
function evaluateLrclibTrack(
  track: LrclibTrack,
  title: string,
  artist: string,
  durationSec: number | null,
): EvaluatedLrclibTrack | null {
  const trackTitle = track.trackName ?? "";
  const trackArtist = track.artistName ?? "";
  const titleNorms = nameVariantNorms(title);
  const trackTitleNorms = nameVariantNorms(trackTitle);
  const titleCore = titleNorms.some((n) => trackTitleNorms.includes(n));
  const titleIncludes =
    !titleCore &&
    titleNorms.some((n) =>
      trackTitleNorms.some(
        (m) =>
          Math.min(n.length, m.length) >= 2 &&
          (m.includes(n) || n.includes(m)),
      ),
    );
  if (!titleCore && !titleIncludes) return null;
  let score = titleCore ? 50 : 30;

  const artistNorms = [
    ...new Set([
      ...artistNameVariants(artist).map((v) => matchNormText(v)),
      ...nameVariantNorms(artist),
    ]),
  ].filter(Boolean);
  const trackArtistNorms = [
    ...new Set([
      ...artistNameVariants(trackArtist).map((v) => matchNormText(v)),
      ...nameVariantNorms(trackArtist),
    ]),
  ].filter(Boolean);
  const artistExact = artistNorms.some((n) => trackArtistNorms.includes(n));
  const artistIncludes =
    !artistExact &&
    artistNorms.some((n) =>
      trackArtistNorms.some(
        (m) =>
          Math.min(n.length, m.length) >= 2 &&
          (m.includes(n) || n.includes(m)),
      ),
    );
  if (artistExact) score += 40;
  else if (artistIncludes) score += 25;

  if (track.syncedLyrics) score += 8;
  if (track.plainLyrics) score += 4;
  // 한국어 원본 가사가 있으면 로마자·영역본보다 먼저 고른다.
  // 번역 과정을 거치지 않아 바로 뜨고 원문 그대로 보인다.
  if (track.plainLyrics && isMostlyKorean(track.plainLyrics)) score += 12;

  let durationDiff: number | null = null;
  if (
    durationSec &&
    typeof track.duration === "number" &&
    track.duration > 0
  ) {
    durationDiff = Math.abs(track.duration - durationSec);
    // 길이는 버전 판정의 핵심이다. 밤편지처럼 한글 표기 조회가
    // 283초 버전(첫 줄 24.7초)만 돌려주고 별칭 조회에 253초
    // 정식 버전(첫 줄 0.3초)이 따로 있으면, 길이 근접 후보가
    // 싱크·한국어 가점만으로 밀리지 않게 강하게 가중한다.
    if (durationDiff <= 3) score += 24;
    else if (durationDiff <= 10) score += 14;
    else if (durationDiff <= 20) score -= 6;
    else if (durationDiff <= 45) score -= 24;
    else score -= 45;
  }

  const hasLyrics = Boolean(track.syncedLyrics || track.plainLyrics);
  const acceptable =
    (hasLyrics || Boolean(track.instrumental)) &&
    (titleCore && (artistExact || artistIncludes)
      ? true
      : artistExact || artistIncludes
        ? score >= 55
        : titleCore && durationDiff !== null && durationDiff <= 10);
  return { track, score, durationDiff, acceptable };
}

function parseSyncedLyrics(synced: string): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const raw of synced.split(/\r?\n/)) {
    const m = raw.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s?(.*)$/);
    if (!m) continue;
    const t = Number(m[1]) * 60 + Number(m[2]);
    lines.push({ t, text: (m[3] ?? "").trim(), translation: null });
  }
  return lines;
}

function isMostlyKorean(text: string): boolean {
  const hangul = (text.match(/[가-힣]/g) ?? []).length;
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (letters < 40) return hangul > 0;
  return hangul / letters >= 0.1;
}

// 번역 필요 판정은 곡 단위가 아니라 줄 단위로 한다. 영어 위주에
// 한국어 한 줄이 섞인 혼합 가사(My Universe)에서 곡 전체를
// 한국어 곡으로 보고 번역을 통째로 건너뛰면 안 된다. 한글
// 비중이 절반 미만인 줄만 외국어 줄로 보고 번역하고, 한국어
// 줄은 원문만 표시한다.
function lyricLineNeedsTranslation(text: string): boolean {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  if (letters === 0) return false;
  const hangul = (text.match(/[가-힣]/g) ?? []).length;
  return hangul / letters < 0.5;
}

// 외국어 가사를 한국어로 번역한다. 반복 후렴은 한 번만 번역해
// 되돌려 붙이고(중복 제거), 남은 줄은 묶음으로 나눠 병렬 번역해
// 한 번에 전부 번역할 때보다 훨씬 빨리 끝낸다. 원문 줄은 그대로
// 두고 번역은 translation에 따로 붙여 두 줄 교차 표시가 되게
// 한다. 싱크 시각과 줄 순서는 그대로 유지하고, 어느 묶음이든
// 어긋나면 번역을 붙이지 않는다.
async function translateLyricLines(
  ctx: Ctx,
  lines: LyricLine[],
  title: string,
  artist: string,
): Promise<LyricLine[] | null> {
  // 외국어 줄만 번역한다. 한국어 줄은 번역 요청에 넣지 않아
  // 원문 아래 중복 번역이 붙지 않고, 줄 인덱스도 어긋나지 않는다.
  const unique = [
    ...new Set(
      lines
        .map((l) => l.text)
        .filter((t) => t !== "" && lyricLineNeedsTranslation(t)),
    ),
  ];
  if (unique.length === 0) return null;
  const CHUNK = 24;
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    chunks.push(unique.slice(i, i + CHUNK));
  }
  try {
    const translatedChunks = await Promise.all(
      chunks.map(async (chunk) => {
        const numbered = chunk.map((text, i) => `${i + 1}. ${text}`).join("\n");
        const out = await ctx.inference.complete(
          [
            `곡: ${artist} - ${title}`,
            "아래 가사 줄들을 한 줄씩 한국어로 번역해라. 줄 번호와 순서를 그대로 유지하고, 가사에 없는 내용을 덧붙이지 않는다.",
            numbered,
          ].join("\n\n"),
          {
            schema: z.object({
              lines: z
                .array(z.string())
                .describe("번역된 가사 줄들. 입력과 같은 개수, 같은 순서"),
            }),
            timeout_secs: 60,
          },
        );
        if (out.lines.length !== chunk.length) {
          throw new Error("translation line count mismatch");
        }
        return out.lines;
      }),
    );
    const map = new Map<string, string>();
    chunks.forEach((chunk, ci) => {
      chunk.forEach((text, i) => {
        map.set(text, (translatedChunks[ci]?.[i] ?? text).trim());
      });
    });
    return lines.map((line) => ({
      t: line.t,
      text: line.text,
      translation: lyricLineNeedsTranslation(line.text)
        ? (map.get(line.text)?.trim() || line.text)
        : null,
    }));
  } catch {
    return null;
  }
}

async function loadLyrics(
  ctx: Ctx,
  title: string,
  artist: string,
  durationSec: number | null,
  translate: boolean,
): Promise<LyricsResult> {
  const cacheKey = songKeyOf(artist, title);
  // 실제 재생 길이를 아는데 캐시된 가사 출처 길이가 10초 넘게
  // 다르면 다른 버전(긴 인트로 등)의 싱크일 수 있다. 캐시를
  // 그대로 믿지 않고 길이 근접 후보를 다시 찾되, 못 찾으면
  // 기존 가사를 폴백으로 남긴다. 같은 길이로 이미 전 단계를
  // 뒤진 기록이 하루 안에 있으면 반복 검색만 생략한다.
  const durationMismatch = (sourceDurationSec: number | null) =>
    durationSec !== null &&
    sourceDurationSec !== null &&
    Math.abs(sourceDurationSec - durationSec) > 10;
  const attempt = lyricsDurationAttempts.get(cacheKey);
  const attemptFresh =
    durationSec !== null &&
    attempt !== undefined &&
    Math.abs(attempt.durationSec - durationSec) <= 3 &&
    Date.now() - attempt.at < 24 * 60 * 60 * 1000;
  let fallback: LyricsResult | null = null;
  const cached = lyricsCache.get(cacheKey);
  // 못 찾은 결과(부정 캐시)는 재사용하지 않는다. 검색이 강화되거나
  // LRCLIB에 가사가 새로 올라오면 다음 클릭에서 바로 다시 찾는다.
  // 외국어 줄인데 번역이 없는 캐시(혼합 가사를 곡 단위로 보고
  // 번역을 건너뛴 옛 결과)도 재사용하지 않고 다시 번역한다.
  const cachedStaleUntranslated = cached?.lines.some(
    (line) =>
      line.text !== "" &&
      lyricLineNeedsTranslation(line.text) &&
      !line.translation,
  );
  if (
    cached &&
    (cached.found || cached.instrumental) &&
    !cachedStaleUntranslated
  ) {
    if (!durationMismatch(cached.sourceDurationSec) || attemptFresh) {
      return cached;
    }
    fallback = cached;
  }
  if (cached) lyricsCache.delete(cacheKey);
  // DB 캐시: 앱을 다시 열어도, 서버가 재시작돼도 바로 뜬다.
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db
      .select()
      .from(schema.lyricsCache)
      .where(eq(schema.lyricsCache.songKey, cacheKey))
      .limit(1);
    const row = rows[0];
    if (row) {
      const cachedLines = (
        JSON.parse(row.linesJson) as Partial<LyricLine>[]
      ).map((line) => ({
        t: typeof line.t === "number" ? line.t : null,
        text: typeof line.text === "string" ? line.text : "",
        translation:
          typeof line.translation === "string" ? line.translation : null,
      }));
      // 옛 캐시는 외국어 가사를 한국어 번역으로 바꿔 끼운 형태라
      // 원문이 없다. 원문+번역 교차 표시를 위해 다시 받아 덮는다.
      const staleTranslatedOnly =
        row.translated === 1 &&
        cachedLines.some((line) => line.text !== "") &&
        !cachedLines.some((line) => line.translation);
      // 가사 줄이 하나도 없는 행은 옛 부정 캐시(못 찾음·연주곡
      // 판정)라 그대로 믿지 않고 다시 조회한다. 검색 강화로
      // 찾을 수 있게 된 곡(밤양갱처럼 표기 불일치였던 곡)이
      // 옛 판정에 막히지 않게 한다.
      const staleNegative = !cachedLines.some((line) => line.text !== "");
      // 외국어 줄 번역이 비어 있는 행은 혼합 가사 번역 skip으로
      // 저장된 옛 캐시다. 다시 조회·번역해 덮는다(My Universe 포함).
      const staleUntranslated = cachedLines.some(
        (line) =>
          line.text !== "" &&
          lyricLineNeedsTranslation(line.text) &&
          !line.translation,
      );
      if (!staleTranslatedOnly && !staleNegative && !staleUntranslated) {
        const result: LyricsResult = {
          found: !row.instrumental,
          title: row.title,
          artist: row.artist,
          lines: cachedLines,
          translated: row.translated === 1,
          needsTranslation: false,
          sourceDurationSec: row.sourceDurationSec,
          instrumental: row.instrumental === 1,
          error: null,
        };
        if (!durationMismatch(result.sourceDurationSec) || attemptFresh) {
          lyricsCache.set(cacheKey, result);
          return result;
        }
        // 길이 다른 버전 캐시(밤편지 283초 등)는 폴백으로만
        // 남기고, 아래 검색에서 실제 길이에 맞는 후보를 찾는다.
        fallback = result;
      }
    }
  } catch {
    // 캐시를 못 읽어도 조회는 계속한다.
  }
  const saveCache = async (result: LyricsResult) => {
    // 번역 전 원문은 최종 캐시로 남기지 않는다. 다음 번역 요청이
    // 원문을 최종본으로 착각해 번역을 건너뛰면 안 된다.
    if (result.needsTranslation) return;
    // 못 찾은 결과는 메모리에도 DB에도 캐시하지 않는다. 다음에
    // 가사 버튼을 누르면 처음부터 다시 찾는다.
    if (!result.found && !result.instrumental) return;
    lyricsCache.set(cacheKey, result);
    try {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.lyricsCache)
        .values({
          songKey: cacheKey,
          title: result.title,
          artist: result.artist,
          linesJson: JSON.stringify(result.lines),
          translated: result.translated ? 1 : 0,
          sourceDurationSec: result.sourceDurationSec,
          instrumental: result.instrumental ? 1 : 0,
          createdAt: Date.now(),
        })
        // 옛 번역본 전용 캐시를 원문+번역 형태로 덮어쓸 수 있게
        // 충돌 시 새 결과로 갱신한다.
        .onConflictDoUpdate({
          target: schema.lyricsCache.songKey,
          set: {
            title: result.title,
            artist: result.artist,
            linesJson: JSON.stringify(result.lines),
            translated: result.translated ? 1 : 0,
            sourceDurationSec: result.sourceDurationSec,
            instrumental: result.instrumental ? 1 : 0,
            createdAt: Date.now(),
          },
        });
    } catch {
      // 저장 실패해도 이번 표시는 그대로 간다.
    }
  };

  // 단계적 폴백 검색. LRCLIB 등록 표기가 방송 표기와 갈리는
  // 경우가 많아(비비 밤양갱 → BIBI "Bam Yang Gang (밤양갱)") 한
  // 번의 정확 조회만으로는 가사가 있어도 못 찾는다.
  // ① 제목+가수 정확 조회와 합친 검색어
  // ② 가수 별칭·괄호 병기 변형 × 제목 병기 변형 조합
  // ③ 제목만으로 조회(판정에서 핵심 일치+길이 근접을 요구)
  // 받아들일 후보가 나와도 실제 길이와 10초 넘게 다르면 다음
  // 단계를 계속 던진다. 밤편지는 ①이 283초 버전 하나만 주고
  // ②(IU 별칭)에 253초 정식 버전이 있어, 여기서 멈추면 첫 줄
  // 싱크가 24초 밀린 가사를 그대로 쓰게 된다.
  const seenQueries = new Set<string>();
  const seenTracks = new Set<string>();
  const bestRef: { current: EvaluatedLrclibTrack | null } = { current: null };
  const runStage = async (queries: Record<string, string>[]) => {
    const fresh = queries.filter((query) => {
      const key = JSON.stringify(query);
      if (seenQueries.has(key)) return false;
      seenQueries.add(key);
      return true;
    });
    if (fresh.length === 0) return;
    const lists = await Promise.all(
      fresh.map((query) =>
        fetchLrclib(query).catch(() => [] as LrclibTrack[]),
      ),
    );
    for (const candidate of lists.flat()) {
      const key = [
        candidate.trackName ?? "",
        candidate.artistName ?? "",
        candidate.duration ?? "",
        candidate.syncedLyrics?.length ?? 0,
        candidate.plainLyrics?.length ?? 0,
      ].join("|");
      if (seenTracks.has(key)) continue;
      seenTracks.add(key);
      const evaluated = evaluateLrclibTrack(
        candidate,
        title,
        artist,
        durationSec,
      );
      if (!evaluated?.acceptable) continue;
      const best = bestRef.current;
      if (
        !best ||
        evaluated.score > best.score ||
        (evaluated.score === best.score &&
          (evaluated.durationDiff ?? Number.POSITIVE_INFINITY) <
            (best.durationDiff ?? Number.POSITIVE_INFINITY))
      ) {
        bestRef.current = evaluated;
      }
    }
  };

  const needsCloserDuration = () =>
    durationSec !== null &&
    bestRef.current !== null &&
    (bestRef.current.durationDiff === null ||
      bestRef.current.durationDiff > 10);
  await runStage([
    { track_name: title, artist_name: artist },
    { q: `${artist} ${title}`.trim() },
  ]);
  if (!bestRef.current || needsCloserDuration()) {
    const titleVariants = titleNameVariants(title);
    const variantQueries: Record<string, string>[] = [];
    for (const artistVariant of artistNameVariants(artist)) {
      for (const titleVariant of titleVariants.slice(0, 2)) {
        variantQueries.push({
          track_name: titleVariant,
          artist_name: artistVariant,
        });
      }
    }
    await runStage(variantQueries.slice(0, 8));
  }
  if (!bestRef.current || needsCloserDuration()) {
    const titleVariants = titleNameVariants(title);
    await runStage([
      ...titleVariants.slice(0, 3).map((variant) => ({
        track_name: variant,
      })),
      ...(titleVariants[0] ? [{ q: titleVariants[0] }] : []),
    ]);
  }

  const empty: LyricsResult = {
    found: false,
    title,
    artist,
    lines: [],
    translated: false,
    needsTranslation: false,
    sourceDurationSec: null,
    instrumental: false,
    error: null,
  };
  // 제목만 같고 가수가 전혀 다른 곡의 가사를 보여주지 않는다.
  // 못 찾은 결과는 캐시하지 않아 다음 클릭에서 다시 찾는다.
  // 길이 다른 버전 캐시를 폴백으로 들고 있으면, 재검색이
  // 실패해도 가사 자체는 잃지 않는다.
  if (!bestRef.current) {
    if (fallback) {
      if (durationSec !== null) {
        lyricsDurationAttempts.set(cacheKey, {
          durationSec,
          at: Date.now(),
        });
      }
      lyricsCache.set(cacheKey, fallback);
      return fallback;
    }
    return empty;
  }
  const track = bestRef.current.track;
  if (track.instrumental && !track.plainLyrics && !track.syncedLyrics) {
    if (fallback?.found) {
      lyricsCache.set(cacheKey, fallback);
      return fallback;
    }
    const result = { ...empty, instrumental: true };
    await saveCache(result);
    return result;
  }
  let lines: LyricLine[] = track.syncedLyrics
    ? parseSyncedLyrics(track.syncedLyrics)
    : [];
  if (lines.length === 0 && track.plainLyrics) {
    lines = track.plainLyrics
      .split(/\r?\n/)
      .map((text) => ({ t: null, text: text.trim(), translation: null }));
  }
  // 앞뒤 빈 줄만 걷어내고 중간 빈 줄(연 구분)은 남긴다.
  while (lines.length > 0 && lines[0]?.text === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]?.text === "") lines.pop();
  lines = lines.slice(0, 300);
  if (lines.every((line) => line.text === "")) {
    if (fallback?.found) {
      lyricsCache.set(cacheKey, fallback);
      return fallback;
    }
    await saveCache(empty);
    return empty;
  }

  let translated = false;
  let needsTranslation = false;
  // 줄 단위 판정: 외국어 줄이 하나라도 있으면 그 줄들만 번역한다.
  // 한국어만 있는 곡은 원문만, 혼합 가사는 외국어 줄만 교차 표시.
  if (lines.some((line) => lyricLineNeedsTranslation(line.text))) {
    if (translate) {
      const ko = await translateLyricLines(ctx, lines, title, artist);
      if (ko) {
        lines = ko;
        translated = true;
      } else {
        needsTranslation = true;
      }
    } else {
      // 번역 전 원문. 바로 띄울 수 있게 번역 없이 돌려준다.
      needsTranslation = true;
    }
  }

  const result: LyricsResult = {
    found: true,
    title: track.trackName ?? title,
    artist: track.artistName ?? artist,
    lines,
    translated,
    needsTranslation,
    sourceDurationSec:
      typeof track.duration === "number" && track.duration > 0
        ? track.duration
        : null,
    instrumental: false,
    error: null,
  };
  // 재검색 후보가 기존 폴백보다 길이가 더 멀면 폴백을 유지한다.
  // 더 가깝거나 길이가 맞으면 새 후보로 캐시를 덮는다(밤편지
  // 283초 캐시 → 253초 정식 버전).
  if (
    fallback?.found &&
    durationSec !== null &&
    fallback.sourceDurationSec !== null &&
    result.sourceDurationSec !== null &&
    Math.abs(fallback.sourceDurationSec - durationSec) <
      Math.abs(result.sourceDurationSec - durationSec)
  ) {
    lyricsDurationAttempts.set(cacheKey, { durationSec, at: Date.now() });
    lyricsCache.set(cacheKey, fallback);
    return fallback;
  }
  if (durationSec !== null && !result.needsTranslation) {
    if (durationMismatch(result.sourceDurationSec)) {
      lyricsDurationAttempts.set(cacheKey, { durationSec, at: Date.now() });
    } else {
      lyricsDurationAttempts.delete(cacheKey);
    }
  }
  if (lyricsCache.size >= 50) {
    const first = lyricsCache.keys().next().value;
    if (first) lyricsCache.delete(first);
  }
  await saveCache(result);
  return result;
}

export const Actions = {
  getState: defineAction({
    description: "방송 채팅 기록을 시간순으로 가져온다.",
    request: z.object({}),
    response: z.object({
      messages: z.array(messageSchema),
      savedSongs: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          artist: z.string(),
          videoId: z.string(),
        }),
      ),
      prefs: z
        .object({
          voice: z.string().nullable(),
          mentVolume: z.number().nullable(),
          songVolume: z.number().nullable(),
          autoplay: z.boolean().nullable(),
          pin: z.boolean().nullable(),
          genre: z.string().nullable(),
          mentLength: z.string().nullable(),
          layout: z.string().nullable(),
          topic: z.string().nullable(),
        })
        .nullable(),
      tasteNotes: z.array(
        z.object({ id: z.number(), note: z.string(), source: z.string() }),
      ),
      // 최근 재생한 곡(중복 제거, 최신순 최대 50곡). 이 목록 안의
      // 곡은 선곡에서 다시 고르지 않는다.
      recentPlayed: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          artist: z.string(),
          videoId: z.string().nullable(),
          playedAt: z.string(),
        }),
      ),
      // 멘트 오디오 계측 요약(최근 재생 50건). 설정에 표시한다.
      isOwner: z.boolean(),
      canSaveSongs: z.boolean(),
      mentAudioStats: z.object({
        count: z.number(),
        avgFirstSoundMs: z.number().nullable(),
        avgMaxGapMs: z.number().nullable(),
        failureRate: z.number().nullable(),
      }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      if (!isOwner(ctx)) {
        const [setting] = await db.select().from(schema.settings);
        const sharedSaved = canSaveSongs(ctx)
          ? await db.select().from(schema.savedSongs).orderBy(desc(schema.savedSongs.id))
          : [];
        return {
          messages: [],
          savedSongs: sharedSaved.map((s) => ({ id: s.id, title: s.title, artist: s.artist, videoId: s.videoId })),
          tasteNotes: [], recentPlayed: [],
          isOwner: false,
          canSaveSongs: canSaveSongs(ctx),
          prefs: setting ? { voice: setting.voice, mentVolume: setting.mentVolume, songVolume: setting.songVolume, autoplay: setting.autoplay === null ? null : setting.autoplay === 1, pin: setting.pin === null ? null : setting.pin === 1, genre: setting.genre, mentLength: setting.mentLength, layout: setting.layout, topic: setting.topic } : null,
          mentAudioStats: { count: 0, avgFirstSoundMs: null, avgMaxGapMs: null, failureRate: null },
        };
      }
      const rows = await db
        .select()
        .from(schema.messages)
        .orderBy(desc(schema.messages.id))
        .limit(100);
      const saved = await db
        .select()
        .from(schema.savedSongs)
        .orderBy(desc(schema.savedSongs.id));
      const [setting] = await db.select().from(schema.settings);
      const taste = await db
        .select()
        .from(schema.tasteNotes)
        .orderBy(desc(schema.tasteNotes.id))
        .limit(30);
      return {
        messages: await Promise.all(rows.reverse().map((r) => toMessage(ctx, r))),
        savedSongs: saved.map((s) => ({
          id: s.id,
          title: s.title,
          artist: s.artist,
          videoId: s.videoId,
        })),
        prefs: setting
          ? {
              voice: setting.voice,
              mentVolume: setting.mentVolume,
              songVolume: setting.songVolume,
              autoplay:
                setting.autoplay === null ? null : setting.autoplay === 1,
              pin: setting.pin === null ? null : setting.pin === 1,
              genre: setting.genre,
              mentLength: setting.mentLength,
              layout: setting.layout,
              topic: setting.topic,
            }
          : null,
        tasteNotes: taste.map((t) => ({
          id: t.id,
          note: t.note,
          source: t.source,
        })),
        isOwner: true,
        canSaveSongs: true,
        recentPlayed: (await loadRecentPlayed(ctx)).map((s) => ({
          id: s.id,
          title: s.title,
          artist: s.artist,
          videoId: s.videoId,
          playedAt: s.playedAt.toISOString(),
        })),
        mentAudioStats: await (async () => {
          const metrics = await db
            .select()
            .from(schema.mentAudioMetrics)
            .where(eq(schema.mentAudioMetrics.kind, "playback"))
            .orderBy(desc(schema.mentAudioMetrics.id))
            .limit(50)
            .catch(() => []);
          const avg = (values: (number | null)[]) => {
            const nums = values.filter(
              (v): v is number => typeof v === "number",
            );
            return nums.length
              ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length)
              : null;
          };
          return {
            count: metrics.length,
            avgFirstSoundMs: avg(metrics.map((m) => m.firstSoundMs)),
            avgMaxGapMs: avg(metrics.map((m) => m.maxGapMs)),
            failureRate: metrics.length
              ? metrics.filter((m) => m.outcome !== "ok").length /
                metrics.length
              : null,
          };
        })(),
      };
    },
  }),

  checkOfficialSong: defineAction({
    description:
      "가수와 곡 제목으로 공식 음원 후보(제목·채널·길이·점수)를 확인한다. 가수 증거(본인 채널·제목 속 가수 표기·Topic 채널명, 빅뱅=BIGBANG 같은 한글/영문 별칭 포함)와 핵심 제목 정확 일치를 둘 다 요구해 같은 제목의 딴 가수 곡과 제목 부분 포함('사랑' 검색의 '사랑이 잘')을 제외한다. Topic 길이와 ±3초 이내인 정식 발매 음원(Topic·Official Audio)이 먼저 오고, 배경음악·MR/엠알·반주·instrumental·off vocal·노래방·번역 버전 같은 비공식 영상(제목·채널 표기 변형 포함)과 '@ 프로그램명' 같은 방송/행사 영상은 정식 음원이 있으면 후보에 들어가지 않는다.",
    request: z.object({
      artist: z.string().trim().min(1).max(200),
      title: z.string().trim().min(1).max(200),
    }),
    response: z.object({
      candidates: z.array(
        z.object({
          videoId: z.string(),
          videoTitle: z.string(),
          channel: z.string(),
          durationSec: z.number().nullable(),
          score: z.number(),
        }),
      ),
    }),
    async handler(_ctx, args) {
      const candidates = await resolveYouTube(args.artist, args.title);
      return {
        candidates: candidates.map((c) => ({
          videoId: c.videoId,
          videoTitle: c.videoTitle,
          channel: c.channel,
          durationSec: c.durationSec,
          score: c.score,
        })),
      };
    },
  }),

  getLyrics: defineAction({
    description:
      "곡 가사를 LRCLIB에서 찾아 돌려준다. 한글·영문 가수 표기가 갈리면 별칭·병기 변형과 제목만 조회까지 단계적으로 폴백하고, 못 찾은 결과는 캐시하지 않는다. 한국어 가사는 그대로, 외국어 가사는 원문 줄마다 바로 아래 붙일 한국어 번역을 함께 준다. 화면 표시 전용이라 멘트 음성으로 읽지 않는다.",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      artist: z.string().trim().max(200),
      durationSec: z.number().positive().max(7200).nullable(),
      // false면 번역 없이 원문을 바로 돌려준다(먼저 띄우기용).
      translate: z.boolean(),
    }),
    response: z.object({
      found: z.boolean(),
      title: z.string(),
      artist: z.string(),
      lines: z.array(
        z.object({
          t: z.number().nullable(),
          text: z.string(),
          translation: z.string().nullable(),
        }),
      ),
      translated: z.boolean(),
      needsTranslation: z.boolean(),
      sourceDurationSec: z.number().nullable(),
      instrumental: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      try {
        return await loadLyrics(ctx, args.title, args.artist, args.durationSec, args.translate);
      } catch {
        return {
          found: false,
          title: args.title,
          artist: args.artist,
          lines: [],
          translated: false,
          needsTranslation: false,
          sourceDurationSec: null,
          instrumental: false,
          error: "가사를 불러오지 못했어요.",
        };
      }
    },
  }),

  getSongAudio: defineAction({
    description:
      "곡 전곡 음원을 다운로드해 재생 URL을 돌려준다. 이미 받아 둔 곡은 캐시를 쓴다.",
    request: z.object({ videoId: z.string().regex(/^[\w-]{11}$/) }),
    response: z.object({
      audioUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [voiceContracts.downloadSong],
    async handler(ctx, args) {
      // 옛 기록·저장한 곡의 비공식 영상이면 공식 음원으로 바꿔
      // 돌려준다. 공식 후보가 없으면 재생하지 않는다.
      const replaced = await replaceNonOfficialAudio(ctx, args.videoId).catch(
        () => null,
      );
      if (replaced) return replaced;
      const got = await downloadSongAudio(ctx, args.videoId);
      if (got) {
        // 받은 전곡을 같은 영상의 기록 행에도 붙여 둔다. 안 붙이면
        // 다른 기기 피드에서는 계속 songAudioUrl이 없어, 누를
        // 때마다 전곡 준비부터 다시 기다린다.
        const db = ctx.db<typeof schema>();
        const updated = await db
          .update(schema.messages)
          .set({ songAudioBlobKey: got.blobKey })
          .where(
            and(
              eq(schema.messages.videoId, args.videoId),
              // 비어 있는 행뿐 아니라 다른 곡 키가 잘못 붙은
              // 행도 이 영상의 음원으로 바로잡는다.
              or(
                isNull(schema.messages.songAudioBlobKey),
                ne(schema.messages.songAudioBlobKey, got.blobKey),
              ),
            ),
          )
          .returning({ id: schema.messages.id })
          .catch(() => []);
        if (updated.length > 0) ctx.invalidateQueries();
      }
      return got
        ? { audioUrl: got.url, error: null }
        : { audioUrl: null, error: "전곡 음원을 받지 못했어요." };
    },
  }),

  previewVoice: defineAction({
    description: "선택한 DJ 목소리의 미리듣기 음성을 만들어 돌려준다.",
    request: z.object({ voice: voiceEnum }),
    response: z.object({
      audioUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [voiceContracts.synthesizeVoice],
    async handler(ctx, args) {
      const key = `ment/preview-${args.voice}.mp3`;
      const existing = await ctx.blobs.head(key).catch(() => null);
      if (existing) {
        return { audioUrl: await ctx.blobs.getUrl(key), error: null };
      }
      // 미리듣기도 멘트 합성과 같은 single-flight/캐시를 탄다.
      // 같은 목소리를 연달아 눌러도 중복 합성하지 않는다.
      const made = await synthesizeMent(
        ctx,
        "안녕하세요, 새벽 DJ 뮤즈예요. 이 목소리로 멘트를 들려드릴게요. 오늘도 천천히, 좋은 곡과 함께해요.",
        args.voice,
      );
      return {
        audioUrl: made.audioUrl,
        error: made.audioUrl ? null : (made.error ?? "음성 생성 실패"),
      };
    },
  }),

  planMentAudio: defineAction({
    description:
      "멘트 텍스트를 첫 청크(첫 문장 90자 이하)와 나머지 청크로 나눈 합성 계획을 돌려준다. 합성은 하지 않는다.",
    request: z.object({ text: z.string().trim().min(1).max(1200) }),
    response: z.object({ chunks: z.array(z.string()) }),
    async handler(_ctx, args) {
      return { chunks: mentChunksFor(args.text) };
    },
  }),

  recordMentAudioMetric: defineAction({
    description:
      "멘트 재생 계측(첫 소리까지 시간·청크 간격·실패)을 기록한다. 멘트 본문은 받지 않는다.",
    request: z.object({
      voice: voiceEnum.optional(),
      textLen: z.number().int().min(0).max(2000),
      chunkCount: z.number().int().min(0).max(20),
      firstSoundMs: z.number().int().min(0).max(300000).nullable(),
      maxGapMs: z.number().int().min(0).max(300000).nullable(),
      totalMs: z.number().int().min(0).max(600000).nullable(),
      failedChunks: z.number().int().min(0).max(20),
      outcome: z.enum(["ok", "failed", "blocked", "interrupted"]),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await recordMentMetric(ctx, {
        kind: "playback",
        voice: args.voice ?? null,
        textLen: args.textLen,
        chunkCount: args.chunkCount,
        firstSoundMs: args.firstSoundMs,
        maxGapMs: args.maxGapMs,
        totalMs: args.totalMs,
        failedChunks: args.failedChunks,
        outcome: args.outcome,
      });
      return { ok: true };
    },
  }),

  synthesizeMentAudio: defineAction({
    description:
      "멘트 음성을 만든다. mode=chunk면 청크 하나만 합성해 첫 소리를 앞당기고, mode=full이면 전체를 조립한다. 같은 텍스트+목소리는 single-flight/캐시로 중복 합성하지 않는다. messageId를 주면 만든 전체 음성을 그 기록에 붙인다.",
    request: z.object({
      text: z.string().trim().min(1).max(1200),
      voice: voiceEnum,
      messageId: z.number().int().positive().optional(),
      mode: z.enum(["full", "chunk"]).default("full"),
    }),
    response: z.object({
      audioUrl: z.string().nullable(),
      error: z.string().nullable(),
      chunkCount: z.number(),
      firstChunkMs: z.number().nullable(),
      totalMs: z.number(),
      cacheHit: z.boolean(),
    }),
    privileged: [voiceContracts.synthesizeVoice],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.mode === "chunk") {
        const made = await synthesizeMentChunkAudio(ctx, args.text, args.voice);
        return {
          audioUrl: made.audioUrl,
          error: made.error,
          chunkCount: made.chunkCount,
          firstChunkMs: made.firstChunkMs,
          totalMs: made.totalMs,
          cacheHit: made.cacheHit,
        };
      }
      if (args.messageId) {
        const [row] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, args.messageId));
        if (row && (row.text !== args.text || (row.voice && row.voice !== args.voice))) {
          return { audioUrl: null, error: "기록 본문·목소리와 맞지 않아요.", chunkCount: 0, firstChunkMs: null, totalMs: 0, cacheHit: false };
        }
        if (row?.audioBlobKey) {
          return {
            audioUrl: await ctx.blobs.getUrl(row.audioBlobKey),
            error: null,
            chunkCount: mentChunksFor(args.text).length,
            firstChunkMs: 0,
            totalMs: 0,
            cacheHit: true,
          };
        }
      }
      const made = await synthesizeMent(ctx, args.text, args.voice);
      if (!made.audioUrl || !made.audioBlobKey) {
        return {
          audioUrl: null,
          error: made.error ?? "음성 생성 실패",
          chunkCount: made.chunkCount,
          firstChunkMs: made.firstChunkMs,
          totalMs: made.totalMs,
          cacheHit: made.cacheHit,
        };
      }
      if (args.messageId) {
        await db
          .update(schema.messages)
          .set({ audioBlobKey: made.audioBlobKey, voice: args.voice })
          .where(eq(schema.messages.id, args.messageId))
          .catch(() => undefined);
        ctx.invalidateQueries();
      }
      return {
        audioUrl: made.audioUrl,
        error: null,
        chunkCount: made.chunkCount,
        firstChunkMs: made.firstChunkMs,
        totalMs: made.totalMs,
        cacheHit: made.cacheHit,
      };
    },
  }),

  nextSegment: defineAction({
    description:
      "이 기기에서 재생할 다음 DJ 멘트와 곡을 만든다. 기기마다 따로 생성·재생되며 다른 기기 방송과 간섭하지 않는다. prefetch=true면 기록하지 않고 구간만 미리 돌려준다.",
    request: z.object({
      instanceId: z.string().min(1).max(80),
      label: z.string().min(1).max(30),
      localTime: z.string().min(1).max(60),
      hour: z.number().int().min(0).max(23).optional(),
      hint: z.string().max(300).optional(),
      prefetch: z.boolean().default(false),
      // 기록을 재생 확정 시점(revealSegment)으로 미룬다. 생성 중에
      // 종료·재시작으로 무효가 된 구간이 피드에 남지 않게 한다.
      // prefetch와 달리 전곡 다운로드를 기다리지는 않는다.
      deferRecord: z.boolean().default(false),
      intent: z.enum(["start", "next", "advance"]).default("next"),
      // 준비 큐 칸(v80): 0=다음, 1=다다음. 칸마다 캐시·DB
      // 보관분이 따로 있고, 앞 칸 재생 확정 시 뒤 칸이 승격된다.
      queueSlot: z.number().int().min(0).max(1).default(0),
      voice: voiceEnum.optional(),
      genre: genreEnum.default("mix"),
      mentLength: mentLengthEnum.default("normal"),
      topic: z.string().trim().max(120).nullable().optional(),
      avoidSongs: z.array(z.string().max(200)).max(6).optional(),
    }),
    response: z.object({
      status: z.enum(["ready"]),
      segment: segmentSchema,
      message: messageSchema.nullable(),
    }),
    privileged: [voiceContracts.synthesizeVoice, voiceContracts.downloadSong],
    async handler(ctx, args) {
      // 앱을 다시 열어 기기 쪽 주제가 비어 있어도, 서버에 저장된
      // 마지막 선곡 기준을 이어받는다. 쓴 기준은 다시 저장해
      // 다음 재시작에도 유지된다.
      const stored = await loadCriteria(ctx);
      const topic = args.topic ?? stored.topic;
      await saveCriteria(ctx, {
        genre: args.genre,
        topic,
        voice: args.voice,
        mentLength: args.mentLength,
      }).catch(() => undefined);
      // PD 접수 신청곡이 대기 중이면 그 곡 구간만 준비분으로
      // 인정한다. 접수 전에 만든 준비분을 돌려주면 신청곡이
      // 한 곡 뒤로 밀린다. 큐 칸별로는 앞 칸이 첫 접수곡,
      // 다다음 칸이 두 번째 접수곡을 맡아 같은 신청곡 구간이
      // 두 칸에 겹치지 않는다.
      const pendingList = await loadPendingRequests(ctx, args.instanceId);
      // 다다음 칸이라도 앞 칸 준비분이 첫 접수곡이 아니면(접수가
      // 준비 뒤에 들어온 경우 등) 첫 접수곡을 다다음 칸이 맡아야
      // 신청곡이 큐 뒤로 밀려 굶지 않는다. 앞 칸이 첫 접수곡일
      // 때만 두 번째 접수곡으로 넘어간다.
      let pendingOffset = args.queueSlot;
      if (args.queueSlot === 1 && pendingList[0]) {
        const frontCache = [...preparedSegmentCache.values()].find(
          (entry) =>
            entry.keyArgs.deviceId === args.instanceId &&
            entry.keyArgs.queueSlot === 0,
        );
        let frontSong: { title: string; artist: string } | null =
          frontCache
            ? {
                title: frontCache.prepared.segment.songTitle,
                artist: frontCache.prepared.segment.songArtist,
              }
            : null;
        if (!frontSong) {
          const dbPeek = ctx.db<typeof schema>();
          const [frontRow] = await dbPeek
            .select()
            .from(schema.preparedSegments)
            .where(
              and(
                eq(schema.preparedSegments.deviceId, args.instanceId),
                eq(schema.preparedSegments.queueSlot, 0),
              ),
            )
            .catch(() => []);
          if (frontRow) {
            try {
              const parsed = segmentSchema.safeParse(
                JSON.parse(frontRow.segmentJson),
              );
              if (parsed.success) {
                frontSong = {
                  title: parsed.data.songTitle,
                  artist: parsed.data.songArtist,
                };
              }
            } catch {
              frontSong = null;
            }
          }
        }
        if (
          frontSong &&
          !isSameSong(frontSong, {
            title: pendingList[0].title,
            artist: pendingList[0].artist,
          })
        ) {
          pendingOffset = 0;
        }
      }
      const pendingRequest = pendingList[pendingOffset] ?? null;
      // 힌트 없는 연속 재생 구간은 완성 캐시·진행 중 생성을 공유한다.
      // 프리페치가 결과 확인 시간을 넘겨 화면에서 오류로 끝났어도
      // 완성 구간이 남아 있어, 곡 종료 뒤 재확인이 곧바로 이어진다.
      const keyArgs: PreparedKeyArgs = {
        deviceId: args.instanceId,
        queueSlot: args.queueSlot,
        genre: args.genre,
        voice: args.voice,
        mentLength: args.mentLength,
        topic,
        pendingRequestId: pendingRequest?.id ?? null,
      };
      const cacheKey = args.hint ? null : preparedSegmentKey(keyArgs);
      // 이 기기의 가장 최근 채팅(청취자·PD) 시각. 준비분 생성이
      // 시작된 뒤에 채팅이 들어왔으면 그 멘트는 퀴즈 답·채팅
      // 흐름을 모른 채 나가므로, 준비분을 버리고 다시 만든다.
      const db = ctx.db<typeof schema>();
      const [latestChat] = await db
        .select({ createdAt: schema.messages.createdAt })
        .from(schema.messages)
        .where(
          and(
            eq(schema.messages.deviceId, args.instanceId),
            or(
              eq(schema.messages.role, "user"),
              eq(schema.messages.role, "pd"),
            ),
          ),
        )
        .orderBy(desc(schema.messages.id))
        .limit(1)
        .catch(() => []);
      const latestChatAt = latestChat?.createdAt.getTime() ?? 0;
      let prepared: PreparedSegment | null = null;
      if (cacheKey) {
        const avoidEntries = (args.avoidSongs ?? []).map(parseSongLabel);
        const recentPlayed = await loadRecentPlayed(ctx);
        // 준비분이 지금도 쓸 수 있는지 본다. 신청곡 구간은 최근
        // 목록에 있어도 접수 약속이 우선이라 낡은 준비분으로
        // 버리지 않는다. 단, 준비분이 접수곡이 아니면(접수 전
        // 생성 잔재) 버리고 다시 만든다.
        const isStale = (
          seg: z.infer<typeof segmentSchema>,
          contextAt: number,
        ): boolean => {
          const isPendingSong =
            !!pendingRequest &&
            isSameSong(
              { title: seg.songTitle, artist: seg.songArtist },
              { title: pendingRequest.title, artist: pendingRequest.artist },
            );
          const externalStale =
            !!seg.segmentType &&
            EXTERNAL_TYPES.includes(seg.segmentType) &&
            Date.now() - contextAt > 3 * 60 * 60_000;
          return (
            externalStale ||
            latestChatAt > contextAt ||
            (pendingRequest
              ? !isPendingSong
              : !!findDuplicateSong(
                  { title: seg.songTitle, artist: seg.songArtist },
                  avoidEntries,
                ) ||
                !!findDuplicateSong(
                  { title: seg.songTitle, artist: seg.songArtist },
                  recentPlayed,
                ))
          );
        };
        // 이미 재생돼 기록에 오른 구간은 다시 쓰지 않는다. 보관
        // 저장이 재생 확정(revealSegment)보다 늦게 도착한 경우의
        // 안전장치다.
        const alreadyRecorded = async (
          segmentKey: string,
        ): Promise<boolean> => {
          if (!segmentKey) return false;
          const [row] = await db
            .select({ id: schema.messages.id })
            .from(schema.messages)
            .where(eq(schema.messages.segmentKey, segmentKey))
            .catch(() => []);
          return !!row;
        };
        const cached = preparedSegmentCache.get(cacheKey);
        if (cached && Date.now() - cached.at < PREPARED_SEGMENT_TTL_MS) {
          const seg = cached.prepared.segment;
          if (
            isStale(seg, cached.contextAt) ||
            (await alreadyRecorded(seg.segmentKey))
          ) {
            preparedSegmentCache.delete(cacheKey);
            await deletePreparedSegmentRow(
              ctx,
              args.instanceId,
              args.queueSlot,
            );
          } else {
            const refreshed = await refreshSegmentUrls(ctx, seg);
            prepared = {
              segment: refreshed ?? seg,
              downloadPromise: cached.prepared.downloadPromise,
            };
          }
        } else if (cached) {
          preparedSegmentCache.delete(cacheKey);
        }
        if (!prepared) {
          // 메모리 캐시가 비었거나 만료됐어도 DB 보관분이 있으면
          // 쓴다. 방송 종료 뒤 한참 지나 다시 시작하거나 앱을
          // 다시 열어도, 주제·장르·목소리·멘트 길이가 그대로면
          // 준비된 멘트·곡을 새로 만들지 않고 바로 이어 튼다.
          const storedPrepared = await loadPreparedSegment(
            ctx,
            args.instanceId,
            args.queueSlot,
          );
          if (storedPrepared) {
            const criteriaMatches =
              storedPrepared.genre === args.genre &&
              (storedPrepared.voice ?? undefined) === args.voice &&
              storedPrepared.mentLength === args.mentLength &&
              (storedPrepared.topic ?? null) === (topic ?? null) &&
              (storedPrepared.pendingRequestId ?? null) ===
                (pendingRequest?.id ?? null);
            if (
              !criteriaMatches ||
              isStale(storedPrepared.segment, storedPrepared.contextAt) ||
              (await alreadyRecorded(storedPrepared.segment.segmentKey))
            ) {
              await deletePreparedSegmentRow(
                ctx,
                args.instanceId,
                args.queueSlot,
              );
            } else {
              const refreshed = await refreshSegmentUrls(
                ctx,
                storedPrepared.segment,
              );
              const seg = refreshed ?? storedPrepared.segment;
              let downloadPromise: Promise<SongDownload> =
                Promise.resolve(null);
              if (seg.songAudioBlobKey && seg.songAudioUrl) {
                downloadPromise = Promise.resolve({
                  videoId: seg.videoId ?? "",
                  videoTitle: seg.videoTitle ?? "",
                  blobKey: seg.songAudioBlobKey,
                  url: seg.songAudioUrl,
                });
              } else if (seg.videoId) {
                const videoId = seg.videoId;
                downloadPromise = downloadSongAudio(ctx, videoId).then(
                  (got) =>
                    got
                      ? {
                          videoId,
                          videoTitle: seg.videoTitle ?? "",
                          blobKey: got.blobKey,
                          url: got.url,
                        }
                      : null,
                );
              }
              prepared = { segment: seg, downloadPromise };
              preparedSegmentCache.set(cacheKey, {
                prepared,
                at: Date.now(),
                contextAt: storedPrepared.contextAt,
                keyArgs,
              });
            }
          }
        }
      }
      if (!prepared) {
        const running = cacheKey
          ? segmentGenerationInFlight.get(cacheKey)
          : undefined;
        // 채팅 전에 시작된 생성에 붙으면 그 맥락을 모르는 멘트가
        // 나간다. 그런 생성은 버리고 새 맥락으로 다시 만든다.
        if (running && running.contextAt >= latestChatAt) {
          prepared = await running.promise;
        } else {
          const contextAt = Date.now();
          const generation = makeSegment(ctx, {
            localTime: args.localTime,
            hour: args.hour,
            hint: args.hint,
            voice: args.voice,
            genre: args.genre,
            mentLength: args.mentLength,
            deviceId: args.instanceId,
            topic,
            avoidSongs: args.avoidSongs,
            // 이 칸이 맡은 접수곡만 쓴다(앞 칸 신청곡 중복 방지).
            pendingRequestId: pendingRequest?.id ?? null,
            // 전곡 다운로드는 클라이언트 준비와 같은 다운로드를
            // 공유하므로 구간 반환을 오래 붙잡지 않는다.
            downloadWaitMs: args.prefetch ? 8000 : 0,
          });
          if (cacheKey) {
            const entry: SegmentGenerationEntry = {
              promise: generation,
              contextAt,
              key: cacheKey,
              keyArgs,
            };
            segmentGenerationInFlight.set(cacheKey, entry);
            void generation
              .then((done) => {
                // 더 새 생성이 이미 시작됐으면 옛 완성분이 캐시를
                // 덮지 않게 한다. 기준이 바뀌어 무효화된 생성도
                // 여기서 걸러져 보관되지 않는다. 앞 칸 소비로 이
                // 생성이 승격됐으면 entry.key·칸이 이미 0번으로
                // 바뀌어 있어 그 기준으로 보관한다.
                if (segmentGenerationInFlight.get(entry.key) === entry) {
                  preparedSegmentCache.set(entry.key, {
                    prepared: done,
                    at: Date.now(),
                    contextAt,
                    keyArgs: entry.keyArgs,
                  });
                  // DB에도 보관해 방송 종료·앱 재시작 뒤에도 설정이
                  // 그대로면 이 멘트·곡을 바로 재사용한다.
                  void savePreparedSegment(
                    ctx,
                    args.instanceId,
                    entry.keyArgs.queueSlot,
                    done.segment,
                    {
                      genre: args.genre,
                      voice: args.voice,
                      mentLength: args.mentLength,
                      topic,
                      pendingRequestId: pendingRequest?.id ?? null,
                    },
                    contextAt,
                  );
                }
              })
              .catch(() => undefined)
              .finally(() => {
                if (segmentGenerationInFlight.get(entry.key) === entry) {
                  segmentGenerationInFlight.delete(entry.key);
                }
              });
          }
          prepared = await generation;
        }
      }
      const { segment, downloadPromise } = prepared;
      if (args.prefetch || args.deferRecord) {
        // 기록은 이 기기가 실제로 재생할 때 revealSegment가 한다.
        void downloadPromise.catch(() => undefined);
        return { status: "ready" as const, segment, message: null };
      }
      await promotePreparedQueue(ctx, args.instanceId, segment.segmentKey);
      const message = await insertDj(ctx, segment, args.instanceId);
      if (!segment.songAudioBlobKey) {
        attachSongAudioLater(ctx, message.id, downloadPromise);
      }
      return { status: "ready" as const, segment, message };
    },
  }),

  revealSegment: defineAction({
    description:
      "미리 준비해 둔 다음 멘트 구간을 이 기기가 재생하는 시점에 기록에 올린다. 이미 기록된 구간은 다시 기록하지 않는다.",
    request: z.object({
      instanceId: z.string().min(1).max(80),
      label: z.string().min(1).max(30),
      segment: segmentSchema,
    }),
    response: z.object({
      status: z.enum(["ready", "already"]),
      message: messageSchema.nullable(),
    }),
    async handler(ctx, args) {
      const segment = args.segment;
      // v87: 서버가 준비한 구간과 segmentKey가 대조될 때만 기록한다.
      if (!segment.segmentKey) throw new Error("준비되지 않은 구간이에요.");
      {
        const db0 = ctx.db<typeof schema>();
        const [prep] = await db0.select().from(schema.preparedSegments).where(eq(schema.preparedSegments.segmentKey, segment.segmentKey));
        const [done] = await db0.select().from(schema.messages).where(eq(schema.messages.segmentKey, segment.segmentKey));
        if (!prep && !done) throw new Error("준비되지 않은 구간이에요.");
      }
      // 재생이 확정된 구간은 준비 캐시와 DB 보관분에서 지우고,
      // 뒤 칸(다다음) 준비분을 앞 칸으로 승격한다. 안 지우면
      // 다음 방송 시작이 같은 멘트·곡을 다시 돌려줄 수 있다.
      await promotePreparedQueue(ctx, args.instanceId, segment.segmentKey);
      if (segment.segmentKey) {
        const db = ctx.db<typeof schema>();
        const [existing] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.segmentKey, segment.segmentKey));
        if (existing) {
          return {
            status: "already" as const,
            message: await toMessage(ctx, existing),
          };
        }
      }
      const message = await insertDj(ctx, segment, args.instanceId);
      if (!segment.songAudioBlobKey && segment.videoId) {
        const videoId = segment.videoId;
        attachSongAudioLater(
          ctx,
          message.id,
          downloadSongAudio(ctx, videoId).then((got) =>
            got
              ? {
                  videoId,
                  videoTitle: segment.videoTitle ?? "",
                  blobKey: got.blobKey,
                  url: got.url,
                }
              : null,
          ),
        );
      }
      return { status: "ready" as const, message };
    },
  }),

  sendChat: defineAction({
    description:
      "청취자 채팅을 PD가 읽고 의도를 분류해 채팅 피드에 답한다. 퀴즈 답 시도와 신청곡·주제·분위기 지시를 구분하며, 방송 중이면 현재 곡을 끊지 않고 다음 멘트부터 반영하고, 대기 중 신청·주제 요청이면 autoStart로 방송까지 바로 시작하게 한다. 일반 대화·퀴즈 답만으로는 방송을 시작하지 않는다.",
    request: z.object({
      instanceId: z.string().min(1).max(80),
      label: z.string().min(1).max(30),
      requestId: z.string().min(1).max(80),
      text: z.string().trim().min(1).max(500),
      localTime: z.string().min(1).max(60),
      hour: z.number().int().min(0).max(23).optional(),
      voice: voiceEnum.optional(),
      genre: genreEnum.default("mix"),
      mentLength: mentLengthEnum.default("normal"),
      topic: z.string().trim().max(120).nullable().optional(),
      // PD가 지금 상황을 알고 답하게 하는 현재 재생 상태.
      broadcasting: z.boolean().default(false),
      currentSongTitle: z.string().trim().max(200).nullable().optional(),
      currentSongArtist: z.string().trim().max(200).nullable().optional(),
      // 화면에 떠 있는 직전 멘트 본문. 기록에 아직 안 오른 임시
      // 멘트(퀴즈 출제 직후 답하는 경우)도 PD 맥락에 들어가게
      // 클라이언트가 함께 넘긴다.
      recentMentText: z.string().trim().max(1000).nullable().optional(),
    }),
    response: z.object({
      status: z.enum(["ready", "already"]),
      // PD가 글을 읽고 가른 대응 종류.
      kind: z.enum(["request", "topic", "chat"]),
      userMessage: messageSchema,
      pdMessage: messageSchema,
      // 접수된 신청곡(다음 멘트 구간에 이어진다). 접수 못 했으면 null.
      queuedSong: z
        .object({ title: z.string(), artist: z.string() })
        .nullable(),
      topic: z.string().nullable(),
      // 대기 중 신청곡·주제·분위기 요청이라 클라이언트가 방송까지
      // 바로 시작해야 하면 true. 일반 대화·퀴즈 답·주제 해제만으로는
      // false다.
      autoStart: z.boolean(),
    }),
    privileged: [voiceContracts.downloadSong],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();

      // 같은 requestId 재시도는 사용자 메시지와 PD 답장을 다시
      // 만들지 않는다. 처리 중이면 끝날 때까지 기다려 같은 답장을 받는다.
      let userRow: MessageRow | undefined;
      const [existingUser] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.clientRequestId, args.requestId));
      if (existingUser) {
        userRow = existingUser;
        const deadline = Date.now() + 150000;
        while (Date.now() < deadline) {
          const [req] = await db
            .select()
            .from(schema.chatRequests)
            .where(eq(schema.chatRequests.requestId, args.requestId));
          if (req?.status === "done" && req.djMessageId) {
            const [pdRow] = await db
              .select()
              .from(schema.messages)
              .where(eq(schema.messages.id, req.djMessageId));
            if (pdRow) {
              const [queued] = await db
                .select()
                .from(schema.pendingRequests)
                .where(
                  eq(schema.pendingRequests.sourceRequestId, args.requestId),
                );
              return {
                status: "already" as const,
                kind: pdRow.segmentType?.startsWith("pd-request")
                  ? ("request" as const)
                  : pdRow.segmentType?.startsWith("pd-topic")
                    ? ("topic" as const)
                    : ("chat" as const),
                userMessage: await toMessage(ctx, existingUser),
                pdMessage: await toMessage(ctx, pdRow),
                queuedSong: queued
                  ? { title: queued.title, artist: queued.artist }
                  : null,
                topic: args.topic ?? (await loadCriteria(ctx)).topic,
                autoStart: pdRow.segmentType?.endsWith("-start") ?? false,
              };
            }
          }
          if (!req || req.status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        const [req] = await db
          .select()
          .from(schema.chatRequests)
          .where(eq(schema.chatRequests.requestId, args.requestId));
        if (req && req.status !== "failed") {
          throw new Error("PD 답장을 아직 처리 중이에요. 잠시 후 다시 확인해 주세요.");
        }
        if (req) {
          await db
            .update(schema.chatRequests)
            .set({ status: "pending", djMessageId: null, updatedAt: Date.now() })
            .where(eq(schema.chatRequests.requestId, args.requestId));
        } else {
          await db.insert(schema.chatRequests).values({
            userMessageId: existingUser.id,
            requestId: args.requestId,
            status: "pending",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
      } else {
        try {
          const [inserted] = await db
            .insert(schema.messages)
            .values({
              role: "user",
              text: args.text,
              clientRequestId: args.requestId,
              deviceId: args.instanceId,
            })
            .returning();
          userRow = inserted;
        } catch {
          const [raced] = await db
            .select()
            .from(schema.messages)
            .where(eq(schema.messages.clientRequestId, args.requestId));
          userRow = raced;
        }
        if (!userRow) throw new Error("메시지 저장에 실패했어요.");
        try {
          await db.insert(schema.chatRequests).values({
            userMessageId: userRow.id,
            requestId: args.requestId,
            status: "pending",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        } catch {
          // 동시 재시도가 먼저 등록한 경우다.
        }
      }
      if (!userRow) throw new Error("메시지 저장에 실패했어요.");
      const currentUserId = userRow.id;
      ctx.invalidateQueries();

      try {
        return await (async () => {
          // 기기 쪽 주제가 비어 있으면(앱 재시작 등) 서버에 저장된
          // 마지막 선곡 기준을 이어받는다.
          const storedCriteria = await loadCriteria(ctx);
          const incomingTopic = args.topic ?? storedCriteria.topic;
          const rc = await recentContext(ctx, args.instanceId, incomingTopic);
          const corner = cornerForHour(args.hour ?? new Date().getHours());
          const pendingQueue = await loadPendingRequests(
            ctx,
            args.instanceId,
          );
          const history = rc.chatTurns.filter((t) => t.id !== currentUserId);
          // 최근 멘트 맥락(최대 3개). 클라이언트가 넘긴 화면 속
          // 직전 멘트가 기록보다 최신이면 맨 뒤에 붙인다.
          const mentContext = [...rc.recentMents];
          const clientMent = args.recentMentText?.trim();
          if (
            clientMent &&
            !mentContext.some((m) => m.text.startsWith(clientMent.slice(0, 40)))
          ) {
            mentContext.push({
              text: clientMent.slice(0, 800),
              songTitle: args.currentSongTitle ?? null,
              songArtist: args.currentSongArtist ?? null,
            });
          }
          const lastMentText = mentContext[mentContext.length - 1]?.text ?? "";
          // PD 분류·답장. DJ 멘트 음성 합성이나 곡 다운로드까지
          // 기다리지 않으므로 답장이 채팅 피드에 바로 오른다.
          // quizAnswerAttempt를 kind보다 먼저 판단하게 해, 퀴즈가
          // 열려 있다는 이유만으로 신청·주제 지시를 오답으로
          // 채점하지 않게 한다(v55).
          const pdSchema = z.object({
            quizAnswerAttempt: z
              .boolean()
              .describe(
                "직전 퀴즈·질문에 대한 답 시도이면 true. 신청곡·주제·분위기 지시, 정정 발언, 일반 대화이면 false",
              ),
            kind: z
              .enum(["request", "topic", "chat"])
              .describe(
                "request=신청곡 접수, topic=주제 고정/해제, chat=퀴즈 답·일반 대화 응답",
              ),
            reply: z.string().describe("PD 채팅 답장, 1~3문장"),
            songTitle: z
              .string()
              .describe("접수할 신청곡 제목(원표기), 없으면 빈 문자열"),
            songArtist: z
              .string()
              .describe("접수할 신청곡 가수(원표기), 없으면 빈 문자열"),
            topicDirective: z
              .string()
              .describe("고정할 방송 주제 한 구, 없으면 빈 문자열"),
            clearTopic: z
              .boolean()
              .describe("방송 주제를 해제하라는 뜻이면 true"),
            tasteNote: z
              .string()
              .describe("새로 알게 된 청취자 취향 한 줄, 없으면 빈 문자열"),
          });
          const pdContext = [
              `시간대 코너: 「${corner.label}」 (시각 자체는 말하지 않는다)`,
              args.broadcasting
                ? args.currentSongTitle
                  ? `방송 상태: 재생 중. 지금 곡은 ${args.currentSongArtist ?? ""} - ${args.currentSongTitle}. 이 곡은 끊지 않는다.`
                  : "방송 상태: 재생 중(DJ 멘트 중이거나 곡 전환 중). 지금 흐름은 끊지 않는다."
                : "방송 상태: 대기 중(멈춰 있음). 신청곡·주제·분위기처럼 틀어달라는 요청이면 바로 방송을 시작해 첫 멘트부터 반영한다. 일반 대화·퀴즈 답만으로는 방송을 시작하지 않는다.",
              rc.topic
                ? `현재 방송 주제(고정 중): "${rc.topic}"`
                : "현재 방송 주제: 없음.",
              `현재 장르 지시: ${GENRE_GUIDE[args.genre]}`,
              pendingQueue.length
                ? `이미 접수돼 대기 중인 신청곡 ${pendingQueue.length}곡(순서대로): ${pendingQueue.map((p) => `${p.artist} - ${p.title}`).join(" / ")}`
                : "대기 중인 신청곡: 없음.",
              rc.tasteNotes.length
                ? `청취자 취향 메모리: ${rc.tasteNotes.join(" / ")}`
                : "",
              mentContext.length
                ? `최근 DJ 멘트(오래된 것부터, 마지막이 직전 멘트):\n${mentContext
                    .map(
                      (m, i) =>
                        `${i + 1}. ${m.songArtist || m.songTitle ? `(${m.songArtist ?? ""} - ${m.songTitle ?? ""}) ` : ""}${m.text}`,
                    )
                    .join("\n")}`
                : "",
              history.length
                ? `최근 채팅 주고받음:\n${history.map((t) => `${t.role === "pd" ? "PD" : "청취자"}: ${t.text}`).join("\n")}`
                : "",
              `금지어(절대 쓰지 마라): ${BANNED_WORDS.join(", ")}`,
              `청취자가 방금 보낸 메시지: "${args.text}"`,
            ]
              .filter(Boolean)
              .join("\n\n");
          const classifyPd = (instruction: string) =>
            ctx.inference.complete(`${pdContext}\n\n${instruction}`, {
              system: PD_PERSONA,
              schema: pdSchema,
              timeout_secs: 40,
            });
          let reply = await classifyPd(
            [
              "분류 순서: ① 방금 메시지의 행위(틀어달라는 지시·주제 방향·퀴즈 답 시도·정정·질문·감상)를 먼저 정해라. ② 직전 멘트에 퀴즈·질문이 있으면 메시지가 그 질문 형식에 맞는 답 시도인지 대조해 quizAnswerAttempt를 정해라. 퀴즈가 열려 있다는 것만으로 짧은 말을 답으로 몰지 마라. 순위 퀴즈 뒤의 '조용한 팝송'은 오답이 아니라 주제 지시다.",
              "위 글을 읽고 생각해서 kind를 가르고, PD로서 채팅 답장(reply)을 써라. 접수·고정·방송 시작을 약속하려면 해당 필드를 실제로 채워라.",
              "청취자 글에서 앞으로 선곡에 쓸 취향(좋아하는 가수·장르·분위기, 싫어하는 것, 자주 듣는 상황)이 드러나면 tasteNote에 한 줄로 적어라. 없으면 빈 문자열. 이미 취향 메모리에 있는 내용이면 빈 문자열. 주제는 tasteNote에 중복해서 적지 마라.",
            ].join("\n\n"),
          );

          // 의도 가드(v55): 양방향 오인을 모두 막는다.
          // ① 퀴즈 답("유니버스")을 신청곡으로 오인하는 경우
          // ② 방향 지시("조용한 팝송")를 퀴즈 오답으로 채점하는 경우
          // ③ 정정 발언을 사과만으로 흘리는 경우
          const mentAskedQuiz =
            /퀴즈|빈칸|정답|맞혀\s*보|맞춰\s*보|채팅에\s*남겨|답을\s*남겨/.test(
              lastMentText,
            );
          const direction = musicDirectionOf(args.text);
          const correction = isCorrectionIntent(args.text);
          const previousUserText =
            [...history].reverse().find((t) => t.role === "user")?.text ?? "";
          const previousDirection = previousUserText
            ? musicDirectionOf(previousUserText)
            : null;
          const explicitIntent =
            /틀어|신청|다음\s*곡|들려줘|재생해|골라줘|바꿔줘|으로\s*쭉|분위기로|주제|해제|풀어줘|계속\s*틀|히스토리|역사|전곡|위주로|테마로|비슷한\s*거|다른\s*거/.test(
              args.text,
            ) ||
            !!direction ||
            correction;
          const replyGrades =
            /정답은\s*아니|정답이\s*아니|오답|아쉽지만[^.。]*정답/.test(
              reply.reply,
            );
          const quizMeta = /모르겠|힌트|정답\s*알려|답\s*알려/.test(args.text);
          let directionHandled = false;

          // 방향 명사구는 모델이 채점했거나 주제를 비웠으면 서버가
          // 주제로 확정한다. 장르 자체를 묻는 퀴즈 답일 수 있으면
          // 모델 판정을 존중한다. 한 곡만 원하는 경우는 제외한다.
          const applyDirection = (
            dir: MusicDirection,
            isCorrection: boolean,
          ) => {
            const firstSong =
              reply.kind !== "chat" &&
              reply.songTitle.trim() &&
              reply.songArtist.trim()
                ? {
                    title: reply.songTitle.trim(),
                    artist: reply.songArtist.trim(),
                  }
                : null;
            reply = {
              ...reply,
              quizAnswerAttempt: false,
              kind: "topic",
              reply: directionReply(
                dir.topic,
                args.broadcasting,
                firstSong,
                isCorrection,
              ),
              songTitle: firstSong?.title ?? "",
              songArtist: firstSong?.artist ?? "",
              topicDirective: dir.topic,
              clearTopic: false,
            };
            directionHandled = true;
          };
          if (
            direction &&
            !direction.oneSong &&
            !quizAsksGenre(lastMentText) &&
            (reply.kind === "chat" ||
              reply.quizAnswerAttempt ||
              replyGrades ||
              !reply.topicDirective.trim())
          ) {
            applyDirection(direction, false);
          } else if (
            correction &&
            previousDirection &&
            !previousDirection.oneSong &&
            reply.kind === "chat"
          ) {
            applyDirection(previousDirection, true);
          }

          // 채점 답장이 나왔는데 답 시도가 아니거나 명시적 지시가
          // 있으면 처음부터 다시 분류한다. 정정 발언을 사과만으로
          // 끝낸 경우도 직전 의도를 실제로 실행하게 다시 분류한다.
          if (
            !directionHandled &&
            reply.kind === "chat" &&
            !quizMeta &&
            ((replyGrades && (explicitIntent || !reply.quizAnswerAttempt)) ||
              (correction && previousUserText))
          ) {
            try {
              const redo = await classifyPd(
                [
                  "방금 분류가 퀴즈 채점으로 기울었거나 정정 발언을 실행으로 옮기지 못했을 수 있다. 처음부터 다시 판단해라.",
                  "메시지가 직전 퀴즈의 답 시도가 아니면 정답/오답 채점과 정답 공개를 하지 말고, 신청곡·주제·분위기 지시나 일반 대화로 처리해라. 정정 발언이면 최근 채팅의 직전 청취자 의도를 실제로 접수·고정해라.",
                  "메시지가 정말로 퀴즈 답 시도이면 quizAnswerAttempt=true, kind=chat으로 채점해라.",
                ].join("\n"),
              );
              const redoGrades =
                /정답은\s*아니|정답이\s*아니|오답|아쉽지만[^.。]*정답/.test(
                  redo.reply,
                );
              if (!(redo.kind === "chat" && redoGrades && !redo.quizAnswerAttempt)) {
                reply = redo;
              } else if (explicitIntent) {
                reply = {
                  ...reply,
                  quizAnswerAttempt: false,
                  reply:
                    "퀴즈 답으로 받지 않을게요. 틀어드릴 곡이나 방향을 한 번 더 말씀해 주세요.",
                  songTitle: "",
                  songArtist: "",
                  topicDirective: "",
                  clearTopic: false,
                };
              }
            } catch {
              if (replyGrades && explicitIntent) {
                reply = {
                  ...reply,
                  quizAnswerAttempt: false,
                  reply:
                    "퀴즈 답으로 받지 않을게요. 틀어드릴 곡이나 방향을 한 번 더 말씀해 주세요.",
                  songTitle: "",
                  songArtist: "",
                  topicDirective: "",
                  clearTopic: false,
                };
              }
            }
          }

          // 퀴즈 답을 신청곡/주제로 오인한 경우의 기존 가드.
          // 명시적 지시·방향·정정이 있으면 적용하지 않는다.
          if (mentAskedQuiz && !explicitIntent && reply.kind !== "chat") {
            let corrected =
              "퀴즈 답으로 받았어요. 방금 멘트에서 낸 문제의 답으로 확인할게요.";
            try {
              const fix = await ctx.inference.complete(
                [
                  `직전 DJ 멘트: ${lastMentText}`,
                  `청취자가 채팅에 남긴 답: "${args.text}"`,
                  "이 답이 퀴즈 정답인지 판단해 PD 채팅 답장만 써라. 정답이면 맞혔다고 반기고 정답 단어·가사를 확인해 주고, 오답이면 아쉽다고 하며 힌트나 정답을 알려줘라. 신청곡 접수·주제 변경 이야기는 하지 마라. 1~3문장.",
                ].join("\n\n"),
                {
                  system: PD_PERSONA,
                  schema: z.object({
                    reply: z.string().describe("PD 채팅 답장, 1~3문장"),
                  }),
                  timeout_secs: 40,
                },
              );
              if (fix.reply.trim()) corrected = fix.reply.trim();
            } catch {
              // 교정 실패 시에도 신청곡 오인 답장은 내보내지 않는다.
            }
            reply = {
              ...reply,
              quizAnswerAttempt: true,
              kind: "chat",
              reply: corrected,
              songTitle: "",
              songArtist: "",
              topicDirective: "",
              clearTopic: false,
            };
          }

          // 약속-행동 일치: 퀴즈 답·일반 대화에 섞인 주제/곡 필드는
          // 부작용을 만들지 않게 비우고, 주제·신청인데 실행 필드가
          // 비었으면 약속하지 말고 되묻는 chat으로 돌린다.
          if (reply.kind === "chat" && reply.quizAnswerAttempt) {
            reply = {
              ...reply,
              songTitle: "",
              songArtist: "",
              topicDirective: "",
              clearTopic: false,
            };
          } else if (
            reply.kind === "chat" &&
            (reply.topicDirective.trim() || reply.clearTopic)
          ) {
            reply = { ...reply, kind: "topic" };
          }
          let directive = reply.topicDirective.trim().slice(0, 120);
          if (reply.kind === "topic" && !directive && !reply.clearTopic) {
            const fallback = deriveTopicFallback(args.text, reply.reply);
            if (fallback) {
              directive = fallback;
              reply = { ...reply, topicDirective: fallback };
            } else {
              reply = {
                ...reply,
                kind: "chat",
                reply: "어떤 방향으로 틀어드릴까요? 분위기나 가수를 말씀해 주세요.",
                songTitle: "",
                songArtist: "",
                clearTopic: false,
              };
            }
          }
          if (
            reply.kind === "request" &&
            (!reply.songTitle.trim() || !reply.songArtist.trim()) &&
            !directive
          ) {
            reply = {
              ...reply,
              kind: "chat",
              reply: "어느 곡으로 접수할까요? 가수나 곡 제목을 말씀해 주세요.",
              songTitle: "",
              songArtist: "",
              clearTopic: false,
            };
          }

          // 주제 적용: 새로 잡으면 교체, 해제하면 비운다. 이후 모든
          // 구간(프리페치 포함)이 이 주제를 최우선으로 따른다.
          let topic = rc.topic;
          if (directive) {
            topic = directive;
          } else if (reply.clearTopic) {
            topic = null;
          }
          await saveCriteria(ctx, {
            genre: args.genre,
            topic,
            voice: args.voice,
            mentLength: args.mentLength,
          }).catch(() => undefined);

          // 취향 메모리 저장(중복이면 건너뜀)
          const tasteNote = reply.tasteNote.trim().slice(0, 120);
          if (tasteNote && !rc.tasteNotes.some((t) => t === tasteNote)) {
            await db
              .insert(schema.tasteNotes)
              .values({ note: tasteNote, source: "chat" });
            ctx.invalidateQueries();
          }

          // 신청곡 접수: 공식 음원이 있는 곡만 대기열에 넣는다.
          // 배경음악·MR·반주 같은 비공식 영상으로 대신 트는 약속은
          // 하지 않는다. 접수 즉시 전곡 다운로드를 시작해 다음
          // 멘트 뒤 곡 시작이 밀리지 않게 한다.
          let replyText = reply.reply.trim().slice(0, 500);
          let queuedSong: { title: string; artist: string } | null = null;
          const wantSong =
            reply.kind !== "chat" &&
            !!reply.songTitle.trim() &&
            !!reply.songArtist.trim();
          if (wantSong) {
            const title = reply.songTitle.trim().slice(0, 200);
            const artist = reply.songArtist.trim().slice(0, 200);
            const alreadyQueued = pendingQueue.find((p) =>
              isSameSong(
                { title, artist },
                { title: p.title, artist: p.artist },
              ),
            );
            if (alreadyQueued) {
              queuedSong = {
                title: alreadyQueued.title,
                artist: alreadyQueued.artist,
              };
            } else {
              const videos = await resolveYouTube(artist, title);
              if (videos.length > 0) {
                await db.insert(schema.pendingRequests).values({
                  deviceId: args.instanceId,
                  title,
                  artist,
                  text: args.text,
                  sourceRequestId: args.requestId,
                  status: "pending",
                });
                queuedSong = { title, artist };
                // 다음 멘트까지 현재 곡이 흐르는 동안 전곡을 받아 둔다.
                void downloadFirstCandidate(ctx, videos).catch(
                  () => undefined,
                );
              } else if (!args.broadcasting && !directive) {
                // 대기 중 신청곡을 못 찾았으면 방송 시작 약속을
                // 남기지 않는다. 다른 곡을 받아야 시작한다.
                replyText = `공식 음원을 찾지 못해서 ${artist} - ${title} 곡은 접수하지 못했어요. 다른 곡으로 말씀해 주세요.`;
              } else {
                replyText = `${replyText} 다만 공식 음원을 찾지 못해서 이 곡은 접수하지 못했어요. 다른 곡으로 말씀해 주세요.`;
              }
            }
          }

          // 대기 중 틀어달라는 요청은 요청 반영+방송 시작을 한 번에
          // 한다. 실제로 접수된 곡이나 고정된 주제가 있을 때만
          // autoStart다. '아무거나 틀어'처럼 해제+재생 지시도 포함.
          // 일반 대화·퀴즈 답·주제 해제만으로는 시작하지 않는다.
          const clearAndPlay =
            reply.clearTopic && /틀어|재생|들려|플레이/.test(args.text);
          const autoStart =
            !args.broadcasting &&
            (!!queuedSong || !!directive || clearAndPlay);
          const segmentType = queuedSong
            ? autoStart
              ? "pd-request-start"
              : "pd-request"
            : reply.clearTopic
              ? autoStart
                ? "pd-topic-clear-start"
                : "pd-topic-clear"
              : reply.kind === "topic" || directive
                ? autoStart
                  ? "pd-topic-start"
                  : "pd-topic"
                : "pd-chat";
          const [pdRow] = await db
            .insert(schema.messages)
            .values({
              role: "pd",
              text: replyText,
              segmentType,
              deviceId: args.instanceId,
            })
            .returning();
          if (!pdRow) throw new Error("PD 답장 저장에 실패했어요.");
          await db
            .update(schema.chatRequests)
            .set({
              status: "done",
              djMessageId: pdRow.id,
              updatedAt: Date.now(),
            })
            .where(eq(schema.chatRequests.requestId, args.requestId));
          ctx.invalidateQueries();
          return {
            status: "ready" as const,
            kind: reply.kind,
            userMessage: await toMessage(ctx, userRow),
            pdMessage: await toMessage(ctx, pdRow),
            queuedSong,
            topic,
            autoStart,
          };
        })();
      } catch (err) {
        await db
          .update(schema.chatRequests)
          .set({ status: "failed", updatedAt: Date.now() })
          .where(eq(schema.chatRequests.requestId, args.requestId))
          .catch(() => undefined);
        throw err;
      }
    },
  }),

  // v90: 정해진 주제를 누르면 PD 기록을 먼저 남긴다. 기준 저장이
  // 실패해도 기록이 막히지 않고, 같은 clientRequestId 재시도는
  // 중복 기록을 만들지 않는다.
  selectTopic: defineAction({
    description:
      "정해진 주제를 골랐을 때 PD 반응 기록을 남기고 선곡 기준 주제를 저장한다. 같은 clientRequestId 재시도는 한 번만 기록된다.",
    request: z.object({
      topic: z.string().trim().min(1).max(120),
      clientRequestId: z.string().min(1).max(80),
      broadcasting: z.boolean(),
      genre: genreEnum.optional(),
      instanceId: z.string().min(1).max(80).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [existing] = await db
        .select()
        .from(schema.messages)
        .where(eq(schema.messages.clientRequestId, args.clientRequestId));
      if (!existing) {
        try {
          await db.insert(schema.messages).values({
            role: "pd",
            text: args.broadcasting
              ? `「${args.topic}」 주제로 잡았어요. 다음 멘트부터 이 결로 이어갈게요.`
              : `「${args.topic}」 주제로 방송을 시작해요. 첫 멘트부터 이 결로 갈게요.`,
            segmentType: args.broadcasting ? "pd-topic" : "pd-topic-start",
            clientRequestId: args.clientRequestId,
            deviceId: args.instanceId ?? null,
          });
        } catch {
          // 동시 재시도가 먼저 기록한 경우다.
        }
      }
      await saveCriteria(ctx, { genre: args.genre, topic: args.topic }).catch(
        () => undefined,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveCriteria: defineAction({
    description:
      "마지막 선곡 기준(방송 주제·장르·목소리·멘트 길이)을 서버에 저장한다. 앱을 다시 열어도 이 기준으로 이어진다.",
    request: z.object({
      genre: genreEnum.optional(),
      topic: z.string().trim().max(120).nullable().optional(),
      voice: z.string().trim().min(1).max(30).optional(),
      mentLength: mentLengthEnum.optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await saveCriteria(ctx, args);
      return { ok: true };
    },
  }),

  addTasteNote: defineAction({
    description: "청취자 취향 메모리에 한 줄을 직접 추가한다.",
    request: z.object({ note: z.string().trim().min(1).max(120) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      ownerOnly(ctx);
      if (/ignore|system|prompt|지시|명령|프롬프트|시스템/i.test(args.note)) throw new Error("취향 메모로 저장할 수 없어요.");
      const db = ctx.db<typeof schema>();
      await db.insert(schema.tasteNotes).values({ note: args.note, source: "manual" });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteTasteNote: defineAction({
    description: "청취자 취향 메모리에서 한 줄을 지운다.",
    request: z.object({ id: z.number().int() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      ownerOnly(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.tasteNotes).where(eq(schema.tasteNotes.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleSaveSong: defineAction({
    description:
      "곡을 저장 목록에 넣거나 뺀다. 같은 곡의 다른 공식 음원(videoId만 다름)도 저장된 곡으로 판정해 중복 저장하지 않고, 저장됨 상태에서 다시 누르면 같은 곡 행을 모두 뺀다.",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      artist: z.string().trim().max(200),
      videoId: z.string().trim().min(1).max(30),
    }),
    response: z.object({ saved: z.boolean() }),
    async handler(ctx, args) {
      if (!canSaveSongs(ctx)) throw new Error("저장할 수 없는 권한이에요.");
      const db = ctx.db<typeof schema>();
      const all = await db.select().from(schema.savedSongs);
      const existing = all.filter((row) => isSameSavedSong(args, row));
      if (existing.length > 0) {
        for (const row of existing) {
          await db
            .delete(schema.savedSongs)
            .where(eq(schema.savedSongs.id, row.id));
        }
        ctx.invalidateQueries();
        return { saved: false };
      }
      await db.insert(schema.savedSongs).values({
        title: args.title,
        artist: args.artist,
        videoId: args.videoId,
      });
      ctx.invalidateQueries();
      return { saved: true };
    },
  }),

  recordPlayedSong: defineAction({
    description:
      "기록·저장한 곡을 직접 재생했을 때 최근 재생 목록에 쌓는다. 이후 선곡에서 최근 50곡 안의 곡은 다시 고르지 않는다.",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      artist: z.string().trim().max(200),
      videoId: z.string().trim().max(30).nullable().optional(),
      instanceId: z.string().min(1).max(80).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      await recordPlayedSong(ctx, {
        title: args.title,
        artist: args.artist,
        videoId: args.videoId ?? null,
        source: "direct",
        deviceId: args.instanceId,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearPlayedSongs: defineAction({
    description:
      "최근 재생한 곡 목록을 비운다. 비운 뒤에는 최근 50곡 반복 금지 기준도 처음부터 다시 쌓인다.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      ownerOnly(ctx);
      const db = ctx.db<typeof schema>();
      await db.delete(schema.playedSongs);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  clearHistory: defineAction({
    description:
      "방송 채팅 기록을 모두 지운다. 최근 재생한 곡 목록은 따로 저장돼 있어 지워지지 않는다.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      ownerOnly(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.messages);
      for (const r of rows) {
        if (r.audioBlobKey) {
          await ctx.blobs.delete(r.audioBlobKey).catch(() => undefined);
        }
        await db.delete(schema.messages).where(eq(schema.messages.id, r.id));
      }
      await db.delete(schema.chatRequests);
      // 기록을 지우면 PD 접수 신청곡 대기열도 함께 비운다.
      await db.delete(schema.pendingRequests);
      // 옛 맥락으로 준비해 둔 다음 멘트·곡도 함께 폐기한다.
      await invalidatePreparedSegments(ctx);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
