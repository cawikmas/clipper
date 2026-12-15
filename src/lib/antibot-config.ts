/**
 * 🛡️ ANTI-BOT DOWNLOADER + COOKIE ROTATOR + AUTO-RETRY — KONFIGURASI (FITUR BARU!)
 * =====================================================================
 * Satu-satunya tempat untuk membaca/mengubah pengaturan fitur ini. Cukup ubah
 * Railway → Variables (lalu restart service) — tidak perlu menyentuh kode lain.
 * Teks diagnosis error (yang dikirim ke Telegram) juga ada di file ini
 * (DIAGNOSES di bawah) — ubah kalimat / tambah pola error baru di sana.
 *
 * Masalah yang diselesaikan: IP datacenter Railway sering diblokir YouTube
 * ("Sign in to confirm you're not a bot" / HTTP 403) sehingga job ❌ Error.
 *
 * Alur download baru (src/lib/antibot-downloader.ts):
 *   yt-dlp polos → yt-dlp + cookies (diputar/rotasi antar cookie) →
 *   Cobalt API → Piped API → Invidious API
 *   lalu seluruh rantai diulang otomatis (retry) dengan jeda exponential backoff.
 *
 * =====================================================================
 * ENV VARS (semua opsional, semua punya default aman)
 * =====================================================================
 * ANTIBOT_ENABLED=true
 *   false = kembali 100% ke downloader lama (yt-dlp + cookies.txt, tanpa fallback/retry).
 *
 * YTDLP_COOKIES_ENABLED=true
 *   Pakai cookie YouTube (diunggah admin lewat Telegram /cookies, tersimpan di
 *   database sehingga tetap ada setelah redeploy Railway) pada strategi "yt-dlp + cookies".
 *
 * YTDLP_COOKIES_MAX_SLOTS=5
 *   Maks jumlah set cookie yang disimpan untuk dirotasi.
 *
 * YTDLP_COOKIES_COOLDOWN_MINUTES=30
 *   Set cookie yang kena "bot check" diistirahatkan selama ini, lalu dicoba lagi.
 *
 * YTDLP_COOKIES_MAX_TRIES=3
 *   Maks set cookie yang dicoba per putaran download.
 *
 * YTDLP_COOKIES_TEST_URL=https://www.youtube.com/watch?v=jNQXAC9IVRw
 *   Video publik untuk tes kesehatan cookie (/cookies → Tes).
 *
 * YTDLP_COOKIES_SYNC_LEGACY=true
 *   Salin cookie terbaru ke ./cookies.txt (dipakai modul lama: Auto-Monitor,
 *   Source Guard, Transform) — supaya semua fitur ikut memakai cookie baru.
 *
 * YTDLP_PROXY=
 *   Opsional, mis. http://user:pass@host:port atau socks5://host:1080. Proxy
 *   residential adalah solusi paling ampuh untuk IP datacenter yang diblokir.
 *
 * YTDLP_MAX_HEIGHT=1080         Resolusi maksimum yang diunduh.
 * YTDLP_DOWNLOAD_TIMEOUT_SECONDS=600   Batas waktu satu kali percobaan yt-dlp.
 *
 * YTDLP_FALLBACK_ORDER=ytdlp,ytdlp_cookies,cobalt,piped,invidious
 *   Urutan strategi. Hapus / tukar posisi sesuka hati. Pilihan:
 *   ytdlp | ytdlp_cookies | cobalt | piped | invidious
 *
 * YTDLP_FALLBACK_COBALT_URL=        mis. https://api.cobalt.tools (kosong = Cobalt dilewati)
 * YTDLP_FALLBACK_COBALT_API_KEY=    opsional, dikirim sebagai "Authorization: Api-Key <key>"
 * YTDLP_FALLBACK_PIPED_URL=https://pipedapi.kavin.rocks     (boleh banyak, pisah koma)
 * YTDLP_FALLBACK_INVIDIOUS_URL=https://inv.nadeko.net,https://yewtu.be  (boleh banyak)
 *   Piped & Invidious hanya untuk link YouTube. Instance publik sering mati /
 *   dibatasi — sebaiknya ganti dengan instance milik sendiri / yang stabil.
 *
 * JOB_MAX_RETRIES=3                 Berapa kali seluruh rantai diulang setelah gagal pertama.
 * JOB_RETRY_DELAY_SECONDS=30        Jeda sebelum retry pertama.
 * JOB_RETRY_BACKOFF=2               Pengali jeda (30s → 60s → 120s …).
 * JOB_RETRY_MAX_DELAY_SECONDS=300   Batas atas jeda.
 *
 * ANTIBOT_NOTIFY_ADMIN=true
 *   Kabari admin (ADMIN_TELEGRAM_IDS) saat semua cookie diblokir / kedaluwarsa.
 *
 * Telegram (khusus admin = ADMIN_TELEGRAM_IDS): /cookies · /retry <job_id>
 */

import { envBool, envList, envNum, envText } from "@/lib/env-helpers";

// ─── STRATEGI ──────────────────────────────────────────────────────────
export const STRATEGY_IDS = ["ytdlp", "ytdlp_cookies", "cobalt", "piped", "invidious"] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  ytdlp: "yt-dlp",
  ytdlp_cookies: "yt-dlp + cookies",
  cobalt: "Cobalt API",
  piped: "Piped API",
  invidious: "Invidious API",
};

const DEFAULT_ORDER: StrategyId[] = ["ytdlp", "ytdlp_cookies", "cobalt", "piped", "invidious"];
const DEFAULT_PIPED = ["https://pipedapi.kavin.rocks"];
const DEFAULT_INVIDIOUS = ["https://inv.nadeko.net", "https://yewtu.be"];

// ─── GETTER KONFIGURASI ────────────────────────────────────────────────
export function isAntiBotEnabled(): boolean {
  return envBool("ANTIBOT_ENABLED", true);
}

export function isCookiesEnabled(): boolean {
  return envBool("YTDLP_COOKIES_ENABLED", true);
}

export function getCookieMaxSlots(): number {
  return Math.round(envNum("YTDLP_COOKIES_MAX_SLOTS", 5, 1, 50));
}

export function getCookieCooldownMinutes(): number {
  return envNum("YTDLP_COOKIES_COOLDOWN_MINUTES", 30, 1, 24 * 60);
}

export function getCookieMaxTries(): number {
  return Math.round(envNum("YTDLP_COOKIES_MAX_TRIES", 3, 1, 10));
}

export function getCookieTestUrl(): string {
  return envText("YTDLP_COOKIES_TEST_URL", "https://www.youtube.com/watch?v=jNQXAC9IVRw").trim();
}

export function isCookieLegacySyncEnabled(): boolean {
  return envBool("YTDLP_COOKIES_SYNC_LEGACY", true);
}

export function getProxy(): string {
  return envText("YTDLP_PROXY", "").trim();
}

export function getMaxHeight(): number {
  return Math.round(envNum("YTDLP_MAX_HEIGHT", 1080, 144, 2160));
}

export function getDownloadTimeoutMs(): number {
  return Math.round(envNum("YTDLP_DOWNLOAD_TIMEOUT_SECONDS", 600, 30, 3600)) * 1000;
}

export function getCobaltUrl(): string {
  return envText("YTDLP_FALLBACK_COBALT_URL", "").trim().replace(/\/+$/, "");
}

export function getCobaltApiKey(): string {
  return envText("YTDLP_FALLBACK_COBALT_API_KEY", "").trim();
}

export function getPipedUrls(): string[] {
  return envList("YTDLP_FALLBACK_PIPED_URL", DEFAULT_PIPED).map((u) => u.replace(/\/+$/, ""));
}

export function getInvidiousUrls(): string[] {
  return envList("YTDLP_FALLBACK_INVIDIOUS_URL", DEFAULT_INVIDIOUS).map((u) => u.replace(/\/+$/, ""));
}

/** Urutan strategi dari env (nilai tak dikenal dibuang, duplikat dibuang). */
export function getStrategyOrder(): StrategyId[] {
  const raw = envList("YTDLP_FALLBACK_ORDER", DEFAULT_ORDER as string[]);
  const out: StrategyId[] = [];
  for (const item of raw) {
    let id = item.trim().toLowerCase().replace(/[-+ ]/g, "_");
    if (id === "ytdlp_cookie") id = "ytdlp_cookies";
    if ((STRATEGY_IDS as readonly string[]).includes(id) && !out.includes(id as StrategyId)) {
      out.push(id as StrategyId);
    }
  }
  return out.length ? out : [...DEFAULT_ORDER];
}

export function getMaxRetries(): number {
  return Math.round(envNum("JOB_MAX_RETRIES", 3, 0, 10));
}

export function getRetryBaseDelaySeconds(): number {
  return envNum("JOB_RETRY_DELAY_SECONDS", 30, 0, 600);
}

export function getRetryBackoff(): number {
  return envNum("JOB_RETRY_BACKOFF", 2, 1, 5);
}

export function getRetryMaxDelaySeconds(): number {
  return envNum("JOB_RETRY_MAX_DELAY_SECONDS", 300, 1, 1800);
}

/** Jeda sebelum retry ke-N (N mulai 1): base × backoff^(N-1), dibatasi batas atas. */
export function getRetryDelaySeconds(retryNumber: number): number {
  const d = getRetryBaseDelaySeconds() * Math.pow(getRetryBackoff(), Math.max(0, retryNumber - 1));
  return Math.min(getRetryMaxDelaySeconds(), Math.round(d));
}

export function isAdminNotifyEnabled(): boolean {
  return envBool("ANTIBOT_NOTIFY_ADMIN", true);
}

/** Ringkasan untuk dashboard / Telegram — TIDAK memuat rahasia (API key hanya status ada/tidak). */
export function getAntiBotConfigSummary() {
  return {
    enabled: isAntiBotEnabled(),
    cookiesEnabled: isCookiesEnabled(),
    cookieMaxSlots: getCookieMaxSlots(),
    cookieCooldownMinutes: getCookieCooldownMinutes(),
    cookieMaxTries: getCookieMaxTries(),
    cookieTestUrl: getCookieTestUrl(),
    legacySync: isCookieLegacySyncEnabled(),
    proxySet: !!getProxy(),
    maxHeight: getMaxHeight(),
    order: getStrategyOrder(),
    cobaltUrl: getCobaltUrl(),
    cobaltKeySet: !!getCobaltApiKey(),
    pipedUrls: getPipedUrls(),
    invidiousUrls: getInvidiousUrls(),
    maxRetries: getMaxRetries(),
    retryDelaySeconds: getRetryBaseDelaySeconds(),
    retryBackoff: getRetryBackoff(),
    retryMaxDelaySeconds: getRetryMaxDelaySeconds(),
    notifyAdmin: isAdminNotifyEnabled(),
  };
}

// =====================================================================
// 🩺 DIAGNOSIS ERROR
// =====================================================================
// Kode ditulis TANPA underscore/karakter Markdown supaya aman disisipkan di
// pesan error (tag "(ab:kode)") dan tetap terbaca setelah di-escape Telegram.
export type FailureCode =
  | "botcheck"
  | "ipblocked"
  | "cookiesinvalid"
  | "agerestricted"
  | "membersonly"
  | "private"
  | "unavailable"
  | "geoblocked"
  | "live"
  | "oom"
  | "diskfull"
  | "network"
  | "unknown";

export interface Diagnosis {
  code: FailureCode;
  emoji: string;
  title: string;
  cause: string;
  fix: string;
  /** true = layak di-retry otomatis (masalah sementara / bisa lolos lewat fallback). */
  autoRetry: boolean;
  /** true = langsung berhenti, tidak ada gunanya mencoba strategi lain. */
  fatal: boolean;
  /** true = admin perlu memperbarui cookie → tampilkan tombol 🍪 untuk admin. */
  needsCookie: boolean;
  /** Pola regex pada teks error mentah. URUTAN PENTING: pola di atas dicek lebih dulu. */
  patterns: RegExp[];
}

export const DIAGNOSES: Diagnosis[] = [
  {
    code: "agerestricted",
    emoji: "🔞",
    title: "Video dibatasi usia (Age-Restricted)",
    cause: "YouTube hanya mengizinkan akun yang login & sudah terverifikasi usianya untuk menonton video ini.",
    fix: "Admin perlu mengunggah cookie dari akun YouTube dewasa lewat /cookies. Tanpa cookie, video ini tidak bisa diproses.",
    autoRetry: false,
    fatal: false,
    needsCookie: true,
    patterns: [/age[- ]?restrict/i, /confirm your age/i, /inappropriate for some users/i, /age verification/i],
  },
  {
    code: "membersonly",
    emoji: "💎",
    title: "Video khusus Member (Members-Only)",
    cause: "Video ini hanya untuk member berbayar channel tersebut.",
    fix: "Tidak bisa diproses kecuali akun pada cookie adalah member channel itu. Pilih video publik lain.",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [/members[- ]only/i, /join this channel/i, /available to this channel'?s members/i],
  },
  {
    code: "private",
    emoji: "🔒",
    title: "Video Private",
    cause: "Video disetel private oleh pemiliknya.",
    fix: "Minta pemilik mengubahnya menjadi Unlisted/Public, lalu kirim ulang linknya.",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [/private video/i, /this video is private/i],
  },
  {
    code: "live",
    emoji: "🔴",
    title: "Siaran langsung / premiere belum selesai",
    cause: "Video masih live atau jadwal tayangnya belum dimulai.",
    fix: "Tunggu siaran selesai (rekaman tersedia), lalu kirim ulang linknya.",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [/live event will begin/i, /premieres in/i, /this live event/i, /is live\b/i, /live stream recording is not available/i],
  },
  {
    code: "unavailable",
    emoji: "🚫",
    title: "Video tidak tersedia",
    cause: "Video sudah dihapus, akun penguploadnya ditutup, atau linknya salah.",
    fix: "Periksa kembali link video di browser. Kalau memang sudah hilang, tidak ada yang bisa dilakukan.",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [
      /video unavailable/i,
      /has been removed/i,
      /account associated with this video has been terminated/i,
      /no longer available/i,
      /does not exist/i,
      /incomplete youtube id/i,
      /is not a valid url/i,
      /unsupported url/i,
    ],
  },
  {
    code: "geoblocked",
    emoji: "🌍",
    title: "Video diblokir di wilayah server",
    cause: "Pemilik video membatasi negara tertentu dan lokasi server Railway termasuk yang diblokir.",
    fix: "Atur proxy di lokasi yang diizinkan (YTDLP_PROXY) atau ganti region service Railway.",
    autoRetry: false,
    fatal: false,
    needsCookie: false,
    patterns: [/not available in your country/i, /geo[- ]?restrict/i, /blocked it in your country/i, /who has blocked it/i],
  },
  {
    code: "cookiesinvalid",
    emoji: "🍪",
    title: "Cookie YouTube kedaluwarsa / tidak valid",
    cause: "YouTube menolak cookie yang tersimpan (sesi logout atau cookie dirotasi oleh YouTube).",
    fix: "Admin: ekspor cookies.txt baru dari browser (sesi incognito, lalu tutup) dan kirim lewat /cookies.",
    autoRetry: true,
    fatal: false,
    needsCookie: true,
    patterns: [/cookies.*(no longer valid|are expired|have expired|invalid)/i, /account cookies are no longer valid/i],
  },
  {
    code: "botcheck",
    emoji: "🤖",
    title: "YouTube meminta verifikasi bot (IP diblokir)",
    cause: "“Sign in to confirm you’re not a bot” — IP datacenter Railway terdeteksi sebagai bot oleh YouTube.",
    fix: "Admin: kirim cookies.txt segar lewat /cookies, atau pasang YTDLP_PROXY / YTDLP_FALLBACK_COBALT_URL di Railway Variables.",
    autoRetry: true,
    fatal: false,
    needsCookie: true,
    patterns: [/confirm you.?re not a bot/i, /sign in to confirm/i, /use --cookies-from-browser or --cookies/i, /captcha/i],
  },
  {
    code: "ipblocked",
    emoji: "⛔",
    title: "IP server diblokir (HTTP 403 / 429)",
    cause: "Server video menolak koneksi dari IP Railway (HTTP 403 Forbidden atau 429 Too Many Requests).",
    fix: "Biasanya sementara — bot mencoba ulang otomatis. Untuk solusi tetap: cookie baru (/cookies), YTDLP_PROXY, atau Cobalt (YTDLP_FALLBACK_COBALT_URL).",
    autoRetry: true,
    fatal: false,
    needsCookie: true,
    patterns: [/http error 403/i, /403:? forbidden/i, /\b403\b.*forbidden/i, /http error 429/i, /too many requests/i, /rate[- ]?limit/i, /ip.*(blocked|banned)/i],
  },
  {
    code: "diskfull",
    emoji: "💾",
    title: "Disk server penuh",
    cause: "Ruang penyimpanan sementara di server habis (ENOSPC).",
    fix: "Tunggu file lama dibersihkan atau restart service Railway; hindari memproses banyak video bersamaan.",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [/enospc/i, /no space left/i, /disk (is )?full/i],
  },
  {
    code: "oom",
    emoji: "🧠",
    title: "Memori server habis (FFmpeg OOM)",
    cause: "Proses FFmpeg dihentikan sistem karena RAM container tidak cukup (exit 137 / Killed).",
    fix: "Naikkan RAM service Railway, kurangi MAX_CLIPS / durasi klip, atau matikan efek berat (Auto-Reframe, subtitle, zoom).",
    autoRetry: false,
    fatal: true,
    needsCookie: false,
    patterns: [/out of memory/i, /cannot allocate memory/i, /\bENOMEM\b/i, /\bkilled\b/i, /SIGKILL/i, /exit code 137/i, /code:? ?137/i, /signal:? ?9\b/i, /ffmpeg.*(oom|memory)/i],
  },
  {
    code: "network",
    emoji: "📡",
    title: "Gangguan jaringan / timeout",
    cause: "Koneksi ke server video terputus atau melewati batas waktu.",
    fix: "Biasanya sementara — bot mencoba ulang otomatis. Kalau berulang, coba lagi beberapa menit kemudian.",
    autoRetry: true,
    fatal: false,
    needsCookie: false,
    patterns: [/etimedout/i, /econnreset/i, /enotfound/i, /econnrefused/i, /eai_again/i, /timed? ?out/i, /timeout/i, /network is unreachable/i, /connection (reset|refused|aborted)/i, /temporary failure in name resolution/i, /socket hang up/i, /fetch failed/i],
  },
];

const UNKNOWN_DIAGNOSIS: Diagnosis = {
  code: "unknown",
  emoji: "❓",
  title: "Error tidak dikenali",
  cause: "Penyebab pasti belum terdeteksi dari pesan error.",
  fix: "Coba lagi dengan tombol di bawah. Jika terus gagal, lihat log Railway atau hubungi admin.",
  autoRetry: true,
  fatal: false,
  needsCookie: false,
  patterns: [],
};

export function getDiagnosisByCode(code: string): Diagnosis {
  return DIAGNOSES.find((d) => d.code === code) ?? UNKNOWN_DIAGNOSIS;
}

/**
 * Menentukan diagnosis dari teks error mentah. Tag "(ab:kode)" (ditulis
 * downloader) diprioritaskan, selain itu dicocokkan lewat pola regex.
 */
export function diagnoseError(rawMessage: string | null | undefined): Diagnosis {
  const text = String(rawMessage ?? "");
  const tag = text.match(/\(ab:([a-z]+)\)/i);
  if (tag) {
    const found = DIAGNOSES.find((d) => d.code === tag[1].toLowerCase());
    if (found) return found;
  }
  for (const d of DIAGNOSES) {
    if (d.patterns.some((p) => p.test(text))) return d;
  }
  return UNKNOWN_DIAGNOSIS;
}
