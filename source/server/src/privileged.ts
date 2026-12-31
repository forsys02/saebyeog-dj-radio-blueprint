// Host-side implementation: synthesize the DJ ment with the VM's own
// speech tool (/opt/hatch/bin/tts) in the voice the listener picked.
// Voice ids are passed explicitly: relying on the tool's default does
// not resolve the user's saved speaking voice in a server process.
// Action code imports only the descriptors from "@space/privileged"
// and calls ctx.executePrivileged; this file is bundled separately.
//
// --stream returns the mp3 on stdout (~1.3s for a typical ment) vs
// ~3.5s for write-to-file mode. Stream mode prints no JSON report, so
// the output is sanity-checked as a real mp3 instead.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";

export const VOICE_IDS = {
  lily: "avocado_v2:Lily",
  aria: "avocado_v2:MAI_01",
  zippy: "avocado_v2:marisol",
  tender: "avocado_v2:vd2_r82_rep5k_2555_v068_28k_g5k",
  saucer: "avocado_v2:qvd_01408",
  miles: "avocado_v2:miles",
  helio: "avocado_v2:MAI_03",
  vincent: "avocado_v2:vincent",
} as const;

export const voiceContracts = definePrivilegedContracts({
  synthesizeVoice: {
    request: z.object({
      text: z.string().min(1).max(900),
      voice: z.enum(["lily", "aria", "zippy", "tender", "saucer", "miles", "helio", "vincent"]),
    }),
    response: z.object({
      ok: z.boolean(),
      audioBase64: z.string().nullable(),
      error: z.string().nullable(),
    }),
    timeoutMs: 90_000,
  },
  // 냥튜브 방식: itag 140(m4a 128k) 전곡 음원을 받아 돌려준다.
  // 실측(2026-12-17): 이 VM에서 추출+다운로드 약 9초, 4MB/262초 전곡.
  downloadSong: {
    request: z.object({
      videoId: z.string().regex(/^[\w-]{11}$/),
    }),
    response: z.object({
      ok: z.boolean(),
      audioBase64: z.string().nullable(),
      error: z.string().nullable(),
    }),
    timeoutMs: 180_000,
  },
});

function looksLikeMp3(bytes: Buffer): boolean {
  if (bytes.length < 2048) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true;
  return bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
}

async function synthesize(
  text: string,
  voice: keyof typeof VOICE_IDS,
): Promise<{ ok: boolean; audioBase64: string | null; error: string | null }> {
  try {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const proc = spawn(
        "/opt/hatch/bin/tts",
        [
          "speak",
          "--stream",
          "--language",
          "ko",
          "--voice",
          VOICE_IDS[voice],
          "--text-stdin",
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      const chunks: Buffer[] = [];
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(`tts exited ${code}: ${stderr.slice(0, 300)}`));
      });
      const killTimer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("tts timed out after 30s"));
      }, 30_000);
      proc.on("close", () => clearTimeout(killTimer));
      proc.stdin.end(text);
    });
    if (!looksLikeMp3(bytes)) {
      return {
        ok: false,
        audioBase64: null,
        error: `tts stream was not a usable mp3 (${bytes.length} bytes)`,
      };
    }
    return { ok: true, audioBase64: bytes.toString("base64"), error: null };
  } catch (err) {
    return {
      ok: false,
      audioBase64: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// yt-dlp는 VM에 설치돼 있지 않다. 공식 zipapp(단일 파일, 약 3MB)을
// 임시 폴더에 받아 캐시한다. 실행 파일이라 버전을 고정하고 SHA-256이
// 일치할 때만 실행한다. 유튜브 변경으로 이 버전이 막히면 다운로드가
// 실패하고 미리듣기로 폴백되며, 그때 버전을 올려야 한다.
const YTDLP_PATH = join(tmpdir(), "saebyeog-yt-dlp-2026.12.12");
const YTDLP_URL =
  "https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp";
const YTDLP_SHA256 =
  "64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf";

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function ensureYtDlp(): Promise<string> {
  const existing = await stat(YTDLP_PATH).catch(() => null);
  if (existing) {
    const cached = await readFile(YTDLP_PATH).catch(() => null);
    if (cached && sha256(cached) === YTDLP_SHA256) return YTDLP_PATH;
  }
  const res = await fetch(YTDLP_URL);
  if (!res.ok) throw new Error(`yt-dlp download ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256(bytes) !== YTDLP_SHA256) {
    throw new Error("yt-dlp checksum mismatch");
  }
  await writeFile(YTDLP_PATH, bytes);
  return YTDLP_PATH;
}

async function downloadSong(
  videoId: string,
): Promise<{ ok: boolean; audioBase64: string | null; error: string | null }> {
  const dir = await mkdtemp(join(tmpdir(), "saebyeog-song-"));
  try {
    const ytdlp = await ensureYtDlp();
    const out = join(dir, "song.m4a");
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        "python3",
        [
          ytdlp,
          // 140(m4a 128k)이 없는 영상이면 139나 다른 m4a로 떨어진다.
          // 포맷이 없어 실패하고 미리듣기로 가는 일을 줄인다.
          "-f",
          "140/139/bestaudio[ext=m4a]",
          "--no-playlist",
          "--no-warnings",
          "--socket-timeout",
          "10",
          "--retries",
          "2",
          "--fragment-retries",
          "2",
          "-o",
          out,
          `https://www.youtube.com/watch?v=${videoId}`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      proc.stdout.on("data", () => undefined);
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      // 한 영상에 오래 매달리면 멘트 시간이 다 가도 전곡이 없다.
      // 40초 안에 못 받으면 접고 대체 후보가 이어받게 한다.
      const killTimer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("yt-dlp timed out after 40s"));
      }, 40_000);
      proc.on("error", (err) => {
        clearTimeout(killTimer);
        reject(err);
      });
      proc.on("close", (code) => {
        clearTimeout(killTimer);
        if (code === 0) resolve();
        else reject(new Error(`yt-dlp exited ${code}: ${stderr.slice(-300)}`));
      });
    });
    const bytes = await readFile(out);
    if (bytes.length < 100_000) {
      return { ok: false, audioBase64: null, error: "다운로드 파일이 너무 작아요" };
    }
    return { ok: true, audioBase64: bytes.toString("base64"), error: null };
  } catch (err) {
    return {
      ok: false,
      audioBase64: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const voiceHandlers = definePrivilegedHandlers(voiceContracts, {
  synthesizeVoice: (args) => synthesize(args.text, args.voice),
  downloadSong: (args) => downloadSong(args.videoId),
});
