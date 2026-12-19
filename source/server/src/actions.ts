import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, isNull, lte, ne, or } from "drizzle-orm";
import * as schema from "./schema";
import { voiceContracts } from "@space/privileged";

const voiceEnum = z.enum(["lily", "aria", "melody", "miles", "helio", "vincent"]);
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

function mentViolations(
  ment: string,
  opts: { length: MentLength; forbiddenOpenings: string[] },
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
  const sentences = ment.split(/[.!?…]+/).filter((s) => s.trim().length > 1).length;
  if (opts.length === "short" && sentences > 2) problems.push("짧게 프리셋인데 문장이 많음");
  if (opts.length === "normal" && sentences > 4) problems.push("보통 프리셋인데 문장이 많음");
  if (opts.length === "long" && sentences < 3) problems.push("길게 프리셋인데 문장이 적음");
  return problems;
}

const messageSchema = z.object({
  id: z.number(),
  role: z.enum(["dj", "user"]),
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
- 곡은 원곡 음원이 공식으로 공개된 곡만 고른다. 라이브·커버·리믹스·반주 버전만 있는 곡이나 제목에 그런 버전 표기를 붙인 곡은 고르지 않는다. 일본어·영어·중국어 등 다른 언어로 다시 부른 번역 버전도 고르지 않는다(원곡 자체가 그 언어인 곡은 예외). songTitle에는 버전 표기 없이 원제목만 적는다.
- 멘트 안에 곡 제목과 가수를 자연스럽게 언급한다. 링크나 URL은 쓰지 않는다.
- 영어 곡 제목·가수는 한글 표기 뒤 괄호로 원문을 병기한다(예: 예스터데이(Yesterday), 비틀즈(The Beatles)). 괄호 없이 한글과 영어를 나란히 반복하지 않는다. 괄호 속 원문은 화면 표시용이라 음성으로는 읽지 않는다.
- 청취자가 채팅으로 주제·기분·신청곡을 던졌으면 그걸 멘트에 녹인다.`;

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
};

// 비공식 표식. 곡 제목 자체에 든 말(예: "Live Forever", "Piano
// Man", "Mr. Blue Sky")은 그 곡의 원제목이므로 제외 사유가 되지
// 않게, 매칭된 말이 고른 곡 제목·가수에 들어 있으면 건너뛴다.
const NON_OFFICIAL_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /배경\s*음악|배경음|브금|백그라운드\s*뮤직|background\s*music|\bBGM\b|작업용\s*(음악|bgm)|공부할\s*때\s*듣는|수면\s*(음악|유도)|sleep\s*music|study\s*music/i, label: "배경음악/BGM" },
  { re: /반주|노래방|가라오케|karaoke/i, label: "반주/노래방" },
  // MR은 대문자 토큰만 본다. "Mr. Blue Sky"의 Mr.는 걸리지 않는다.
  { re: /\bMR\b/, label: "MR" },
  { re: /엠알\s*(버전|ver)/i, label: "MR" },
  { re: /instrumental|인스트루멘탈|\binst\.?\b|\(inst\)/i, label: "instrumental" },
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

function nonOfficialReason(
  text: string,
  picked?: { title?: string | null; artist?: string | null },
): string | null {
  const pickedNorm = normalizeSongPart(
    `${picked?.artist ?? ""} ${picked?.title ?? ""}`,
  );
  for (const { re, label } of NON_OFFICIAL_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const matchedNorm = normalizeSongPart(m[0]);
    if (matchedNorm.length >= 2 && pickedNorm.includes(matchedNorm)) continue;
    return label;
  }
  return null;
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
        out.push({
          videoId,
          videoTitle: runsText(v.title),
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
  const topicVerified =
    isTopic && (channelMatch || (match.genericTopicChannel && artistInTitle));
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
    const adjusted = all.map((c) => {
      let score = c.score;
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

// 음성 생성은 글자 수에 비례해 오래 걸린다(실측 2026-12-17:
// 330자 멘트 한 번에 약 40초). 한 번의 privileged 요청에는
// 30초 벽시계 예산이 있어, 긴 멘트를 통째로 맡기면 예산 초과로
// 실패하고 멘트 없이 곡만 나간다. 그래서 멘트를 문장 단위
// 조각(각 100자 이하)으로 나눠 병렬로 만들고 mp3 프레임을
// 이어 붙인다. 조각이 그래도 실패하면 반으로 쪼개 다시 시도한다.
const SPEECH_CHUNK_MAX = 100;

function splitSpeechChunks(text: string): string[] {
  const sentences = text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const pieces: string[] = [];
  for (const sentence of sentences.length ? sentences : [text]) {
    if (sentence.length <= SPEECH_CHUNK_MAX) {
      pieces.push(sentence);
      continue;
    }
    // 긴 문장은 쉼표·공백 경계에서 100자 이하로 자른다.
    let rest = sentence;
    while (rest.length > SPEECH_CHUNK_MAX) {
      const window = rest.slice(0, SPEECH_CHUNK_MAX + 1);
      let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf(" "));
      if (cut < 30) cut = SPEECH_CHUNK_MAX;
      pieces.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) pieces.push(rest);
  }
  // 짧은 조각은 다음 조각과 합쳐 호출 수를 줄인다.
  const chunks: string[] = [];
  for (const piece of pieces) {
    const last = chunks[chunks.length - 1];
    if (last && last.length + 1 + piece.length <= SPEECH_CHUNK_MAX) {
      chunks[chunks.length - 1] = `${last} ${piece}`;
    } else {
      chunks.push(piece);
    }
  }
  return chunks.filter(Boolean);
}

// 이어 붙일 때 중간 조각의 ID3 태그는 걷어낸다. 프레임만 남아야
// 디코더가 끊기지 않고 한 파일로 읽는다.
function stripMp3Tags(bytes: Uint8Array, isFirst: boolean, isLast: boolean): Uint8Array {
  let start = 0;
  let end = bytes.length;
  if (
    !isFirst &&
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
    start = Math.min(bytes.length, 10 + size);
  }
  if (
    !isLast &&
    bytes.length > 128 &&
    bytes[bytes.length - 128] === 0x54 && // T
    bytes[bytes.length - 127] === 0x41 && // A
    bytes[bytes.length - 126] === 0x47 // G
  ) {
    end = bytes.length - 128;
  }
  return bytes.subarray(start, end);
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
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a, 0);
    joined.set(b, a.length);
    return joined;
  }
}

// 선택한 목소리로 멘트 음성을 만들어 blob에 저장한다. 실패하면
// audioUrl 없이 돌려주고, 클라이언트는 기계소리로 대신 읽지 않고
// 한 번 더 만들어 본 뒤 그래도 안 되면 곡으로 넘어간다.
async function synthesizeMent(
  ctx: Ctx,
  text: string,
  voice: Voice,
): Promise<{ audioBlobKey: string | null; audioUrl: string | null; error: string | null }> {
  try {
    const speech = mentSpeechText(text).slice(0, 900);
    const chunks = splitSpeechChunks(speech);
    if (!chunks.length) throw new Error("읽을 멘트가 없어요");
    // 조각은 병렬로 만들되 한꺼번에 너무 많이 띄우지 않는다.
    const parts: Uint8Array[] = new Array(chunks.length);
    let next = 0;
    const workers = Array.from(
      { length: Math.min(4, chunks.length) },
      async () => {
        while (next < chunks.length) {
          const i = next;
          next += 1;
          const chunk = chunks[i];
          if (!chunk) continue;
          parts[i] = await synthesizeChunk(ctx, chunk, voice, 0);
        }
      },
    );
    await Promise.all(workers);
    const trimmed = parts.map((p, i) =>
      stripMp3Tags(p, i === 0, i === parts.length - 1),
    );
    const total = trimmed.reduce((sum, p) => sum + p.length, 0);
    if (total < 2048) throw new Error("음성 파일이 너무 작아요");
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of trimmed) {
      bytes.set(part, offset);
      offset += part.length;
    }
    const key = `ment/${voice}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.mp3`;
    await ctx.blobs.put(key, bytes, { contentType: "audio/mpeg" });
    return { audioBlobKey: key, audioUrl: await ctx.blobs.getUrl(key), error: null };
  } catch (err) {
    return {
      audioBlobKey: null,
      audioUrl: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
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

function mentionsArtist(
  text: string,
  song: { title: string; artist: string },
): boolean {
  const haystack = normalizeSongPart(text);
  const artist = normalizeSongPart(song.artist);
  return artist.length >= 2 && haystack.includes(artist);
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
  return {
    topic: topic ?? null,
    recentPlayed,
    recentSongs,
    userChat,
    recentTypes,
    lastCorner,
    forbiddenOpenings,
    frequentWords,
    savedSongs: saved.map((s) => `${s.artist} - ${s.title}`),
    tasteNotes: taste.map((t) => t.note).reverse(),
    hasHistory: djRows.length > 0 || recentPlayed.length > 0,
  };
}

type RecentContext = Awaited<ReturnType<typeof recentContext>>;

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
    .select({ id: schema.settings.id })
    .from(schema.settings)
    .where(eq(schema.settings.id, 1));
  if (row) {
    await db
      .update(schema.settings)
      .set(values)
      .where(eq(schema.settings.id, 1));
  } else {
    await db.insert(schema.settings).values({ id: 1, ...values });
  }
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
  // 채팅 답장처럼 곡이 없는 구간은 멘트 뒤 이전 곡으로 돌아간다.
  playSong: z.boolean().default(true),
});

// 전곡 음원 다운로드(전곡 음원 방식). videoId 단위로 blob에 캐시해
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
// 첫 배치 후보가 다 실패하면 뒤늦게 찾은 나머지 후보로 이어서 시도한다.
function resolveAndDownload(
  ctx: Ctx,
  artist: string,
  title: string,
): {
  videosPromise: Promise<{ videoId: string; videoTitle: string }[]>;
  downloadPromise: Promise<SongDownload>;
} {
  let startDownload: (vs: { videoId: string; videoTitle: string }[]) => void =
    () => undefined;
  const firstBatch = new Promise<{ videoId: string; videoTitle: string }[]>(
    (resolve) => {
      startDownload = resolve;
    },
  );
  const videosPromise = resolveYouTube(artist, title, (vs) =>
    startDownload(vs),
  );
  // 첫 배치가 끝내 안 나오면(후보 0개) 전체 결과로라도 풀어 준다.
  void videosPromise
    .then((vs) => startDownload(vs))
    .catch(() => startDownload([]));
  const downloadPromise = (async (): Promise<SongDownload> => {
    const first = await firstBatch;
    const got = await downloadFirstCandidate(ctx, first);
    if (got) return got;
    const all = await videosPromise.catch(() => []);
    const rest = all.filter(
      (v) => !first.some((f) => f.videoId === v.videoId),
    );
    return downloadFirstCandidate(ctx, rest);
  })();
  return { videosPromise, downloadPromise };
}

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
      // 현재/다음 구간 JSON에도 전곡을 붙여, 늦게 합류한 기기가
      // 미리듣기로 떨어지지 않고 같은 전곡을 동기화 재생하게 한다.
      for (let i = 0; i < 6; i++) {
        const [brow] = await db.select().from(schema.broadcastState);
        if (!brow) break;
        const patch = (json: string | null): string | null => {
          if (!json) return json;
          try {
            const seg = JSON.parse(json) as Record<string, unknown>;
            if (seg.videoId !== got.videoId && seg.songAudioBlobKey) return json;
            if (seg.videoId !== got.videoId) return json;
            seg.songAudioBlobKey = got.blobKey;
            seg.songAudioUrl = got.url;
            seg.songDownloadFailed = false;
            return JSON.stringify(seg);
          } catch {
            return json;
          }
        };
        const currentSegmentJson = patch(brow.currentSegmentJson);
        const pendingSegmentJson = patch(brow.pendingSegmentJson);
        if (
          currentSegmentJson === brow.currentSegmentJson &&
          pendingSegmentJson === brow.pendingSegmentJson
        ) {
          break;
        }
        const [updated] = await db
          .update(schema.broadcastState)
          .set({
            currentSegmentJson,
            pendingSegmentJson,
            version: brow.version + 1,
            updatedAt: Date.now(),
          })
          .where(
            and(
              eq(schema.broadcastState.id, 1),
              eq(schema.broadcastState.version, brow.version),
            ),
          )
          .returning();
        if (updated) break;
      }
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
// 실제로 재생이 확정되면(revealSegment) 캐시에서 지우고, 최근
// 재생 목록에 이미 있는 곡이면 버려 같은 곡이 반복되지 않는다.
type PreparedSegment = {
  segment: z.infer<typeof segmentSchema>;
  downloadPromise: Promise<SongDownload>;
};
const preparedSegmentCache = new Map<
  string,
  { prepared: PreparedSegment; at: number }
>();
const segmentGenerationInFlight = new Map<
  string,
  Promise<PreparedSegment>
>();
const PREPARED_SEGMENT_TTL_MS = 15 * 60_000;

function preparedSegmentKey(args: {
  deviceId: string;
  genre?: string;
  voice?: string;
  mentLength?: string;
  topic?: string | null;
}): string {
  return [
    args.deviceId,
    args.genre ?? "mix",
    args.voice ?? "",
    args.mentLength ?? "normal",
    args.topic ?? "",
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
  },
): Promise<{
  segment: z.infer<typeof segmentSchema>;
  downloadPromise: Promise<SongDownload>;
}> {
  const segmentStartedAt = Date.now();
  const rc = await recentContext(ctx, args.deviceId, args.topic);
  const hour = args.hour ?? new Date().getHours();
  const corner = cornerForHour(hour);
  const segType = chooseSegmentType(rc, corner.label);
  const length = args.mentLength ?? "normal";
  const genre = args.genre ?? "mix";
  const contextLines = [
    `시간대 코너: 「${corner.label}」 — ${corner.guide} (시각 자체는 말하지 않는다)`,
    `이번 구간 타입: ${SEGMENT_TYPES[segType].label}. ${SEGMENT_TYPES[segType].guide}`,
    `멘트 길이: ${MENT_LENGTH_GUIDE[length]}`,
    rc.topic
      ? `★ 현재 방송 주제(청취자가 잡아준 방향): "${rc.topic}". 청취자가 바꾸거나 해제할 때까지 모든 곡은 반드시 이 주제 안에서 골라라. 장르 지시·시간대 코너·취향 메모리·최근 청취자 말과 충돌하면 주제가 우선이다. 주제에서 벗어난 곡은 고르지 마라. 같은 곡 반복은 피하되 주제 안에서는 폭넓게 골라라. 멘트에서 주제를 매번 선언하지는 말고 가끔 자연스럽게 이어가라.${
          /히스토리|역사|연대기|디스코그래피/.test(rc.topic)
            ? " 이 주제는 가수 히스토리를 따라가는 방송이다. 그 가수의 곡만 고르고, 데뷔 초기부터 최근까지 시대 흐름이 이어지게 순서를 잡아라. 멘트에서는 그 시기 이야기로 곡을 소개해라."
            : ""
        }`
      : "",
    rc.recentPlayed.length
      ? recentPlayedPrompt(rc)
      : "아직 튼 곡이 없다. 방송 오프닝으로 시작해라.",
    args.avoidSongs?.length
      ? `지금 재생 중이거나 준비 중인 곡(겹치지 마라): ${args.avoidSongs.join(" / ")}`
      : "",
    rc.userChat.length
      ? `청취자가 최근에 한 말:
${rc.userChat.map((t) => `- ${t}`).join("\n")}`
      : "",
    rc.tasteNotes.length
      ? `청취자 취향 메모리(선곡에 가끔 반영하되 매번 언급하지 마라): ${rc.tasteNotes.join(" / ")}`
      : "",
    rc.savedSongs.length
      ? `청취자가 저장한 곡(취향 참고): ${rc.savedSongs.join(" / ")}`
      : "",
    rc.topic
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
  const pickOnce = () =>
    ctx.inference.complete(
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
        }),
        timeout_secs: 30,
      },
    );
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
    const explicitHint = !!args.hint && mentionsSongTitle(args.hint, candidate);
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
  const problems = mentViolations(ment, { length, forbiddenOpenings: rc.forbiddenOpenings });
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
  // 전곡 다운로드는 위에서 이미 시작됐다. 구간 반환을 오래 붙잡지
  // 않으려고 대기 상한만 둔다. 제한 안에 못 끝나면 클라이언트가
  // 구간을 받는 즉시 같은 다운로드를 이어서 기다린다(공유).
  const waitMs = args.downloadWaitMs ?? 0;
  const [preview, audio, downloaded] = await Promise.all([
    previewPromise,
    args.voice
      ? synthesizeMent(ctx, ment, args.voice)
      : Promise.resolve({ audioBlobKey: null, audioUrl: null, error: null }),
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
    audioBlobKey: audio.audioBlobKey,
    audioUrl: audio.audioUrl,
    voice: args.voice ?? null,
    voiceError: audio.error,
    previewUrl: preview?.previewUrl ?? null,
    artworkUrl: preview?.artworkUrl ?? null,
    songAudioBlobKey: downloaded?.blobKey ?? null,
    songAudioUrl: downloaded?.url ?? null,
    songDownloadFailed: downloadSettled && downloadFailed && !downloaded,
    segmentType: segType,
    corner: corner.label,
    genre,
    playSong: true,
  };
  return { segment, downloadPromise };
}

function newSegmentKey(): string {
  return `seg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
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
        audioBlobKey: seg.audioBlobKey,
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
    }
    ctx.invalidateQueries();
    return toMessage(ctx, row);
  } catch (err) {
    // 두 기기가 같은 구간을 같은 순간 공개하면 unique 키가 한쪽만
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


// ---------- 멀티기기 싱크: 존재 기록 + 발사 시각 예고 ----------
// 먼저 듣고 있는 기기(호스트)가 현재 멘트/곡·발사 시각·준비된 다음
// 멘트를 서버 한 행에 예고하고 하트비트로 갱신한다. 다른 기기는
// 그 기록을 폴링해 상단 싱크 버튼을 띄우고, 누르면 발사 시각 기준
// 위치로 점프하거나 약속 시각에 발사해 같이 듣는다. 예전 강제
// 동기화와 달리 호스트가 아닌 기기의 독립 재생은 전혀 막지 않고,
// 호스트 예고가 끊기면(종료·앱 닫힘) 싱크 버튼만 사라진다.
type SegmentPayload = z.infer<typeof segmentSchema>;
// 직접 튼 곡처럼 멘트 없는 구간도 예고할 수 있게 ment 빈 문자열 허용.
const syncSegmentSchema = segmentSchema.extend({ ment: z.string().max(4000) });
type SyncSegmentPayload = z.infer<typeof syncSegmentSchema>;
// 호스트 하트비트가 이만큼 끊기면 다른 기기가 호스트 자리를
// 이어받을 수 있다. 화면이 꺼진 호스트는 타이머가 늦어질 수
// 있어 넉넉히 잡는다. 명시적 종료는 syncAnnounce(idle)로 즉시
// 반영된다.
const SYNC_HOST_STALE_MS = 90_000;
// 하트비트가 끊겨도 예고된 타임라인(곡/멘트+곡)이 아직 끝나지
// 않았으면 호스트가 화면 꺼진 채 재생 중일 수 있다. 그 구간
// 동안은 싱크 버튼을 계속 보여준다. 앱을 껐다 다시 들어왔을 때
// 호스트 하트비트만 늦어 버튼이 사라지는 일을 막는다. 단,
// 하트비트 끊긴 지 이만큼 지나면 유령 기록으로 보고 접는다.
const SYNC_HOST_TIMELINE_MAX_AGE_MS = 15 * 60_000;
// 함께 듣는 기기 수 집계 기준. 폴링은 2초 간격이다.
const SYNC_CLIENT_FRESH_MS = 15_000;

function parseSyncSegment(json: string | null): SyncSegmentPayload | null {
  if (!json) return null;
  try {
    const parsed = syncSegmentSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
async function refreshSegmentUrls(
  ctx: Ctx,
  segment: SegmentPayload | null,
): Promise<SegmentPayload | null> {
  if (!segment) return null;
  const out = { ...segment };
  // 옛 예고 구간에 비공식 영상이 실려 있으면 싱크 기기가 그걸
  // 재생하지 않게 영상과 전곡을 비운다(미리듣기만 남는다).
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
  }
  // 싱크 예고 구간도 영상 ID 기준 음원을 먼저 맞춘다. 예고에
  // 다른 곡 음원이 실려 있으면 싱크 기기가 그 곡을 재생한다.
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

// 요청한 곡과 후보가 같은 곡인지 점수화한다. 제목 표기가
// "Through the Night (밤편지)"처럼 병기된 경우 원문 포함으로도 본다.
function scoreLrclibTrack(
  track: LrclibTrack,
  title: string,
  artist: string,
  durationSec: number | null,
): number {
  const trackTitle = track.trackName ?? "";
  const trackArtist = track.artistName ?? "";
  const titleNorm = normalizeSongPart(title);
  const artistNorm = normalizeSongPart(artist);
  const trackTitleNorm = normalizeSongPart(trackTitle);
  const trackArtistNorm = normalizeSongPart(trackArtist);
  let score = 0;
  if (titleNorm && trackTitleNorm === titleNorm) score += 50;
  else if (
    titleNorm &&
    trackTitleNorm &&
    (trackTitleNorm.includes(titleNorm) || titleNorm.includes(trackTitleNorm))
  )
    score += 30;
  else if (title && trackTitle.includes(title)) score += 30;
  else return -1;
  if (artistNorm && trackArtistNorm === artistNorm) score += 40;
  else if (
    artistNorm &&
    trackArtistNorm &&
    (trackArtistNorm.includes(artistNorm) || artistNorm.includes(trackArtistNorm))
  )
    score += 25;
  else if (artist && trackArtist.includes(artist)) score += 25;
  if (track.syncedLyrics) score += 8;
  if (track.plainLyrics) score += 4;
  // 한국어 원본 가사가 있으면 로마자·영역본보다 먼저 고른다.
  // 번역 과정을 거치지 않아 바로 뜨고 원문 그대로 보인다.
  if (track.plainLyrics && isMostlyKorean(track.plainLyrics)) score += 12;
  if (
    durationSec &&
    typeof track.duration === "number" &&
    track.duration > 0
  ) {
    const diff = Math.abs(track.duration - durationSec);
    if (diff <= 3) score += 10;
    else if (diff <= 10) score += 5;
    else if (diff > 45) score -= 15;
  }
  return score;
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
  const unique = [...new Set(lines.map((l) => l.text).filter((t) => t !== ""))];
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
      translation:
        line.text === "" ? null : (map.get(line.text) ?? line.text),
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
  const cached = lyricsCache.get(cacheKey);
  if (cached) return cached;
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
      if (!staleTranslatedOnly) {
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
        lyricsCache.set(cacheKey, result);
        return result;
      }
    }
  } catch {
    // 캐시를 못 읽어도 조회는 계속한다.
  }
  const saveCache = async (result: LyricsResult) => {
    // 번역 전 원문은 최종 캐시로 남기지 않는다. 다음 번역 요청이
    // 원문을 최종본으로 착각해 번역을 건너뛰면 안 된다.
    if (result.needsTranslation) return;
    lyricsCache.set(cacheKey, result);
    if (!result.found && !result.instrumental) return;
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

  // 제목·가수 검색과 합친 검색어를 동시에 던져 기다림을 줄인다.
  const [byTrack, byQuery] = await Promise.all([
    fetchLrclib({ track_name: title, artist_name: artist }).catch(
      () => [] as LrclibTrack[],
    ),
    fetchLrclib({ q: `${artist} ${title}` }).catch(() => [] as LrclibTrack[]),
  ]);
  const tracks = [...byTrack, ...byQuery];
  const bestRef: { current: { track: LrclibTrack; score: number } | null } = {
    current: null,
  };
  const consider = (list: LrclibTrack[]) => {
    for (const track of list) {
      const score = scoreLrclibTrack(track, title, artist, durationSec);
      if (score < 0) continue;
      if (!bestRef.current || score > bestRef.current.score) {
        bestRef.current = { track, score };
      }
    }
  };
  consider(tracks);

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
  if (!bestRef.current || bestRef.current.score < 55) {
    await saveCache(empty);
    return empty;
  }
  const track = bestRef.current.track;
  if (track.instrumental && !track.plainLyrics && !track.syncedLyrics) {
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
    await saveCache(empty);
    return empty;
  }

  let translated = false;
  let needsTranslation = false;
  const joined = lines.map((line) => line.text).join("\n");
  if (!isMostlyKorean(joined)) {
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
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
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
        recentPlayed: (await loadRecentPlayed(ctx)).map((s) => ({
          id: s.id,
          title: s.title,
          artist: s.artist,
          videoId: s.videoId,
          playedAt: s.playedAt.toISOString(),
        })),
      };
    },
  }),

  checkOfficialSong: defineAction({
    description:
      "가수와 곡 제목으로 공식 음원 후보(제목·채널·길이·점수)를 확인한다. 가수 증거(본인 채널·제목 속 가수 표기·Topic 채널명, 빅뱅=BIGBANG 같은 한글/영문 별칭 포함)와 핵심 제목 정확 일치를 둘 다 요구해 같은 제목의 딴 가수 곡과 제목 부분 포함('사랑' 검색의 '사랑이 잘')을 제외한다. Topic 길이와 ±3초 이내인 정식 발매 음원(Topic·Official Audio)이 먼저 오고, 배경음악·반주·번역 버전 같은 비공식 영상과 '@ 프로그램명' 같은 방송/행사 영상은 정식 음원이 있으면 후보에 들어가지 않는다.",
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
      "곡 가사를 LRCLIB에서 찾아 돌려준다. 한국어 가사는 그대로, 외국어 가사는 원문 줄마다 바로 아래 붙일 한국어 번역을 함께 준다. 화면 표시 전용이라 멘트 음성으로 읽지 않는다.",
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
      try {
        const result = await ctx.executePrivileged(
          voiceContracts.synthesizeVoice,
          {
            text: "안녕하세요, 새벽 DJ 뮤즈예요. 이 목소리로 멘트를 들려드릴게요. 오늘도 천천히, 좋은 곡과 함께해요.",
            voice: args.voice,
          },
        );
        if (!result.ok || !result.audioBase64) {
          return { audioUrl: null, error: result.error ?? "음성 생성 실패" };
        }
        const bytes = Uint8Array.from(atob(result.audioBase64), (c) =>
          c.charCodeAt(0),
        );
        await ctx.blobs.put(key, bytes, { contentType: "audio/mpeg" });
        return { audioUrl: await ctx.blobs.getUrl(key), error: null };
      } catch (err) {
        return {
          audioUrl: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  }),

  synthesizeMentAudio: defineAction({
    description:
      "멘트 음성이 없을 때 그 자리에서 다시 만든다. messageId를 주면 만든 음성을 그 기록에 붙여 다음에도 바로 들을 수 있게 한다.",
    request: z.object({
      text: z.string().trim().min(1).max(1200),
      voice: voiceEnum,
      messageId: z.number().int().positive().optional(),
    }),
    response: z.object({
      audioUrl: z.string().nullable(),
      error: z.string().nullable(),
    }),
    privileged: [voiceContracts.synthesizeVoice],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.messageId) {
        const [row] = await db
          .select()
          .from(schema.messages)
          .where(eq(schema.messages.id, args.messageId));
        if (row?.audioBlobKey) {
          return {
            audioUrl: await ctx.blobs.getUrl(row.audioBlobKey),
            error: null,
          };
        }
      }
      const made = await synthesizeMent(ctx, args.text, args.voice);
      if (!made.audioUrl || !made.audioBlobKey) {
        return { audioUrl: null, error: made.error ?? "음성 생성 실패" };
      }
      if (args.messageId) {
        await db
          .update(schema.messages)
          .set({ audioBlobKey: made.audioBlobKey, voice: args.voice })
          .where(eq(schema.messages.id, args.messageId))
          .catch(() => undefined);
        ctx.invalidateQueries();
      }
      return { audioUrl: made.audioUrl, error: null };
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
      // 힌트 없는 연속 재생 구간은 완성 캐시·진행 중 생성을 공유한다.
      // 프리페치가 결과 확인 시간을 넘겨 화면에서 오류로 끝났어도
      // 완성 구간이 남아 있어, 곡 종료 뒤 재확인이 곧바로 이어진다.
      const cacheKey = args.hint
        ? null
        : preparedSegmentKey({
            deviceId: args.instanceId,
            genre: args.genre,
            voice: args.voice,
            mentLength: args.mentLength,
            topic,
          });
      let prepared: PreparedSegment | null = null;
      if (cacheKey) {
        const cached = preparedSegmentCache.get(cacheKey);
        if (cached && Date.now() - cached.at < PREPARED_SEGMENT_TTL_MS) {
          const seg = cached.prepared.segment;
          const avoidEntries = (args.avoidSongs ?? []).map(parseSongLabel);
          const recentPlayed = await loadRecentPlayed(ctx);
          const stale =
            !!findDuplicateSong(
              { title: seg.songTitle, artist: seg.songArtist },
              avoidEntries,
            ) ||
            !!findDuplicateSong(
              { title: seg.songTitle, artist: seg.songArtist },
              recentPlayed,
            );
          if (stale) {
            preparedSegmentCache.delete(cacheKey);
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
      }
      if (!prepared) {
        const running = cacheKey
          ? segmentGenerationInFlight.get(cacheKey)
          : undefined;
        if (running) {
          prepared = await running;
        } else {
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
            // 전곡 다운로드는 클라이언트 준비와 같은 다운로드를
            // 공유하므로 구간 반환을 오래 붙잡지 않는다.
            downloadWaitMs: args.prefetch ? 8000 : 0,
          });
          if (cacheKey) {
            segmentGenerationInFlight.set(cacheKey, generation);
            void generation
              .then((done) => {
                preparedSegmentCache.set(cacheKey, {
                  prepared: done,
                  at: Date.now(),
                });
              })
              .catch(() => undefined)
              .finally(() => {
                if (segmentGenerationInFlight.get(cacheKey) === generation) {
                  segmentGenerationInFlight.delete(cacheKey);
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
      forgetPreparedSegment(segment.segmentKey);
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
      // 재생이 확정된 구간은 준비 캐시에서 지운다. 안 지우면
      // 다음 재확인이 같은 멘트·곡을 다시 돌려줄 수 있다.
      forgetPreparedSegment(segment.segmentKey);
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
      "청취자 채팅을 받아 DJ가 답한다. 신청곡이면 곡까지 골라 함께 돌려주고, 취향이 드러나면 취향 메모리에 쌓는다.",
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
    }),
    response: z.object({
      status: z.enum(["ready", "already"]),
      userMessage: messageSchema,
      djMessage: messageSchema,
      segment: segmentSchema.nullable(),
      playSong: z.boolean(),
      altVideoIds: z.array(z.string()),
      voiceError: z.string().nullable(),
      songDownloadFailed: z.boolean(),
      topic: z.string().nullable(),
    }),
    privileged: [voiceContracts.synthesizeVoice, voiceContracts.downloadSong],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();

      // 같은 requestId 재시도는 사용자 메시지와 DJ 답장을 다시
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
            const [djRow] = await db
              .select()
              .from(schema.messages)
              .where(eq(schema.messages.id, req.djMessageId));
            if (djRow) {
              const segment: SegmentPayload = {
                segmentKey: djRow.segmentKey ?? "",
                ment: djRow.text,
                songTitle: djRow.songTitle ?? "",
                songArtist: djRow.songArtist ?? "",
                videoId: djRow.videoId,
                videoTitle: djRow.videoTitle,
                altVideoIds: [],
                audioBlobKey: djRow.audioBlobKey,
                audioUrl: null,
                voice: djRow.voice,
                voiceError: null,
                previewUrl: djRow.previewUrl,
                artworkUrl: djRow.artworkUrl,
                songAudioBlobKey: djRow.songAudioBlobKey,
                songAudioUrl: null,
                songDownloadFailed: false,
                segmentType: djRow.segmentType,
                corner: djRow.corner,
                genre: djRow.genre,
                playSong: !!djRow.songTitle,
              };
              return {
                status: "already" as const,
                userMessage: await toMessage(ctx, existingUser),
                djMessage: await toMessage(ctx, djRow),
                segment: await refreshSegmentUrls(ctx, segment),
                playSong: !!djRow.songTitle,
                altVideoIds: [],
                voiceError: null,
                songDownloadFailed: false,
                topic: args.topic ?? (await loadCriteria(ctx)).topic,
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
          throw new Error("DJ 답장을 아직 처리 중이에요. 잠시 후 다시 확인해 주세요.");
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
      ctx.invalidateQueries();

      try {
        return await (async () => {

      // 기기 쪽 주제가 비어 있으면(앱 재시작 등) 서버에 저장된
      // 마지막 선곡 기준을 이어받는다.
      const storedCriteria = await loadCriteria(ctx);
      const incomingTopic = args.topic ?? storedCriteria.topic;
      const rc = await recentContext(ctx, args.instanceId, incomingTopic);
      const corner = cornerForHour(args.hour ?? new Date().getHours());
      const rejectedSongs: string[] = [];
      const askChat = () =>
        ctx.inference.complete(
        [
          `시간대 코너: 「${corner.label}」 (시각 자체는 말하지 않는다)`,
          `멘트 길이: ${MENT_LENGTH_GUIDE[args.mentLength]}`,
          recentPlayedPrompt(rc),
          rejectedSongs.length
            ? `방금 고른 곡(${rejectedSongs.join(" / ")})은 최근 50곡 안에 있어 버렸다. 청취자가 그 곡을 직접 신청한 게 아니면 최근 목록과 겹치지 않는 다른 곡으로 답해라.`
            : "",
          rc.tasteNotes.length
            ? `청취자 취향 메모리: ${rc.tasteNotes.join(" / ")}`
            : "",
          rc.topic
            ? `현재 방송 주제(청취자가 잡아준 방향, 해제 전까지 유지 중): "${rc.topic}". 곡을 고른다면 반드시 이 주제 안에서 골라라.`
            : "현재 방송 주제: 없음.",
          `현재 장르 지시(신청곡이 없을 때만 따른다): ${GENRE_GUIDE[args.genre]}`,
          `금지어(절대 쓰지 마라): ${BANNED_WORDS.join(", ")}`,
          rc.frequentWords.length
            ? `최근 멘트에서 자주 쓴 단어(이번엔 쓰지 마라): ${rc.frequentWords.join(", ")}`
            : "",
          `청취자가 방금 보낸 메시지: "${args.text}"`,
          "DJ로서 답해라. 신청곡이거나 곡을 틀어달라는 뜻이면 playSong=true로 하고 그 곡(또는 어울리는 곡)을 골라 멘트에 소개까지 넣어라. 그냥 대화면 playSong=false, 곡 필드는 빈 문자열로 둬라.",
          "explicitSongRequest: 청취자가 지금 고른 바로 그 곡을 제목으로 직접 찍어 신청했으면 true다. 가수 이름만 말했거나 분위기·장르·시대 같은 방향만 제시했으면 false다. false인 경우 최근 재생 목록의 곡은 고르지 마라.",
          "청취자 메시지에서 앞으로 선곡에 쓸 취향(좋아하는 가수·장르·분위기, 싫어하는 것, 자주 듣는 상황)이 드러나면 tasteNote에 한 줄로 적어라. 없으면 빈 문자열. 이미 취향 메모리에 있는 내용이면 빈 문자열.",
          "방송 주제 판단: 청취자가 테마·분위기·장르·시대·가수군 같은 방향을 제시하면(예: '비 오는 날 재즈로 쭉 가자', '90년대 발라드 위주로', '오늘은 시티팝 테마로', '잔잔한 노래들로 틀어줘') 앞으로 계속 이어갈 주제로 보고 topicDirective에 그 주제를 짧은 한 구로 적어라(예: '비 오는 날 듣는 재즈'). 가수 히스토리·역사를 따라 틀어달라는 요청(예: '빅뱅 히스토리와 함께 플레이', '아이유 역사 짚으면서 틀어줘')도 단곡 신청이 아니라 계속 이어갈 주제다. topicDirective에 '빅뱅 히스토리'처럼 적고, 그 가수의 곡을 시대 흐름 순으로 틀어라. 단, 곡명·가수를 찍은 단곡 신청이나 '하나만/한 곡만/이번만'이라고 명시한 경우는 주제가 아니니 빈 문자열로 둬라.",
          "주제를 새로 잡았으면 playSong=true로 그 주제에 맞는 곡을 바로 틀고, 멘트에서 이 방향으로 계속 가겠다고 한 번만 자연스럽게 알려라. 멘트에서 계속 이어가겠다고 말했으면 topicDirective를 절대 비우지 마라. 주제는 tasteNote에 중복해서 적지 마라.",
          "'주제 해제', '원래대로', '아무거나 틀어', '방향 풀어줘'처럼 주제를 풀라는 뜻이면 clearTopic=true로 하고 topicDirective는 빈 문자열로 둬라. 곡까지 틀어달라는 뜻이면 playSong=true로 자유롭게 골라라.",
        ]
          .filter(Boolean)
          .join("\n\n"),
        {
          system: DJ_PERSONA,
          schema: z.object({
            ment: z.string().describe("DJ 답장 멘트"),
            playSong: z.boolean().describe("곡을 이어서 틀어야 하면 true"),
            songTitle: z.string().describe("틀 곡 제목, 없으면 빈 문자열"),
            songArtist: z.string().describe("가수 이름, 없으면 빈 문자열"),
            explicitSongRequest: z
              .boolean()
              .describe("청취자가 이 곡을 제목으로 직접 찍어 신청했으면 true, 가수·방향만 제시했으면 false"),
            tasteNote: z.string().describe("새로 알게 된 청취자 취향 한 줄, 없으면 빈 문자열"),
            topicDirective: z
              .string()
              .describe("청취자가 잡아준 방송 주제 한 구, 없으면 빈 문자열"),
            clearTopic: z.boolean().describe("방송 주제를 해제하라는 뜻이면 true"),
          }),
          timeout_secs: 40,
        },
        );
      let reply = await askChat();
      // 최근 50곡 중복 검사. 청취자가 곡 제목을 찍어 신청했거나
      // 다시 틀어달라고 한 경우만 같은 곡을 허용한다. 가수 이름만
      // 언급한 방향 제시는 예외가 아니다(제목 표기가 한글 음차라
      // 문자열로 못 잡는 신청은 모델의 explicitSongRequest와
      // 가수 언급이 함께 있을 때만 인정한다).
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!reply.playSong || !reply.songTitle.trim()) break;
        const candidate = { title: reply.songTitle, artist: reply.songArtist };
        if (!findDuplicateSong(candidate, rc.recentPlayed)) break;
        const explicitRequest =
          mentionsSongTitle(args.text, candidate) ||
          (reply.explicitSongRequest && mentionsArtist(args.text, candidate)) ||
          /다시|한\s*번\s*더|또\s*(틀|들려|재생)/.test(args.text);
        if (explicitRequest) break;
        // 마지막 재선곡까지 검사한다. 그래도 겹치면 같은 곡을
        // 트는 대신 실패로 돌려 다시 말하게 한다.
        if (attempt === 3) {
          throw new Error(
            "최근 50곡과 겹치지 않는 곡을 고르지 못했어요. 다시 한 번 말씀해 주세요.",
          );
        }
        rejectedSongs.push(`${reply.songArtist} - ${reply.songTitle}`);
        reply = await askChat();
      }

      // 방송 주제 저장: 새로 잡으면 교체, 해제하면 비운다. 이후 모든
      // 구간(프리페치 포함)이 이 주제를 최우선으로 따른다. 모델이
      // 지시를 비워도 명백한 방향 요청은 서버가 주제로 확정하고,
      // 결과 기준을 서버에 저장해 앱을 다시 열어도 유지되게 한다.
      let topic = rc.topic;
      const directive = reply.topicDirective.trim().slice(0, 120);
      if (directive) {
        topic = directive;
      } else if (reply.clearTopic) {
        topic = null;
      } else {
        const fallback = deriveTopicFallback(args.text, reply.ment);
        if (fallback) topic = fallback;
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
        await db.insert(schema.tasteNotes).values({ note: tasteNote, source: "chat" });
        ctx.invalidateQueries();
      }

      // 곡이 정해졌으면 영상 해결·미리듣기·전곡 다운로드를 멘트
      // 재작성과 병렬로 지금 시작한다. 예전에는 채팅 경로에서 서버가
      // 다운로드를 아예 시작하지 않아, 클라이언트가 답장을 받은 뒤
      // 멘트 시작 시점에야 호출이 나갔다.
      const wantSong = reply.playSong && !!reply.songTitle.trim();
      // 첫 후보가 나오는 즉시 전곡 다운로드를 시작한다. 전체 후보
      // 조회를 기다리면 신청곡 첫 재생이 미리듣기로 떨어지기 쉽다.
      const { videosPromise, downloadPromise } = wantSong
        ? resolveAndDownload(ctx, reply.songArtist, reply.songTitle)
        : {
            videosPromise: Promise.resolve(
              [] as { videoId: string; videoTitle: string }[],
            ),
            downloadPromise: Promise.resolve<SongDownload>(null),
          };
      const previewPromise = wantSong
        ? resolvePreview(reply.songArtist, reply.songTitle)
        : Promise.resolve(null);
      // 공식 후보 확인이 끝나야 멘트를 확정할 수 있다. 후보가 전부
      // 비공식이면 배경음악·반주로 대신 틀지 않고, 멘트에서 그
      // 곡을 건너뛴다고 알린 뒤 이전 곡으로 돌아간다. 전곡
      // 다운로드는 첫 공식 후보가 나오는 즉시 이미 시작됐다.
      const [videos, preview] = await Promise.all([
        videosPromise,
        previewPromise,
      ]);
      const first = videos[0];
      const rest = videos.filter((v) => v.videoId !== first?.videoId);
      const songPlayable = wantSong && (!!first || !!preview);

      // 반복 차단 검사 후 필요하면 멘트만 다시 쓴다.
      let ment = reply.ment;
      const problems = mentViolations(ment, {
        length: args.mentLength,
        forbiddenOpenings: rc.forbiddenOpenings,
      });
      if (problems.length > 0) {
        try {
          const rewritten = await ctx.inference.complete(
            `청취자 메시지: "${args.text}"\n방금 쓴 답장: "${ment}"\n문제: ${problems.join(", ")}. 금지어: ${BANNED_WORDS.join(", ")}. 문제를 고쳐 답장만 다시 써라. 곡 소개가 있었다면 유지해라.`,
            {
              system: DJ_PERSONA,
              schema: z.object({ ment: z.string().describe("고쳐 쓴 DJ 답장") }),
              timeout_secs: 30,
            },
          );
          if (rewritten.ment.trim()) ment = rewritten.ment;
        } catch {
          // 재작성 실패 시 원래 답장을 쓴다.
        }
      }

      if (wantSong && !songPlayable) {
        ment = `${ment.trim()} 다만 공식 음원을 찾지 못해서 이 곡은 건너뛸게요.`;
      }
      const audio = args.voice
        ? await synthesizeMent(ctx, ment, args.voice)
        : { audioBlobKey: null, audioUrl: null, error: null };
      const segment: SegmentPayload = {
        segmentKey: newSegmentKey(),
        ment,
        // 건너뛴 곡은 기록·최근 재생 목록에 남기지 않는다.
        songTitle: songPlayable ? reply.songTitle : "",
        songArtist: songPlayable ? reply.songArtist : "",
        videoId: first?.videoId ?? null,
        videoTitle: first?.videoTitle ?? null,
        altVideoIds: rest.map((v) => v.videoId),
        audioBlobKey: audio.audioBlobKey,
        audioUrl: audio.audioUrl,
        voice: args.voice ?? null,
        voiceError: audio.error,
        previewUrl: preview?.previewUrl ?? null,
        artworkUrl: preview?.artworkUrl ?? null,
        songAudioBlobKey: null,
        songAudioUrl: null,
        songDownloadFailed: false,
        segmentType: songPlayable ? "request" : "chat",
        corner: corner.label,
        genre: args.genre,
        playSong: songPlayable,
      };
      const djMessage = await insertDj(ctx, segment, args.instanceId);
      await db
        .update(schema.chatRequests)
        .set({
          status: "done",
          djMessageId: djMessage.id,
          updatedAt: Date.now(),
        })
        .where(eq(schema.chatRequests.requestId, args.requestId));
      // 다운로드 완료 시 기록에 전곡을 붙여, 나중에 다시 틀 때
      // 미리듣기부터 나가지 않게 한다.
      if (songPlayable && first) {
        attachSongAudioLater(ctx, djMessage.id, downloadPromise);
      }
      return {
        status: "ready" as const,
        userMessage: await toMessage(ctx, userRow),
        djMessage,
        segment,
        playSong: segment.playSong,
        altVideoIds: rest.map((v) => v.videoId),
        voiceError: audio.error,
        songDownloadFailed: false,
        topic,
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
      const db = ctx.db<typeof schema>();
      await db.delete(schema.tasteNotes).where(eq(schema.tasteNotes.id, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleSaveSong: defineAction({
    description: "곡을 저장 목록에 넣거나 뺀다.",
    request: z.object({
      title: z.string().trim().min(1).max(200),
      artist: z.string().trim().max(200),
      videoId: z.string().trim().min(1).max(30),
    }),
    response: z.object({ saved: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select()
        .from(schema.savedSongs)
        .where(eq(schema.savedSongs.videoId, args.videoId));
      if (existing.length > 0) {
        await db
          .delete(schema.savedSongs)
          .where(eq(schema.savedSongs.videoId, args.videoId));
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

  // 호스트 기기가 지금 방송 상태와 발사 시각을 예고한다. 멘트/곡을
  // 틀기 직전에 발사 시각(phaseStartedAt, 서버 epoch ms)을 먼저
  // 기록하고, 재생 중에는 하트비트로 같은 스냅샷을 갱신한다.
  // 다른 기기가 이미 호스트면 예고는 거절되고 그 기기는 독립
  // 재생을 계속한다(호스트가 끝나면 다음 하트비트가 이어받는다).
  syncAnnounce: defineAction({
    description:
      "재생 중인 기기가 현재 멘트/곡과 발사 시각을 서버에 예고해 다른 기기가 싱크 재생할 수 있게 한다.",
    request: z.object({
      deviceId: z.string().min(1).max(80),
      label: z.string().min(1).max(30),
      // 예고 순서. 네트워크에서 뒤바뀐 옛 스냅샷이 최신 상태를
      // 덮지 않게 한다.
      seq: z.number().int().min(0),
      status: z.enum(["idle", "live", "paused"]),
      phase: z.enum(["idle", "ment", "song", "waiting"]),
      segment: syncSegmentSchema.nullable().optional(),
      pendingSegment: syncSegmentSchema.nullable().optional(),
      phaseStartedAt: z.number().int().nullable().optional(),
      pendingStartsAt: z.number().int().nullable().optional(),
      durationMs: z.number().int().min(0).nullable().optional(),
      pausedPositionMs: z.number().int().min(0).nullable().optional(),
    }),
    response: z.object({
      accepted: z.boolean(),
      isHost: z.boolean(),
      serverNow: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [row] = await db
        .select()
        .from(schema.broadcastState)
        .where(eq(schema.broadcastState.id, 1));
      const hostFresh =
        !!row &&
        row.status !== "idle" &&
        !!row.leaderId &&
        row.leaderSeenAt !== null &&
        now - row.leaderSeenAt < SYNC_HOST_STALE_MS;
      if (args.status === "idle") {
        // 종료 예고는 호스트 본인 것만 반영한다. 독립 재생하던
        // 다른 기기의 종료가 호스트 방송을 지우면 안 된다.
        if (row && row.leaderId === args.deviceId) {
          await db
            .update(schema.broadcastState)
            .set({
              status: "idle",
              phase: "idle",
              // leaderId와 seq를 남겨 둔다. 종료보다 먼저 보낸
              // 예고가 뒤늦게 도착해 방송을 되살리지 않게 막는다.
              leaderLabel: null,
              leaderSeenAt: now,
              playbackRevision: Math.max(row.playbackRevision, args.seq),
              currentSegmentJson: null,
              phaseStartedAt: null,
              pausedPositionMs: null,
              durationMs: null,
              pendingSegmentJson: null,
              pendingStartsAt: null,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(eq(schema.broadcastState.id, 1));
        }
        return { accepted: true, isHost: false, serverNow: Date.now() };
      }
      if (hostFresh && row.leaderId !== args.deviceId) {
        return { accepted: false, isHost: false, serverNow: Date.now() };
      }
      const sameHost = !!row && row.leaderId === args.deviceId && hostFresh;
      if (
        row &&
        row.leaderId === args.deviceId &&
        args.seq < row.playbackRevision
      ) {
        // 종료(idle) 뒤에 도착한 옛 예고도 여기서 걸린다.
        if (!sameHost) {
          return { accepted: false, isHost: false, serverNow: Date.now() };
        }
        // 뒤늦게 도착한 옛 스냅샷. 존재 하트비트만 갱신한다.
        await db
          .update(schema.broadcastState)
          .set({ leaderSeenAt: now, updatedAt: now })
          .where(eq(schema.broadcastState.id, 1));
        return { accepted: true, isHost: true, serverNow: Date.now() };
      }
      const values = {
        status: args.status,
        phase: args.phase,
        leaderId: args.deviceId,
        leaderLabel: args.label,
        leaderSeenAt: now,
        currentSegmentJson: args.segment ? JSON.stringify(args.segment) : null,
        phaseStartedAt: args.phaseStartedAt ?? null,
        pausedPositionMs: args.pausedPositionMs ?? null,
        durationMs: args.durationMs ?? null,
        pendingSegmentJson: args.pendingSegment
          ? JSON.stringify(args.pendingSegment)
          : null,
        pendingStartsAt: args.pendingStartsAt ?? null,
        playbackRevision: args.seq,
        epoch: sameHost ? row.epoch : (row?.epoch ?? 0) + 1,
        updatedAt: now,
      };
      if (row) {
        await db
          .update(schema.broadcastState)
          .set({ ...values, version: row.version + 1 })
          .where(eq(schema.broadcastState.id, 1));
      } else {
        await db
          .insert(schema.broadcastState)
          .values({ id: 1, version: 1, ...values });
      }
      return { accepted: true, isHost: true, serverNow: Date.now() };
    },
  }),

  // 다른 기기가 방송 중인지 확인하는 폴링. 싱크 버튼 표시와,
  // 합류한 뒤에는 호스트 전환(다음 멘트/곡·일시정지·종료) 추적에
  // 쓴다. 호출 자체가 이 기기의 존재 기록이기도 하다.
  syncPoll: defineAction({
    description:
      "다른 기기에서 방송이 재생 중인지와 현재 멘트/곡·발사 시각을 가져온다.",
    request: z.object({
      deviceId: z.string().min(1).max(80),
      label: z.string().min(1).max(30),
      joined: z.boolean(),
    }),
    response: z.object({
      serverNow: z.number(),
      host: z
        .object({
          deviceId: z.string(),
          label: z.string(),
          status: z.enum(["live", "paused"]),
          phase: z.enum(["idle", "ment", "song", "waiting"]),
          segment: syncSegmentSchema.nullable(),
          pendingSegment: syncSegmentSchema.nullable(),
          phaseStartedAt: z.number().nullable(),
          pendingStartsAt: z.number().nullable(),
          durationMs: z.number().nullable(),
          pausedPositionMs: z.number().nullable(),
        })
        .nullable(),
      listenerCount: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = Date.now();
      const [client] = await db
        .select()
        .from(schema.broadcastClients)
        .where(eq(schema.broadcastClients.instanceId, args.deviceId));
      if (client) {
        await db
          .update(schema.broadcastClients)
          .set({
            label: args.label,
            joined: args.joined ? 1 : 0,
            lastSeenAt: now,
            joinedAt: args.joined ? (client.joinedAt ?? now) : null,
          })
          .where(eq(schema.broadcastClients.instanceId, args.deviceId));
      } else {
        await db.insert(schema.broadcastClients).values({
          instanceId: args.deviceId,
          label: args.label,
          joined: args.joined ? 1 : 0,
          lastSeenAt: now,
          joinedAt: args.joined ? now : null,
        });
      }
      const [row] = await db
        .select()
        .from(schema.broadcastState)
        .where(eq(schema.broadcastState.id, 1));
      const hostFresh =
        !!row &&
        row.status !== "idle" &&
        !!row.leaderId &&
        row.leaderSeenAt !== null &&
        now - row.leaderSeenAt < SYNC_HOST_STALE_MS;
      // 하트비트가 끊겨도 예고 타임라인이 아직 끝나지 않았으면
      // 호스트가 화면 꺼진 채 재생 중일 수 있다. 곡 단계는 곡
      // 끝까지, 멘트 단계는 멘트 뒤 곡까지를 살아 있는 구간으로
      // 본다. 일시정지·대기 단계는 타임라인이 없어 신선한
      // 하트비트만 인정한다.
      const timelineAlive = (() => {
        if (!row || row.status !== "live" || !row.leaderId) return false;
        if (row.leaderSeenAt === null) return false;
        if (now - row.leaderSeenAt >= SYNC_HOST_TIMELINE_MAX_AGE_MS) {
          return false;
        }
        if (row.phaseStartedAt === null) return false;
        const elapsedMs = now - row.phaseStartedAt;
        if (row.phase === "song") {
          return elapsedMs < (row.durationMs ?? 10 * 60_000) + SYNC_HOST_STALE_MS;
        }
        if (row.phase === "ment") {
          return elapsedMs < (row.durationMs ?? 60_000) + 8 * 60_000;
        }
        return false;
      })();
      const clients = await db.select().from(schema.broadcastClients);
      const listenerCount = clients.filter(
        (c) =>
          c.joined === 1 &&
          c.instanceId !== row?.leaderId &&
          now - c.lastSeenAt < SYNC_CLIENT_FRESH_MS,
      ).length;
      if ((!hostFresh && !timelineAlive) || !row?.leaderId) {
        return { serverNow: Date.now(), host: null, listenerCount: 0 };
      }
      const segment = parseSyncSegment(row.currentSegmentJson);
      const pendingSegment = parseSyncSegment(row.pendingSegmentJson);
      return {
        serverNow: Date.now(),
        host: {
          deviceId: row.leaderId,
          label: row.leaderLabel ?? "다른 기기",
          status: row.status === "paused" ? ("paused" as const) : ("live" as const),
          phase: row.phase,
          segment: segment
            ? await refreshSegmentUrls(ctx, segment)
            : null,
          pendingSegment: pendingSegment
            ? await refreshSegmentUrls(ctx, pendingSegment)
            : null,
          phaseStartedAt: row.phaseStartedAt,
          pendingStartsAt: row.pendingStartsAt,
          durationMs: row.durationMs,
          pausedPositionMs: row.pausedPositionMs,
        },
        listenerCount,
      };
    },
  }),

  clearPlayedSongs: defineAction({
    description:
      "최근 재생한 곡 목록을 비운다. 비운 뒤에는 최근 50곡 반복 금지 기준도 처음부터 다시 쌓인다.",
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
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
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.messages);
      for (const r of rows) {
        if (r.audioBlobKey) {
          await ctx.blobs.delete(r.audioBlobKey).catch(() => undefined);
        }
        await db.delete(schema.messages).where(eq(schema.messages.id, r.id));
      }
      await db.delete(schema.chatRequests);
      // 싱크 예고도 함께 지운다. 지운 기록의 멘트·곡이 싱크
      // 버튼으로 되살아나면 안 된다.
      await db.delete(schema.broadcastState);
      await db.delete(schema.broadcastClients);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
