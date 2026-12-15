/**
 * 🛡️ ANTI-BOT DOWNLOADER — MULTI-FALLBACK + AUTO-RETRY (FITUR BARU!)
 * =====================================================================
 * Dipanggil dari downloadVideo() di src/lib/video-processor.ts (satu `if`,
 * bisa dimatikan dengan ANTIBOT_ENABLED=false → downloader lama dipakai lagi).
 *
 * Satu "putaran" mencoba strategi berurutan (urutan bisa diubah lewat
 * YTDLP_FALLBACK_ORDER, lihat src/lib/antibot-config.ts):
 *
 *   1. ytdlp          → yt-dlp polos
 *   2. ytdlp_cookies  → yt-dlp + cookie (rotasi antar set cookie, src/lib/antibot-cookies.ts)
 *   3. cobalt         → Cobalt API   (YTDLP_FALLBACK_COBALT_URL)
 *   4. piped          → Piped API    (khusus YouTube)
 *   5. invidious      → Invidious API (khusus YouTube)
 *
 * Kalau satu putaran gagal total dan penyebabnya sementara / mungkin lolos
 * lewat putaran lain (bot-check, 403, timeout, dst), seluruh rantai diulang
 * maksimal JOB_MAX_RETRIES kali dengan jeda exponential backoff
 * (JOB_RETRY_DELAY_SECONDS × JOB_RETRY_BACKOFF^n). Error permanen
 * (private, members-only, video dihapus, …) langsung berhenti tanpa retry.
 *
 * Kalau tetap gagal, error dilempar dengan tag "(ab:kode)" supaya Telegram
 * bisa menampilkan diagnosis yang tepat (lihat antibot-telegram.ts).
 */
import { spawn, execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream as WebReadableStream } from "stream/web";
import { db } from "@/db";
import { downloadAttempts } from "@/db/schema";
import {
  STRATEGY_LABELS,
  diagnoseError,
  getCobaltApiKey,
  getCobaltUrl,
  getCookieTestUrl,
  getDiagnosisByCode,
  getDownloadTimeoutMs,
  getInvidiousUrls,
  getMaxHeight,
  getMaxRetries,
  getPipedUrls,
  getProxy,
  getRetryDelaySeconds,
  getStrategyOrder,
  isAdminNotifyEnabled,
  isCookiesEnabled,
  type Diagnosis,
  type FailureCode,
  type StrategyId,
} from "@/lib/antibot-config";
import {
  ANTIBOT_TMP_DIR,
  ensureAntiBotTables,
  getCookieCandidates,
  getCookieSlot,
  listCookieSlots,
  markCookieResult,
  materializeCookieFile,
  recordCookieHealthCheck,
} from "@/lib/antibot-cookies";
import { notifyAdmins } from "@/lib/admin-notify";

const execFileAsync = promisify(execFile);

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ─── TIPE ──────────────────────────────────────────────────────────────
export interface DownloadedFile {
  filePath: string;
  title: string;
  duration: number;
}

export interface AttemptRecord {
  round: number;
  strategy: StrategyId;
  /** Info tambahan, mis. nama set cookie / host instance. */
  detail?: string;
  ok: boolean;
  code: FailureCode | null;
  message: string;
  durationMs: number;
}

export interface AntiBotDownloadResult extends DownloadedFile {
  strategy: StrategyId;
  attempts: AttemptRecord[];
}

export class AntiBotDownloadError extends Error {
  code: FailureCode;
  attempts: AttemptRecord[];
  diagnosis: Diagnosis;
  constructor(message: string, code: FailureCode, attempts: AttemptRecord[]) {
    super(message);
    this.name = "AntiBotDownloadError";
    this.code = code;
    this.attempts = attempts;
    this.diagnosis = getDiagnosisByCode(code);
  }
}

type ProgressFn = (pct: number) => Promise<void>;
type NoticeFn = (message: string) => Promise<void>;

// ─── UTIL ──────────────────────────────────────────────────────────────
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

/** Ambil bagian paling informatif dari output error (baris "ERROR:" terakhir). */
function shortenError(raw: string, max = 380): string {
  const clean = stripAnsi(raw).trim();
  const lines = clean.split("\n").map((l) => l.trim()).filter(Boolean);
  const errLines = lines.filter((l) => /^ERROR:/i.test(l));
  const picked = (errLines.length ? errLines.slice(-2) : lines.slice(-3)).join(" | ");
  return picked.replace(/\s+/g, " ").slice(0, max) || "Tidak ada pesan error";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isYouTubeUrl(url: string): boolean {
  return /youtube\.com|youtu\.be/i.test(url);
}

function extractYouTubeId(url: string): string | null {
  const m =
    url.match(/youtu\.be\/([\w-]{11})/) ||
    url.match(/[?&]v=([\w-]{11})/) ||
    url.match(/youtube\.com\/(?:shorts|embed|live|v)\/([\w-]{11})/);
  return m ? m[1] : null;
}

function cleanupJobFiles(jobId: string) {
  try {
    for (const f of fs.readdirSync(ANTIBOT_TMP_DIR)) {
      if (f.startsWith(`${jobId}.`)) {
        try {
          fs.unlinkSync(path.join(ANTIBOT_TMP_DIR, f));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

async function probeDuration(file: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync("ffprobe", ["-v", "quiet", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: 20000 });
    return parseFloat(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

const VIDEO_EXT = new Set([".mp4", ".mkv", ".webm", ".mov", ".m4v"]);

function findDownloadedFile(jobId: string): string | null {
  try {
    const files = fs
      .readdirSync(ANTIBOT_TMP_DIR)
      .filter((f) => f.startsWith(`${jobId}.`) && VIDEO_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => path.join(ANTIBOT_TMP_DIR, f))
      .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return files[0] ?? null;
  } catch {
    return null;
  }
}

async function fetchJson(url: string, init: RequestInit = {}, timeoutMs = 25000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json", ...(init.headers as Record<string, string> | undefined) },
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* bukan JSON */
    }
    if (!res.ok && !(json && typeof json === "object")) {
      throw new Error(`HTTP Error ${res.status}: ${text.slice(0, 160).replace(/\s+/g, " ")}`);
    }
    if (json === null) throw new Error(`Respons bukan JSON (HTTP ${res.status})`);
    return json;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw new Error(`Timeout menghubungi ${new URL(url).host}`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Unduh URL langsung ke file (dipakai Cobalt / Piped / Invidious). */
async function streamToFile(url: string, dest: string, onProgress?: (pct: number) => void): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), getDownloadTimeoutMs());
  try {
    const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA }, signal: ctrl.signal, redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`HTTP Error ${res.status} saat mengunduh stream`);
    const total = Number(res.headers.get("content-length")) || 0;
    let got = 0;
    const nodeStream = Readable.fromWeb(res.body as unknown as WebReadableStream);
    nodeStream.on("data", (chunk: Buffer) => {
      got += chunk.length;
      if (total && onProgress) onProgress(Math.min(100, (got / total) * 100));
    });
    await pipeline(nodeStream, fs.createWriteStream(dest));
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw new Error("Timeout saat mengunduh stream");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function validateFile(file: string): Promise<number> {
  const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (size < 20_000) throw new Error("File hasil unduhan kosong / terlalu kecil");
  const duration = await probeDuration(file);
  if (!duration) throw new Error("File hasil unduhan tidak bisa dibaca FFmpeg (korup)");
  return duration;
}

async function resolveTitle(url: string, hint?: string): Promise<string> {
  if (isYouTubeUrl(url)) {
    try {
      const j = (await fetchJson(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {}, 8000)) as { title?: string };
      if (j?.title) return j.title;
    } catch {
      /* lanjut ke hint */
    }
  }
  const cleaned = (hint || "").replace(/\.[a-z0-9]{2,4}$/i, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  return cleaned || "Video";
}

// ─── STRATEGI: yt-dlp ──────────────────────────────────────────────────
interface YtDlpOptions {
  url: string;
  jobId: string;
  cookieFile?: string | null;
  onProgress?: ProgressFn;
}

function baseYtDlpArgs(cookieFile?: string | null): string[] {
  const args = ["--no-playlist", "--no-warnings", "--extractor-args", "youtube:player_client=web_safari,web_embedded,-tv_downgraded"];
  const proxy = getProxy();
  if (proxy) args.push("--proxy", proxy);
  if (cookieFile) args.push("--cookies", cookieFile);
  return args;
}

function runYtDlp(opts: YtDlpOptions): Promise<DownloadedFile> {
  ensureDir(ANTIBOT_TMP_DIR);
  const h = getMaxHeight();
  const outputTemplate = path.join(ANTIBOT_TMP_DIR, `${opts.jobId}.%(ext)s`);
  const args = [
    ...baseYtDlpArgs(opts.cookieFile),
    "--quiet",
    "--progress",
    "--newline",
    "--retries", "3",
    "--fragment-retries", "3",
    "--socket-timeout", "30",
    "--merge-output-format", "mp4",
    "-f", `bestvideo[ext=mp4][height<=${h}]+bestaudio[ext=m4a]/best[ext=mp4][height<=${h}]/best[height<=${h}]/best`,
    "--print", "after_move:__AB_FILE__=%(filepath)s",
    "--print", "after_move:__AB_TITLE__=%(title)s",
    "--print", "after_move:__AB_DURATION__=%(duration)s",
    "-o", outputTemplate,
    "--",
    opts.url,
  ];

  return new Promise<DownloadedFile>((resolve, reject) => {
    const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;
    let lastBucket = -1;
    let progressChain: Promise<void> = Promise.resolve();
    const found: { file?: string; title?: string; duration?: string } = {};

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, getDownloadTimeoutMs());

    const handleLine = (line: string) => {
      if (line.startsWith("__AB_FILE__=")) found.file = line.slice("__AB_FILE__=".length).trim();
      else if (line.startsWith("__AB_TITLE__=")) found.title = line.slice("__AB_TITLE__=".length).trim();
      else if (line.startsWith("__AB_DURATION__=")) found.duration = line.slice("__AB_DURATION__=".length).trim();
      else if (opts.onProgress) {
        const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (m) {
          const bucket = Math.min(90, Math.floor(parseFloat(m[1]) / 10) * 10);
          if (bucket > lastBucket) {
            lastBucket = bucket;
            const cb = opts.onProgress;
            progressChain = progressChain.then(() => cb(bucket)).catch(() => {});
          }
        }
      }
    };

    child.stdout.on("data", (d: Buffer) => {
      stdoutBuf += d.toString();
      const parts = stdoutBuf.split("\n");
      stdoutBuf = parts.pop() ?? "";
      parts.forEach((l) => handleLine(l.replace(/\r/g, "")));
    });
    child.stderr.on("data", (d: Buffer) => {
      stderrBuf = (stderrBuf + d.toString()).slice(-6000);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      const code = (err as NodeJS.ErrnoException).code;
      reject(new Error(code === "ENOENT" ? "yt-dlp tidak terpasang di server (ENOENT)" : `Gagal menjalankan yt-dlp: ${err.message}`));
    });
    child.on("close", async (code, signal) => {
      clearTimeout(timer);
      if (stdoutBuf) handleLine(stdoutBuf.replace(/\r/g, ""));
      await progressChain;
      if (timedOut) return reject(new Error(`yt-dlp timeout setelah ${Math.round(getDownloadTimeoutMs() / 1000)} detik`));
      if (code !== 0) {
        if (code === null && signal === "SIGKILL") return reject(new Error("yt-dlp dihentikan sistem (Killed, exit 137) — kemungkinan memori habis"));
        return reject(new Error(shortenError(stderrBuf || stdoutBuf || `yt-dlp exit code ${code}`)));
      }
      try {
        let filePath = found.file && fs.existsSync(found.file) ? found.file : findDownloadedFile(opts.jobId);
        if (!filePath) throw new Error("Download selesai tapi file tidak ditemukan");
        let duration = parseFloat(found.duration || "") || 0;
        if (!duration) duration = await probeDuration(filePath);
        resolve({ filePath, title: found.title || "Video", duration });
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Tes ringan (tanpa download) — dipakai tes kesehatan cookie & IP server. */
export async function probeYtDlp(cookieFile: string | null, url = getCookieTestUrl()): Promise<{ ok: boolean; code: FailureCode | null; message: string; title?: string }> {
  const args = [...baseYtDlpArgs(cookieFile), "--quiet", "--simulate", "--socket-timeout", "20", "--print", "%(title)s", "--", url];
  try {
    const { stdout } = await execFileAsync("yt-dlp", args, { timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, code: null, message: "OK", title: stdout.trim().split("\n")[0] };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    const raw = e.code === "ENOENT" ? "yt-dlp tidak terpasang di server" : e.killed ? "timeout menjalankan yt-dlp" : e.stderr || e.message;
    const message = shortenError(String(raw));
    return { ok: false, code: diagnoseError(message).code, message };
  }
}

export interface CookieTestReport {
  ip: { ok: boolean; code: FailureCode | null; message: string };
  slots: { id: number; label: string; ok: boolean; code: FailureCode | null; message: string }[];
}

/** Tes IP server tanpa cookie + tiap set cookie. Hasil disimpan ke database (status sehat/diblokir). */
export async function testCookieHealth(onlySlotId?: number): Promise<CookieTestReport> {
  const ip = onlySlotId === undefined ? await probeYtDlp(null) : { ok: false, code: null as FailureCode | null, message: "(dilewati)" };
  const slots: CookieTestReport["slots"] = [];
  const list = await listCookieSlots();
  for (const s of list) {
    if (onlySlotId !== undefined && s.id !== onlySlotId) continue;
    const full = await getCookieSlot(s.id);
    if (!full) continue;
    const { filePath, cleanup } = materializeCookieFile(full.content, `test-${s.id}-${Date.now()}`);
    try {
      const r = await probeYtDlp(filePath);
      await recordCookieHealthCheck(s.id, r.ok, r.code, r.message);
      slots.push({ id: s.id, label: s.label, ok: r.ok, code: r.code, message: r.message });
    } finally {
      cleanup();
    }
  }
  return { ip: { ok: ip.ok, code: ip.code, message: ip.message }, slots };
}

// ─── STRATEGI: Cobalt ──────────────────────────────────────────────────
async function runCobalt(url: string, jobId: string, onProgress?: ProgressFn): Promise<DownloadedFile> {
  const base = getCobaltUrl();
  const key = getCobaltApiKey();
  const res = (await fetchJson(
    `${base}/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Api-Key ${key}` } : {}) },
      body: JSON.stringify({
        url,
        videoQuality: String(Math.min(getMaxHeight(), 2160)),
        downloadMode: "auto",
        filenameStyle: "basic",
        youtubeVideoCodec: "h264",
        alwaysProxy: true,
      }),
    },
    30000
  )) as {
    status?: string;
    url?: string;
    filename?: string;
    picker?: { type?: string; url?: string }[];
    error?: { code?: string };
  };

  if (res.status === "error") throw new Error(`Cobalt menolak: ${res.error?.code || "unknown error"}`);
  let fileUrl = res.url;
  if (res.status === "picker") fileUrl = res.picker?.find((p) => p.type === "video")?.url || res.picker?.[0]?.url;
  if (!fileUrl || !["tunnel", "redirect", "picker"].includes(res.status || "")) {
    throw new Error(`Cobalt memberi respons tak didukung (status: ${res.status || "kosong"})`);
  }

  ensureDir(ANTIBOT_TMP_DIR);
  const ext = path.extname(res.filename || "").toLowerCase();
  const dest = path.join(ANTIBOT_TMP_DIR, `${jobId}${VIDEO_EXT.has(ext) ? ext : ".mp4"}`);
  let last = -1;
  await streamToFile(fileUrl, dest, (pct) => {
    const b = Math.min(90, Math.floor(pct / 10) * 10);
    if (b > last && onProgress) {
      last = b;
      void onProgress(b).catch(() => {});
    }
  });
  const duration = await validateFile(dest);
  return { filePath: dest, title: await resolveTitle(url, res.filename), duration };
}

// ─── STRATEGI: Piped & Invidious ───────────────────────────────────────
interface StreamCand {
  url: string;
  height: number;
  bitrate: number;
}
interface StreamSet {
  title: string;
  muxed: StreamCand[];
  videoOnly: StreamCand[];
  audio: StreamCand[];
}

const byQuality = (a: StreamCand, b: StreamCand) => b.height - a.height || b.bitrate - a.bitrate;
const byBitrate = (a: StreamCand, b: StreamCand) => b.bitrate - a.bitrate;

function heightOf(v: unknown, fallbackLabel?: unknown): number {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  const m = String(fallbackLabel ?? "").match(/(\d{3,4})p/);
  return m ? parseInt(m[1], 10) : 0;
}

async function downloadStreamSet(set: StreamSet, jobId: string, url: string, onProgress?: ProgressFn): Promise<DownloadedFile> {
  const maxH = getMaxHeight();
  const muxed = set.muxed.filter((s) => s.height <= maxH).sort(byQuality)[0];
  const vid = set.videoOnly.filter((s) => s.height <= maxH).sort(byQuality)[0];
  const aud = [...set.audio].sort(byBitrate)[0];

  ensureDir(ANTIBOT_TMP_DIR);
  const finalPath = path.join(ANTIBOT_TMP_DIR, `${jobId}.mp4`);
  const wantMerge = vid && aud && (!muxed || vid.height > muxed.height);

  let last = -1;
  const prog = (offset: number, span: number) => (pct: number) => {
    const b = Math.min(90, Math.floor((offset + (pct * span) / 100) / 10) * 10);
    if (b > last && onProgress) {
      last = b;
      void onProgress(b).catch(() => {});
    }
  };

  if (wantMerge) {
    const vPath = path.join(ANTIBOT_TMP_DIR, `${jobId}.video.tmp.mp4`);
    const aPath = path.join(ANTIBOT_TMP_DIR, `${jobId}.audio.tmp.m4a`);
    await streamToFile(vid.url, vPath, prog(0, 80));
    await streamToFile(aud.url, aPath, prog(80, 20));
    await execFileAsync("ffmpeg", ["-y", "-i", vPath, "-i", aPath, "-c", "copy", "-movflags", "+faststart", finalPath], { timeout: 300000 });
    for (const f of [vPath, aPath]) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  } else if (muxed) {
    await streamToFile(muxed.url, finalPath, prog(0, 100));
  } else {
    throw new Error("Tidak ada stream MP4 yang cocok dari layanan fallback");
  }

  const duration = await validateFile(finalPath);
  return { filePath: finalPath, title: set.title || (await resolveTitle(url)), duration };
}

async function loadPiped(base: string, id: string): Promise<StreamSet> {
  const j = (await fetchJson(`${base}/streams/${id}`, {}, 25000)) as {
    error?: string;
    message?: string;
    title?: string;
    videoStreams?: { url: string; videoOnly?: boolean; height?: number; quality?: string; mimeType?: string; bitrate?: number }[];
    audioStreams?: { url: string; mimeType?: string; bitrate?: number }[];
  };
  if (j.error) throw new Error(`Piped: ${j.message || j.error}`);
  const mp4 = (m?: string) => /mp4/i.test(m || "");
  const vs = (j.videoStreams || []).filter((s) => s.url && mp4(s.mimeType));
  const toCand = (s: { url: string; height?: number; quality?: string; bitrate?: number }): StreamCand => ({ url: s.url, height: heightOf(s.height, s.quality), bitrate: s.bitrate || 0 });
  return {
    title: j.title || "",
    muxed: vs.filter((s) => s.videoOnly === false).map(toCand),
    videoOnly: vs.filter((s) => s.videoOnly !== false).map(toCand),
    audio: (j.audioStreams || []).filter((s) => s.url && /audio\/mp4/i.test(s.mimeType || "")).map((s) => ({ url: s.url, height: 0, bitrate: s.bitrate || 0 })),
  };
}

async function loadInvidious(base: string, id: string): Promise<StreamSet> {
  const j = (await fetchJson(`${base}/api/v1/videos/${id}?local=true`, {}, 25000)) as {
    error?: string;
    title?: string;
    formatStreams?: { url?: string; type?: string; qualityLabel?: string; resolution?: string; container?: string }[];
    adaptiveFormats?: { url?: string; type?: string; qualityLabel?: string; resolution?: string; bitrate?: string | number }[];
  };
  if (j.error) throw new Error(`Invidious: ${j.error}`);
  const abs = (u?: string) => (u ? (u.startsWith("/") ? `${base}${u}` : u) : "");
  const muxed = (j.formatStreams || [])
    .filter((s) => s.url && /mp4/i.test(s.type || s.container || ""))
    .map((s): StreamCand => ({ url: abs(s.url), height: heightOf(0, s.qualityLabel || s.resolution), bitrate: 0 }));
  const adaptive = j.adaptiveFormats || [];
  return {
    title: j.title || "",
    muxed,
    videoOnly: adaptive
      .filter((s) => s.url && /^video\/mp4/i.test(s.type || ""))
      .map((s): StreamCand => ({ url: abs(s.url), height: heightOf(0, s.qualityLabel || s.resolution), bitrate: Number(s.bitrate) || 0 })),
    audio: adaptive
      .filter((s) => s.url && /^audio\/mp4/i.test(s.type || ""))
      .map((s): StreamCand => ({ url: abs(s.url), height: 0, bitrate: Number(s.bitrate) || 0 })),
  };
}

/** Coba tiap instance berurutan; sukses pertama dipakai. */
async function runInstances(
  kind: "piped" | "invidious",
  url: string,
  jobId: string,
  onProgress?: ProgressFn
): Promise<{ file: DownloadedFile; instance: string }> {
  const id = extractYouTubeId(url);
  if (!id) throw new Error("Bukan link YouTube yang dikenali (ID video tidak ditemukan)");
  const bases = kind === "piped" ? getPipedUrls() : getInvidiousUrls();
  const errors: string[] = [];
  for (const base of bases) {
    const host = (() => {
      try {
        return new URL(base).host;
      } catch {
        return base;
      }
    })();
    try {
      cleanupJobFiles(jobId);
      const set = kind === "piped" ? await loadPiped(base, id) : await loadInvidious(base, id);
      const file = await downloadStreamSet(set, jobId, url, onProgress);
      return { file, instance: host };
    } catch (err) {
      errors.push(`${host}: ${errMessage(err)}`);
    }
  }
  throw new Error(errors.join(" | ") || "Tidak ada instance yang dikonfigurasi");
}

// ─── CATAT PERCOBAAN ───────────────────────────────────────────────────
async function recordAttempt(jobId: string, a: AttemptRecord): Promise<void> {
  try {
    await ensureAntiBotTables();
    await db.insert(downloadAttempts).values({
      jobId,
      round: a.round,
      strategy: a.strategy,
      ok: a.ok,
      reasonCode: a.code,
      message: (a.detail ? `[${a.detail}] ` : "") + a.message.slice(0, 500),
      durationMs: a.durationMs,
    });
  } catch (err) {
    console.warn("[antibot] Gagal mencatat percobaan:", errMessage(err));
  }
}

// Urutan "paling menentukan" saat memilih penyebab utama dari beberapa kegagalan.
const CODE_PRIORITY: FailureCode[] = ["membersonly", "private", "live", "unavailable", "agerestricted", "geoblocked", "diskfull", "oom", "botcheck", "ipblocked", "cookiesinvalid", "network", "unknown"];

function dominantCode(attempts: AttemptRecord[]): FailureCode {
  const failed = attempts.filter((a) => !a.ok && a.code);
  const ytdlpFamily = failed.filter((a) => a.strategy === "ytdlp" || a.strategy === "ytdlp_cookies");
  const pool = ytdlpFamily.length ? ytdlpFamily : failed;
  let best: FailureCode = "unknown";
  let bestIdx = CODE_PRIORITY.length;
  for (const a of pool) {
    const idx = CODE_PRIORITY.indexOf(a.code as FailureCode);
    if (idx !== -1 && idx < bestIdx) {
      best = a.code as FailureCode;
      bestIdx = idx;
    }
  }
  return best;
}

// ─── ALERT ADMIN (dedupe 6 jam) ────────────────────────────────────────
let lastAdminAlertAt = 0;
async function maybeAlertAdmins(code: FailureCode, cookiesTried: number, hadSlots: boolean): Promise<void> {
  if (!isAdminNotifyEnabled() || !isCookiesEnabled()) return;
  if (code !== "botcheck" && code !== "cookiesinvalid") return;
  if (Date.now() - lastAdminAlertAt < 6 * 3600_000) return;
  lastAdminAlertAt = Date.now();
  const detail = cookiesTried
    ? `${cookiesTried} set cookie dicoba tetapi ditolak YouTube.`
    : hadSlots
    ? "Semua cookie sedang cooldown / kedaluwarsa."
    : "Belum ada cookie yang tersimpan.";
  await notifyAdmins(
    `🍪 <b>Anti-Bot: download YouTube gagal</b>\n${detail}\n\nKirim <code>cookies.txt</code> baru lewat /cookies (atau pasang YTDLP_PROXY / YTDLP_FALLBACK_COBALT_URL di Railway Variables).`
  ).catch(() => {});
}

// ─── ORKESTRATOR ───────────────────────────────────────────────────────
function buildPlan(url: string): StrategyId[] {
  const yt = isYouTubeUrl(url);
  return getStrategyOrder().filter((id) => {
    if (id === "ytdlp") return true;
    if (id === "ytdlp_cookies") return yt && isCookiesEnabled();
    if (id === "cobalt") return !!getCobaltUrl();
    if (id === "piped") return yt && getPipedUrls().length > 0;
    if (id === "invidious") return yt && getInvidiousUrls().length > 0;
    return false;
  });
}

// Kode kegagalan yang masuk akal dicoba lagi dengan set cookie LAIN.
const ROTATE_ON: FailureCode[] = ["botcheck", "cookiesinvalid", "agerestricted", "ipblocked", "unknown"];

export async function downloadWithFallback(
  url: string,
  jobId: string,
  onProgress?: ProgressFn,
  onNotice?: NoticeFn
): Promise<AntiBotDownloadResult> {
  const notice = async (m: string) => {
    try {
      if (onNotice) await onNotice(m);
    } catch {
      /* jangan sampai notifikasi menggagalkan download */
    }
  };

  const plan = buildPlan(url);
  const maxRetries = getMaxRetries();
  const attempts: AttemptRecord[] = [];
  let cookiesTried = 0;
  let hadCookieSlots = false;
  let fatalCode: FailureCode | null = null;
  let lastMessage = "";

  console.log(`[antibot] Mulai download ${url} — strategi: ${plan.map((p) => STRATEGY_LABELS[p]).join(" → ")} (retry maks ${maxRetries}x)`);

  const finishOk = async (round: number, strategy: StrategyId, file: DownloadedFile, detail?: string): Promise<AntiBotDownloadResult> => {
    if (onProgress) await onProgress(100).catch(() => {});
    console.log(`[antibot] ✅ Berhasil via ${STRATEGY_LABELS[strategy]}${detail ? ` (${detail})` : ""} — ${file.filePath} (${Math.round(file.duration)}s)`);
    if (attempts.some((a) => !a.ok)) {
      await notice(`✅ Berhasil lewat ${STRATEGY_LABELS[strategy]}${detail ? ` (${detail})` : ""}${round > 0 ? ` setelah retry ke-${round}` : ""}`);
    }
    return { ...file, strategy, attempts };
  };

  for (let round = 0; round <= maxRetries; round++) {
    for (let i = 0; i < plan.length; i++) {
      const strategy = plan[i];
      const nextLabel = plan[i + 1] ? STRATEGY_LABELS[plan[i + 1]] : null;

      const fail = async (err: unknown, startedAt: number, detail?: string): Promise<FailureCode> => {
        const message = shortenError(errMessage(err));
        const code = diagnoseError(message).code;
        const rec: AttemptRecord = { round, strategy, detail, ok: false, code, message, durationMs: Date.now() - startedAt };
        attempts.push(rec);
        lastMessage = message;
        console.warn(`[antibot] ✗ ${STRATEGY_LABELS[strategy]}${detail ? ` (${detail})` : ""} → ${code}: ${message}`);
        await recordAttempt(jobId, rec);
        return code;
      };
      const succeed = async (startedAt: number, detail?: string) => {
        const rec: AttemptRecord = { round, strategy, detail, ok: true, code: null, message: "OK", durationMs: Date.now() - startedAt };
        attempts.push(rec);
        await recordAttempt(jobId, rec);
      };

      cleanupJobFiles(jobId);

      // ── yt-dlp polos ──
      if (strategy === "ytdlp") {
        const t0 = Date.now();
        try {
          const file = await runYtDlp({ url, jobId, onProgress });
          await succeed(t0);
          return await finishOk(round, strategy, file);
        } catch (err) {
          const code = await fail(err, t0);
          if (getDiagnosisByCode(code).fatal) {
            fatalCode = code;
            break;
          }
          if (nextLabel) await notice(`⚠️ yt-dlp gagal (${getDiagnosisByCode(code).title}) — mencoba ${nextLabel}...`);
        }
        continue;
      }

      // ── yt-dlp + cookies (rotasi) ──
      if (strategy === "ytdlp_cookies") {
        const sel = await getCookieCandidates();
        hadCookieSlots = hadCookieSlots || sel.total > 0;
        if (!sel.candidates.length) {
          console.warn(`[antibot] Lewati yt-dlp + cookies: ${sel.total ? "semua cookie cooldown/kedaluwarsa" : "belum ada cookie tersimpan"}`);
          if (nextLabel) await notice(`🍪 Tidak ada cookie yang siap dipakai — lanjut ke ${nextLabel}...`);
          continue;
        }
        let stop = false;
        for (let ci = 0; ci < sel.candidates.length; ci++) {
          const cand = sel.candidates[ci];
          const t0 = Date.now();
          const { filePath: cookiePath, cleanup } = materializeCookieFile(cand.content, `${jobId}-${cand.id}-r${round}`);
          cookiesTried++;
          try {
            if (ci > 0) await notice(`🔁 Memutar cookie → ${cand.label}...`);
            cleanupJobFiles(jobId);
            const file = await runYtDlp({ url, jobId, cookieFile: cookiePath, onProgress });
            await markCookieResult(cand.id, true);
            await succeed(t0, cand.label);
            cleanup();
            return await finishOk(round, strategy, file, cand.label);
          } catch (err) {
            const code = await fail(err, t0, cand.label);
            await markCookieResult(cand.id, false, code, errMessage(err));
            if (getDiagnosisByCode(code).fatal) {
              fatalCode = code;
              stop = true;
              break;
            }
            if (!ROTATE_ON.includes(code)) break; // masalah jaringan dsb — ganti cookie tidak membantu
          } finally {
            cleanup();
          }
        }
        if (stop) break;
        if (nextLabel) await notice(`⚠️ yt-dlp + cookies gagal — mencoba ${nextLabel}...`);
        continue;
      }

      // ── Cobalt ──
      if (strategy === "cobalt") {
        const t0 = Date.now();
        try {
          const file = await runCobalt(url, jobId, onProgress);
          await succeed(t0);
          return await finishOk(round, strategy, file);
        } catch (err) {
          await fail(err, t0);
          if (nextLabel) await notice(`⚠️ Cobalt gagal — mencoba ${nextLabel}...`);
        }
        continue;
      }

      // ── Piped / Invidious ──
      if (strategy === "piped" || strategy === "invidious") {
        const t0 = Date.now();
        try {
          const { file, instance } = await runInstances(strategy, url, jobId, onProgress);
          await succeed(t0, instance);
          return await finishOk(round, strategy, file, instance);
        } catch (err) {
          await fail(err, t0);
          if (nextLabel) await notice(`⚠️ ${STRATEGY_LABELS[strategy]} gagal — mencoba ${nextLabel}...`);
        }
      }
    }

    // ── Akhir satu putaran ──
    const roundCode = fatalCode ?? dominantCode(attempts.filter((a) => a.round === round));
    const diag = getDiagnosisByCode(roundCode);
    if (fatalCode || !diag.autoRetry || round >= maxRetries) break;

    const delay = getRetryDelaySeconds(round + 1);
    console.warn(`[antibot] Putaran ${round + 1} gagal (${roundCode}). Retry ${round + 1}/${maxRetries} dalam ${delay}s`);
    await notice(`⏳ Semua metode gagal (${diag.title}). Retry ${round + 1}/${maxRetries} dalam ${delay} detik...`);
    await sleep(delay * 1000);
  }

  cleanupJobFiles(jobId);
  const code = fatalCode ?? dominantCode(attempts);
  const diag = getDiagnosisByCode(code);
  const summary = attempts
    .map((a) => `${STRATEGY_LABELS[a.strategy]}${a.detail ? `(${a.detail})` : ""}${a.round ? `#r${a.round}` : ""}`)
    .slice(-8)
    .join(", ");
  const ytFailures = attempts.filter((a) => !a.ok && (a.strategy === "ytdlp" || a.strategy === "ytdlp_cookies"));
  const detailMessage = ytFailures.length ? ytFailures[ytFailures.length - 1].message : lastMessage;
  const retriesDone = attempts.length ? Math.max(...attempts.map((a) => a.round)) : 0;
  const message =
    `(ab:${code}) ${diag.title}. Detail: ${detailMessage || "semua metode gagal"}` +
    ` — ${attempts.length} percobaan, ${retriesDone} retry${summary ? ` (${summary})` : ""}`;

  void maybeAlertAdmins(code, cookiesTried, hadCookieSlots);
  throw new AntiBotDownloadError(message, code, attempts);
}
