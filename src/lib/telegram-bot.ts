import { Bot, Context, InlineKeyboard, InputFile } from "grammy";
import { db } from "@/db";
import { clipJobs, youtubeTokens, userSettings, ClipResult } from "@/db/schema";
import { eq, desc } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { detectPlatform } from "@/lib/video-processor";
import { getAuthUrl } from "@/lib/youtube-oauth";
import { messages, getPlatformEmoji, formatDuration } from "@/lib/bot-messages";
import { processJob, processClipsOnly, publishJobClips } from "@/lib/job-processor";
import { TelegramProgressTracker } from "@/lib/telegram-progress-tracker";
// 🗓️ Scheduler / Queue Posting (BARU!) — import terpisah, tidak mengubah import di atas.
import { isSchedulerEnabled } from "@/lib/scheduler-config";
import {
  getOptimalSlots,
  createScheduledUpload,
  formatScheduleLabel,
  parseCustomScheduleInput,
  getPendingScheduledUploadsForUser,
  cancelScheduledUpload,
} from "@/lib/scheduler";
import {
  getAspectRatioMode,
  getModeLabel,
  getThumbnailConfig,
  getThumbnailModeLabel,
  getWatermarkConfig,
  getWatermarkPositionLabel,
  getIntroOutroConfig,
  getZoomEffectConfig,
  getZoomEffectLabel,
  getMaxClipsConfig,
  getDefaultClipDuration,
  getDurationRange,
  CLIP_DURATION_OPTIONS,
  isValidClipDuration,
} from "@/lib/video-config";
import {
  getDriveAuthUrl,
  getDriveStatus,
  setDriveAutoUpload,
  setDriveFolder,
  resetDriveFolder,
  disconnectDrive,
  isDriveConfigured,
} from "@/lib/drive-uploader";
import { setNichePrompt, clearNichePrompt } from "@/lib/user-settings";
// 📈 AI Analytics & Feedback Loop (BARU!) — import terpisah, tidak mengubah import di atas.
import { registerAnalyticsCommands } from "@/lib/analytics-telegram";
import { registerAutoPruneCommands } from "@/lib/auto-prune-telegram"; // ✂️ Auto-Prune Klip Gagal (BARU!)
// 🛡️ Source Credit & Copyright Guard (BARU!) — import terpisah, tidak mengubah import di atas.
import { registerSourceGuardCommands, SOURCE_GUARD_HELP } from "@/lib/source-guard-telegram";
import { registerClaimMonitorCommands, CLAIM_MONITOR_HELP } from "@/lib/claim-monitor-telegram"; // 🚨 Post-Upload Claim Monitor (BARU!)
import { registerCostCommands, guardAiBudget, COST_HELP } from "@/lib/cost-telegram"; // 💰 Cost Tracker (BARU!)
// 🎯 Boundary/Loop + ✂️ Smart Cut + 🔎 SEO + 📚 Playlist + 📝 /description (BARU!) — lihat src/lib/clip-features-telegram.ts
import { registerClipFeatureCommands, CLIP_FEATURES_HELP } from "@/lib/clip-features-telegram";
import { NICHE_PRESETS, getNichePromptLabel, getDefaultNichePrompt } from "@/lib/niche-prompt";
import {
  getDuplicateFilterConfig,
  getDuplicateFilterScopeLabel,
} from "@/lib/duplicate-filter-config";
import { getDuplicateFilterStats } from "@/lib/duplicate-filter";
// 🎯 Auto-Reframe Speaker Tracking (BARU!) — import terpisah, tidak mengubah import di atas.
import { getAutoReframeConfig, getAutoReframeBackendLabel } from "@/lib/reframe-config";
import fs from "fs";
// 💬 Subtitle / Caption Burn-In (BARU!) — import terpisah, tidak mengubah import di atas.
import {
  SUBTITLE_STYLES,
  SUBTITLE_ANIMATIONS,
  SUBTITLE_POSITIONS,
  STYLE_PRESETS,
  getSubtitleConfig,
  getSubtitleStyleLabel,
  getSubtitlePositionLabel,
  isValidSubtitleStyle,
  isValidSubtitleAnimation,
  type SubtitleStyle,
  type SubtitleAnimation,
} from "@/lib/subtitle-config";
import { renderSubtitlePreview } from "@/lib/subtitle-burner";
// 🪝 AI Hook Overlay (BARU!) — import terpisah, tidak mengubah import di atas.
import { getHookConfig, HOOK_STYLES, HOOK_STYLE_PRESETS, getHookStyleLabel } from "@/lib/hook-config";
// 🎞️ Format Transformatif (BARU!) — import terpisah, tidak mengubah import di atas.
import { buildTransformInfoMessage } from "@/lib/transform-telegram";
// 💬 Auto-First Comment (BARU!) — import terpisah, tidak mengubah import di atas.
import {
  isAutoCommentEnabled,
  getAutoCommentStyle,
  getAutoCommentStyleLabel,
  getAutoCommentSuffix,
  getAutoCommentMaxChars,
  getAutoCommentAllowedPrivacy,
  getAutoCommentRetries,
  getAutoCommentDelaySeconds,
  isCommentPinLinkEnabled,
  isCommentFallbackEnabled,
  AUTO_COMMENT_STYLES,
  AUTO_COMMENT_STYLE_PRESETS,
  AUTO_COMMENT_EXAMPLES,
} from "@/lib/auto-comment-config";
// 📡 Auto-Monitor Channel/Playlist (BARU!) — import terpisah, tidak mengubah import di atas.
import {
  addMonitor,
  listMonitorsForUser,
  removeMonitor,
  setMonitorEnabled,
  setMonitorInterval,
  setMonitorAutoUpload,
  countMonitorsForUser,
} from "@/lib/channel-monitor";
import { isChannelMonitorEnabled, getMaxMonitorsPerUser } from "@/lib/channel-monitor-config";

// 🛠️ Admin Panel (BARU!) — import terpisah, tidak mengubah import di atas. Lihat src/lib/admin-telegram.ts
import { registerAdminGuard, registerAdminCommands, guardJobQuota } from "@/lib/admin-telegram";
import { reportError } from "@/lib/admin-notify";
// 🛡️ Anti-Bot Downloader, Cookie Rotator & Auto-Retry (BARU!) — /cookies, /retry, diagnosis error + tombol Coba Lagi.
import { registerAntiBotCommands, reportDiagnosedError, ANTIBOT_HELP } from "@/lib/antibot-telegram";

const token = process.env.TELEGRAM_BOT_TOKEN || "placeholder_token_for_build";
export const bot = new Bot(token);

// 🛠️ Admin Panel (BARU!) — middleware paling awal: catat user & blokir user yang diban.
registerAdminGuard(bot);

const URL_REGEX =
  /https?:\/\/(www\.)?(youtube\.com\/watch|youtu\.be|youtube\.com\/shorts|facebook\.com\/(watch|video)|fb\.watch|tiktok\.com\/@[^/]+\/video|instagram\.com\/(reel|p|tv))[^\s]*/i;

// ===== COMMANDS =====
bot.command("start", async (ctx) => {
  await ensureUserSettings(ctx.from?.id?.toString() || "");
  await ctx.reply(messages.welcome, {
    parse_mode: "Markdown",
    reply_markup: new InlineKeyboard()
      .text("🎬 Cara Pakai", "help")
      .text("🔗 Hubungkan YouTube", "connect")
      .row()
      .text("⚙️ Pengaturan", "settings")
      .text("📋 Riwayat", "history")
      .row()
      .text("☁️ Google Drive", "drive_menu")
      .text("📡 Auto-Monitor", "monitors_menu"),
  });
});

bot.command("help", async (ctx) => {
  await ctx.reply(messages.help + DRIVE_HELP + MONITOR_HELP + AUTOCOMMENT_HELP + SOURCE_GUARD_HELP + CLAIM_MONITOR_HELP + COST_HELP + CLIP_FEATURES_HELP + ANTIBOT_HELP, { parse_mode: "Markdown" });
});

bot.command("connect", async (ctx) => {
  await handleConnect(ctx);
});

bot.command("disconnect", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  await db.delete(youtubeTokens).where(eq(youtubeTokens.telegramUserId, userId));
  await db
    .update(userSettings)
    .set({ youtubeConnected: false, updatedAt: new Date() })
    .where(eq(userSettings.telegramUserId, userId));
  await ctx.reply("✅ Akun YouTube berhasil diputus.");
});

bot.command("status", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;

  const userJobs = await db
    .select()
    .from(clipJobs)
    .where(eq(clipJobs.telegramUserId, userId))
    .orderBy(desc(clipJobs.createdAt))
    .limit(5);

  if (!userJobs.length) {
    await ctx.reply("📊 Belum ada riwayat pemrosesan video.");
    return;
  }

  let msg = "📊 *Status Pemrosesan Terakhir:*\n\n";
  userJobs.forEach((job) => {
    const statusEmoji =
      job.status === "done"
        ? "✅"
        : job.status === "clips_ready"
        ? "🎬"
        : job.status === "error"
        ? "❌"
        : "⏳";

    // Membersihkan karakter khusus agar Markdown Telegram tidak Error 400
    const safeError = job.errorMessage
      ? job.errorMessage.replace(/[_*[\]()~`>#+\-=|{}.!]/g, "")
      : "";

    msg += `${statusEmoji} *Video*\n`;
    msg += `Status: \`${job.status}\`\n`;
    if (safeError) {
      msg += `Error: ${safeError}\n`;
    }
    msg += `Waktu: ${new Date(job.createdAt).toLocaleString("id-ID")}\n\n`;
  });

  await ctx.reply(msg, { parse_mode: "Markdown" });
});

bot.command("settings", async (ctx) => {
  await handleSettings(ctx);
});

bot.command("history", async (ctx) => {
  await handleHistory(ctx);
});

bot.command("cancel", async (ctx) => {
  await ctx.reply("⛔ Proses tidak bisa dibatalkan secara manual. Tunggu hingga selesai atau error.");
});

// ===== /clips — INFO & CARA UBAH JUMLAH KLIP (BARU!) =====
bot.command("clips", async (ctx) => {
  const envMax = getMaxClipsConfig();
  const userId = ctx.from?.id?.toString();
  let userMax = envMax;
  if (userId) {
    const rows = await db.select().from(userSettings).where(eq(userSettings.telegramUserId, userId));
    userMax = rows[0]?.maxClips ?? envMax;
  }

  await ctx.reply(
    `✂️ *Konfigurasi Jumlah Klip AutoClip:*\n\n` +
    `Aktif (env \`MAX_CLIPS\`): *${envMax} klip*\n` +
    `Setting akunmu: *${userMax} klip*\n\n` +
    `*Cara Ubah (2 metode):*\n\n` +
    `*1️⃣ Railway Variables (global, semua user):*\n` +
    `  Set variabel \`MAX_CLIPS\` di Railway Dashboard\n` +
    `  Contoh: \`MAX_CLIPS=5\`   5 klip per video\n` +
    `• Rentang valid: \`1\` sampai \`10\`\n` +
    `• Tidak perlu redeploy — langsung berlaku\n\n` +
    `*2️⃣ Per-akun via /settings (tombol di bawah):*\n` +
    `• Tekan tombol jumlah klip yang diinginkan\n` +
    `• Berlaku untuk akun Telegram kamu saja\n\n` +
    `📋 *Semua nilai yang tersedia:*\n` +
    `• 1 klip — cepat, 1 momen terbaik\n` +
    `• 2 klip — standar minimal\n` +
    `• 3 klip — sebelumnya default\n` +
    `• 4 klip — lebih banyak pilihan\n` +
    `• *5 klip — default baru ⭐*\n` +
    `• 6-10 klip — maksimal (butuh lebih lama)\n\n` +
    `💡 ENV var \`MAX_CLIPS\` selalu override setting per-akun.`,
    {
      parse_mode: "Markdown",
      reply_markup: new InlineKeyboard()
        .text("1️⃣", "set_clips_1")
        .text("2️⃣", "set_clips_2")
        .text("3️⃣", "set_clips_3")
        .text("4️⃣", "set_clips_4")
        .text("5️⃣", "set_clips_5")
        .row()
        .text("6 klip", "set_clips_6")
        .text("7 klip", "set_clips_7")
        .text("8 klip", "set_clips_8")
        .text("9 klip", "set_clips_9")
        .text("10 klip", "set_clips_10"),
    }
  );
});

// ===== /duration — PILIH DURASI KLIP TETAP (BARU!) =====
// Sebelumnya durasi klip otomatis 15-40 detik. Sekarang user bisa memilih
// durasi tetap dari daftar di CLIP_DURATION_OPTIONS (src/lib/video-config.ts).
bot.command("duration", async (ctx) => {
  await handleDuration(ctx);
});

async function handleDuration(ctx: Context) {
  const envDuration = getDefaultClipDuration();
  const userId = ctx.from?.id?.toString();
  let userDuration: number = envDuration;
  if (userId) {
    const rows = await db.select().from(userSettings).where(eq(userSettings.telegramUserId, userId));
    userDuration = rows[0]?.clipDuration ?? envDuration;
  }

  const keyboard = new InlineKeyboard();
  CLIP_DURATION_OPTIONS.forEach((d) => {
    const label = d === userDuration ? `✅ ${d}s` : `${d} detik`;
    keyboard.text(label, `set_duration_${d}`);
  });

  await ctx.reply(
    `⏱ *Konfigurasi Durasi Klip:*\n\n` +
      `Aktif (env \`CLIP_DURATION\`): *${envDuration} detik*\n` +
      `Setting akunmu: *${userDuration} detik*\n\n` +
      `*Cara Ubah (2 metode):*\n\n` +
      `*1️⃣ Railway Variables (global, semua user):*\n` +
      `  Set variabel \`CLIP_DURATION\` di Railway Dashboard\n` +
      `  Contoh: \`CLIP_DURATION=20\`   klip 20 detik\n` +
      `• Nilai valid: \`${CLIP_DURATION_OPTIONS.join("\`, \`")}\`\n` +
      `• Tidak perlu redeploy — langsung berlaku\n\n` +
      `*2️⃣ Per-akun via /settings atau /duration (tombol di bawah):*\n` +
      `• Tekan tombol durasi yang diinginkan\n` +
      `• Berlaku untuk akun Telegram kamu saja\n\n` +
      `📋 *Pilihan durasi tersedia:*\n` +
      CLIP_DURATION_OPTIONS.map((d) => `• ${d} detik`).join("\n") +
      `\n\n💡 ENV var \`CLIP_DURATION\` jadi default untuk user baru; setting akun selalu dipakai setelah dipilih.`,
    {
      parse_mode: "Markdown",
      reply_markup: keyboard,
    }
  );
}

// ===== /niche — CUSTOM NICHE PROMPT (BARU!) =====
// User bisa set prompt khusus untuk mengarahkan AI Analysis, misal:
//   /niche fokus ke momen lucu
//   /niche fokus ke insight bisnis
//   /niche reset        ← kembali ke default
// Preset cepat & aturan validasi ada di src/lib/niche-prompt.ts — gampang diubah.
bot.command("niche", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const arg = (ctx.match || "").toString().trim();

  if (!arg) {
    await sendNicheMenu(ctx);
    return;
  }

  if (/^(reset|off|default|hapus|matikan)$/i.test(arg)) {
    await clearNichePrompt(userId);
    const fallback = getDefaultNichePrompt();
    await ctx.reply(
      `↩️ Niche prompt direset.\n\n` +
        (fallback
          ? `AI sekarang memakai default global: *"${fallback}"*`
          : `AI sekarang memilih momen viral secara umum (tanpa arahan khusus).`),
      { parse_mode: "Markdown" }
    );
    return;
  }

  const saved = await setNichePrompt(userId, arg);
  await ctx.reply(
    `✅ *Niche Prompt diset!*\n\n` +
      `AI Analysis sekarang akan diarahkan dengan fokus:\n*"${saved}"*\n\n` +
      `💡 Berlaku untuk video berikutnya yang kamu kirim. Reset kapan saja dengan \`/niche reset\`.`,
    { parse_mode: "Markdown" }
  );
});

async function sendNicheMenu(ctx: Context) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const rows = await db.select().from(userSettings).where(eq(userSettings.telegramUserId, userId));
  const current = rows[0]?.nichePrompt ?? null;

  const keyboard = new InlineKeyboard();
  NICHE_PRESETS.forEach((preset, i) => {
    keyboard.text(`${preset.emoji} ${preset.label}`, `niche_preset_${i}`);
    if (i % 2 === 1) keyboard.row();
  });
  keyboard.row().text("↩️ Reset ke Default", "niche_reset");

  await ctx.reply(
    `🎯 *Custom Niche Prompt*\n\n` +
      `Arahkan AI Analysis supaya fokus memilih momen sesuai niche kontenmu, ` +
      `misal "fokus ke momen lucu" atau "fokus ke insight bisnis".\n\n` +
      `Status saat ini: *${getNichePromptLabel(current)}*\n\n` +
      `*Cara mengatur:*\n` +
      `• Pilih salah satu preset di bawah, atau\n` +
      `• Kirim \`/niche <prompt bebas>\`\n` +
      `  Contoh: \`/niche fokus ke insight bisnis\`\n` +
      `• Kembali ke default: \`/niche reset\`\n\n` +
      `💡 Admin juga bisa set default global untuk semua user via Railway Variables: \`DEFAULT_NICHE_PROMPT\`.`,
    { parse_mode: "Markdown", reply_markup: keyboard }
  );
}

bot.callbackQuery(/^niche_preset_(\d+)$/, async (ctx) => {
  const userId = ctx.from.id.toString();
  const preset = NICHE_PRESETS[parseInt(ctx.match[1], 10)];
  if (!preset) {
    await ctx.answerCallbackQuery("❌ Preset tidak ditemukan");
    return;
  }
  const saved = await setNichePrompt(userId, preset.prompt);
  await ctx.answerCallbackQuery(`✅ Niche diset: ${preset.label}`);
  await ctx.editMessageText(
    `✅ *Niche Prompt diset ke "${preset.label}"!*\n\n` +
      `AI Analysis sekarang akan diarahkan dengan fokus:\n*"${saved}"*\n\n` +
      `💡 Ubah lagi kapan saja lewat /niche.`,
    { parse_mode: "Markdown" }
  );
});

bot.callbackQuery("niche_reset", async (ctx) => {
  const userId = ctx.from.id.toString();
  await clearNichePrompt(userId);
  const fallback = getDefaultNichePrompt();
  await ctx.answerCallbackQuery("↩️ Niche direset");
  await ctx.editMessageText(
    `↩️ Niche prompt direset.\n\n` +
      (fallback
        ? `AI sekarang memakai default global: *"${fallback}"*`
        : `AI sekarang memilih momen viral secara umum (tanpa arahan khusus).`),
    { parse_mode: "Markdown" }
  );
});

bot.callbackQuery("niche_menu", async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendNicheMenu(ctx);
});

// 📈 AI Analytics & Feedback Loop (BARU!) — /analytics (laporan performa + Smart Learning).
// Lihat src/lib/analytics-telegram.ts. Dimatikan lewat ANALYTICS_ENABLED=false.
registerAnalyticsCommands(bot);
registerAutoPruneCommands(bot); // ✂️ /prune + tombol Sembunyikan/Hapus/Pertahankan (BARU!)
registerSourceGuardCommands(bot); // 🛡️ /sourceguard & /whitelist (BARU!)
registerClaimMonitorCommands(bot); // 🚨 /claims & /blacklist + tombol Hapus/Private/Abaikan (BARU!)
registerCostCommands(bot); // 💰 /cost — biaya AI per job & per user + batas harian (BARU!)
registerClipFeatureCommands(bot); // 🎯 /boundary /loop · ✂️ /smartcut · 🔎 /seo · 📚 /playlist · 📝 /description (BARU!)
// 🛡️ /cookies (upload & cek cookie YouTube, admin) + /retry <job_id> (BARU!) — wajib sebelum handler "message:text" link video.
registerAntiBotCommands(bot, { runJob: (ctx, jobId) => processJobWithUpdates(ctx, jobId, true) });
registerAdminCommands(bot); // 🛠️ /admin & /broadcast — khusus ADMIN_TELEGRAM_IDS (BARU!)

// 🧹 Duplicate/Repetitive Clip Filter (BARU!) — info read-only, konfigurasi
// via Railway Variables. Lihat src/lib/duplicate-filter-config.ts.
bot.command("dupfilter", async (ctx) => {
  const cfg = getDuplicateFilterConfig();
  const stats = await getDuplicateFilterStats();
  await ctx.reply(
    `🧹 *Duplicate/Repetitive Clip Filter*\n\n` +
      `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
      `Cakupan pembanding: *${getDuplicateFilterScopeLabel(cfg.scope)}* (\`${cfg.scope}\`)\n` +
      `Ambang kemiripan teks: ${Math.round(cfg.textThreshold * 100)}%\n` +
      `Ambang overlap waktu: ${Math.round(cfg.timeOverlapThreshold * 100)}%\n` +
      `Lookback: ${cfg.lookbackDays === 0 ? "tanpa batas" : `${cfg.lookbackDays} hari terakhir`}\n\n` +
      `📊 Total klip disaring (semua user): *${stats.totalSkipped}*\n` +
      `📊 Total sidik jari klip tersimpan: *${stats.totalFingerprints}*\n\n` +
      `Fitur ini otomatis mencegah AutoClip membuat klip dengan konten mirip/berulang ` +
      `ketika source video yang sama diproses lebih dari sekali.\n\n` +
      `*Cara Ubah (Railway Variables):*\n` +
      `• \`DUPLICATE_FILTER_ENABLED\` = \`true\` / \`false\`\n` +
      `• \`DUPLICATE_FILTER_SCOPE\` = \`source\` | \`user\` | \`global\`\n` +
      `• \`DUPLICATE_FILTER_TEXT_THRESHOLD\` = \`0.0\` sampai \`1.0\` (default 0.72)\n` +
      `• \`DUPLICATE_FILTER_TIME_OVERLAP_THRESHOLD\` = \`0.0\` sampai \`1.0\` (default 0.6)\n` +
      `• \`DUPLICATE_FILTER_LOOKBACK_DAYS\` = jumlah hari, \`0\` = tanpa batas (default 30)`,
    { parse_mode: "Markdown" }
  );
});

bot.command("jadwal", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const pending = await getPendingScheduledUploadsForUser(userId);
  if (!pending.length) {
    await ctx.reply("🗓 Belum ada video yang dijadwalkan.");
    return;
  }
  let msg = "🗓 *Antrean Jadwal Upload Anda:*\n\n";
  pending.forEach((p, i) => {
    msg += `${i + 1}. Waktu: ${formatScheduleLabel(new Date(p.scheduledAt))} (Mode: ${p.mode})\n`;
  });
  await ctx.reply(msg, { parse_mode: "Markdown" });
});

// ===== INFO COMMANDS =====
bot.command("mode", async (ctx) => {
  const currentMode = getAspectRatioMode();
  const modeLabel = getModeLabel(currentMode);
  await ctx.reply(
    `📐 *Mode Aspect Ratio 9:16 Aktif:*\n\n` +
    `Mode: *${modeLabel}* (\`${currentMode}\`)\n\n` +
    `*Semua Mode:*\n` +
    `• \`blur\` → 🌀 Background blur (REKOMENDASI)\n` +
    `• \`crop\` → ✂️ Center crop\n` +
    `• \`pad\` → ⬛ Black bars\n` +
    `• \`stretch\` → ↔️ Stretch paksa\n` +
    `• \`none\` → 📐 Original ratio\n\n` +
    `Ubah: set \`ASPECT_RATIO_MODE=blur\` di Railway Variables`,
    { parse_mode: "Markdown" }
  );
});

bot.command("thumbnail", async (ctx) => {
  const cfg = getThumbnailConfig();
  const modeLabel = getThumbnailModeLabel(cfg.mode);
  await ctx.reply(
    `🖼 *Konfigurasi Thumbnail:*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Mode: *${modeLabel}* (\`${cfg.mode}\`)\n` +
    `Kualitas: ${cfg.quality}/31\n` +
    `Resolusi: ${cfg.width}×${cfg.height === 0 ? "auto" : cfg.height}\n\n` +
    `*Cara Ubah (Railway Variables):*\n` +
    `• \`THUMBNAIL_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`THUMBNAIL_MODE\` = \`middle\` | \`best\` | \`start\` | \`custom\`\n` +
    `• \`THUMBNAIL_QUALITY\` = \`1\` sampai \`31\`\n` +
    `• \`THUMBNAIL_WIDTH\` = lebar (default: 1280)\n` +
    `• \`THUMBNAIL_HEIGHT\` = tinggi (default: 720)\n` +
    `• \`THUMBNAIL_OFFSET_SECONDS\` = detik (untuk mode custom)`,
    { parse_mode: "Markdown" }
  );
});

bot.command("watermark", async (ctx) => {
  const cfg = getWatermarkConfig();
  const posLabel = getWatermarkPositionLabel(cfg.position);
  await ctx.reply(
    `💧 *Konfigurasi Watermark:*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Teks: \`${cfg.text}\`\n` +
    `Posisi: *${posLabel}* (\`${cfg.position}\`)\n` +
    `Font Size: ${cfg.fontSize}px\n` +
    `Warna: ${cfg.color} (opacity: ${cfg.opacity})\n` +
    `Kotak: ${cfg.box ? "✅ Ada" : "❌ Tidak"}\n` +
    (cfg.imagePath ? `Gambar: \`${cfg.imagePath}\`\n` : "") +
    `\n*Cara Ubah (Railway Variables):*\n` +
    `• \`WATERMARK_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`WATERMARK_TEXT\` = \`@NamaChannel\` ← *teks watermark Anda*\n` +
    `• \`WATERMARK_POSITION\` = \`topleft\` | \`topright\` | \`bottomleft\` | \`bottomright\` | \`center\`\n` +
    `• \`WATERMARK_FONT_SIZE\` = ukuran font (default: 32)\n` +
    `• \`WATERMARK_COLOR\` = \`white\` / \`yellow\` / \`#FF0000\`\n` +
    `• \`WATERMARK_OPACITY\` = \`0.0\` sampai \`1.0\` (default: 0.85)\n` +
    `• \`WATERMARK_BOX\` = \`true\` / \`false\` (kotak background)\n` +
    `• \`WATERMARK_BOX_COLOR\` = \`black@0.4\` (transparansi kotak)\n` +
    `• \`WATERMARK_IMAGE_PATH\` = path ke file logo PNG (opsional)\n` +
    `• \`WATERMARK_IMAGE_SCALE\` = \`0.15\` (skala gambar, 0.01-1.0)`,
    { parse_mode: "Markdown" }
  );
});

bot.command("zoom", async (ctx) => {
  const cfg = getZoomEffectConfig();
  const typeLabel = getZoomEffectLabel(cfg.type);
  await ctx.reply(
    `🔍 *Konfigurasi Zoom Effect pada Highlight:*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Mode: \`${cfg.mode}\` (auto/always/never)\n` +
    `Tipe: *${typeLabel}* (\`${cfg.type}\`)\n` +
    `Intensitas: ${cfg.intensity}× (1.0 = tidak zoom, 1.3 = kuat)\n` +
    `Durasi: ${cfg.duration} detik\n` +
    `Min Score (auto): ${cfg.minScore}/10\n\n` +
    `*Cara Ubah (Railway Variables):*\n` +
    `• \`ZOOM_EFFECT_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`ZOOM_EFFECT_MODE\` = \`auto\` | \`always\` | \`never\`\n` +
    `• \`ZOOM_EFFECT_TYPE\` = \`in\` | \`out\` | \`in-out\` | \`pulse\`\n` +
    `• \`ZOOM_EFFECT_INTENSITY\` = \`1.05\` (subtle) sampai \`1.3\` (strong)\n` +
    `• \`ZOOM_EFFECT_DURATION\` = durasi dalam detik (default: 2.0)\n` +
    `• \`ZOOM_EFFECT_MIN_SCORE\` = min viral score 1-10 (default: 7)`,
    { parse_mode: "Markdown" }
  );
});

// 🎯 Auto-Reframe Speaker Tracking (BARU!) — command terpisah, tidak
// mengubah command lain di atas. Lihat src/lib/reframe-config.ts untuk
// detail konfigurasi lengkap.
bot.command("autoreframe", async (ctx) => {
  const cfg = getAutoReframeConfig();
  const backendLabel = getAutoReframeBackendLabel(cfg.backend);
  await ctx.reply(
    `🎯 *Auto-Reframe Speaker Tracking:*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Backend deteksi wajah: *${backendLabel}*\n` +
    `Sample rate: ${cfg.sampleFps} fps\n` +
    `Smoothing: ${cfg.smoothing} (0=responsif, 0.95=sangat halus)\n` +
    `Padding wajah: ${cfg.padding}\n` +
    `Fallback kalau wajah tidak terdeteksi: \`${cfg.fallbackMode}\`\n\n` +
    `ℹ️ Fitur ini menggantikan *center crop statis* dengan crop dinamis ` +
    `yang mengikuti wajah/pembicara aktif — HANYA berlaku saat ` +
    `\`ASPECT_RATIO_MODE=crop\`.\n\n` +
    `*Cara Aktifkan (Railway Variables):*\n` +
    `• \`ASPECT_RATIO_MODE\` = \`crop\`\n` +
    `• \`AUTO_REFRAME_ENABLED\` = \`true\`\n\n` +
    `*Konfigurasi Lanjutan (opsional):*\n` +
    `• \`AUTO_REFRAME_BACKEND\` = \`opencv\` | \`none\`\n` +
    `• \`AUTO_REFRAME_SAMPLE_FPS\` = angka (default: 2)\n` +
    `• \`AUTO_REFRAME_SMOOTHING\` = 0.0-0.95 (default: 0.8)\n` +
    `• \`AUTO_REFRAME_PADDING\` = 0.0-1.5 (default: 0.35)\n` +
    `• \`AUTO_REFRAME_FALLBACK_MODE\` = \`blur\`|\`crop\`|\`pad\`|\`stretch\`|\`none\`\n\n` +
    `💡 Tidak ada wajah terdeteksi / backend error → otomatis fallback ke crop statis, proses tetap aman.`,
    { parse_mode: "Markdown" }
  );
});

// 💬 Subtitle / Caption Burn-In (BARU!) — command terpisah, tidak mengubah
// command lain di atas. Konfigurasi lengkap: src/lib/subtitle-config.ts
// (style baru cukup ditambah di STYLE_PRESETS).
async function sendSubtitlePreview(
  ctx: Context,
  style: SubtitleStyle,
  animation?: SubtitleAnimation
) {
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const cfg = getSubtitleConfig();
  const anim = animation || cfg.animation;
  const wait = await ctx.api.sendMessage(chatId, `⏳ Membuat preview style *${style}*...`, {
    parse_mode: "Markdown",
  });
  let file: string | undefined;
  try {
    file = await renderSubtitlePreview(style, animation ? { animation } : {});
    await ctx.api.sendVideo(chatId, new InputFile(file), {
      caption:
        `💬 *Preview Subtitle: ${STYLE_PRESETS[style].label}*\n` +
        `${STYLE_PRESETS[style].description}\n\n` +
        `Animasi: \`${anim}\` • Posisi: \`${cfg.position}\`\n` +
        `Warna: \`${cfg.color}\` • Highlight: \`${cfg.highlightColor}\`\n\n` +
        `Pakai style ini: set \`SUBTITLE_STYLE\` = \`${style}\` di Railway Variables`,
      parse_mode: "Markdown",
      width: 540,
      height: 960,
      supports_streaming: true,
    });
  } catch (err) {
    console.error("[subtitle] preview gagal:", err);
    await ctx.api.sendMessage(
      chatId,
      "❌ Preview gagal dibuat. Pastikan FFmpeg (dengan libass) terinstall di server."
    );
  } finally {
    try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
    try { await ctx.api.deleteMessage(chatId, wait.message_id); } catch { /* ignore */ }
  }
}

bot.command("subtitle", async (ctx) => {
  const tokens = String(ctx.match || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const styleArg = tokens.find((t) => isValidSubtitleStyle(t === "hormozi" ? "alex-hormozi" : t));
  const animArg = tokens.find((t) => isValidSubtitleAnimation(t));

  // /subtitle karaoke [pop|fade|none] → langsung kirim preview
  if (styleArg) {
    const style = (styleArg === "hormozi" ? "alex-hormozi" : styleArg) as SubtitleStyle;
    await sendSubtitlePreview(ctx, style, animArg as SubtitleAnimation | undefined);
    return;
  }

  const cfg = getSubtitleConfig();
  const kb = new InlineKeyboard();
  SUBTITLE_STYLES.forEach((st, i) => {
    kb.text(`${st === cfg.style ? "✅ " : ""}${STYLE_PRESETS[st].label}`, `sub_prev_${st}`);
    if (i % 2 === 1) kb.row();
  });

  await ctx.reply(
    `💬 *Subtitle / Caption Burn-In:*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Style: *${getSubtitleStyleLabel(cfg.style)}* (\`${cfg.style}\`)\n` +
    `Ukuran font: ${cfg.fontSize}px • Font: \`${cfg.font}\`\n` +
    `Warna: \`${cfg.color}\` • Highlight: \`${cfg.highlightColor}\`\n` +
    `Posisi: *${getSubtitlePositionLabel(cfg.position)}* (\`${cfg.position}\`)\n` +
    `Maks kata/baris: ${cfg.maxWordsPerLine}\n` +
    `Animasi: \`${cfg.animation}\`\n\n` +
    `*Style tersedia:*\n` +
    SUBTITLE_STYLES.map((st) => `• \`${st}\` → ${STYLE_PRESETS[st].description}`).join("\n") +
    `\n\n*Preview:* tekan tombol di bawah, atau ketik \`/subtitle karaoke\`, ` +
    `\`/subtitle alex-hormozi fade\`.\n\n` +
    `*Cara Ubah (Railway Variables):*\n` +
    `• \`SUBTITLE_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`SUBTITLE_STYLE\` = ${SUBTITLE_STYLES.map((x) => `\`${x}\``).join(" | ")}\n` +
    `• \`SUBTITLE_FONT_SIZE\` = ukuran dasar (default: 48)\n` +
    `• \`SUBTITLE_COLOR\` = \`white\` / \`#FFFFFF\`\n` +
    `• \`SUBTITLE_HIGHLIGHT_COLOR\` = \`yellow\` / \`#FFE500\`\n` +
    `• \`SUBTITLE_POSITION\` = ${SUBTITLE_POSITIONS.map((x) => `\`${x}\``).join(" | ")}\n` +
    `• \`SUBTITLE_MAX_WORDS_PER_LINE\` = 1-8 (default: 4)\n` +
    `• \`SUBTITLE_ANIMATION\` = ${SUBTITLE_ANIMATIONS.map((x) => `\`${x}\``).join(" | ")}\n\n` +
    `ℹ️ Subtitle memakai timestamp per kata dari Whisper (butuh \`OPENAI_API_KEY\` atau \`GROQ_API_KEY\`). ` +
    `Tanpa transkripsi, klip tetap dibuat tanpa subtitle.`,
    { parse_mode: "Markdown", reply_markup: kb }
  );
});

bot.callbackQuery(new RegExp(`^sub_prev_(${SUBTITLE_STYLES.join("|")})$`), async (ctx) => {
  const style = ctx.match[1] as SubtitleStyle;
  await ctx.answerCallbackQuery({ text: `Membuat preview ${style}...` });
  await sendSubtitlePreview(ctx, style);
});

// 🪝 AI Hook Overlay (BARU!) — command info terpisah. Konfigurasi lengkap:
// src/lib/hook-config.ts (env var HOOK_*), renderer: src/lib/hook-overlay.ts
bot.command("hook", async (ctx) => {
  const cfg = getHookConfig();
  await ctx.reply(
    `🪝 *AI Hook Overlay (Teks Pembuka):*\n\n` +
    `Status: ${cfg.enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Style: *${getHookStyleLabel(cfg.style)}* (\`${cfg.style}\`)\n` +
    `Durasi: ${cfg.duration} detik pertama\n` +
    `Font: ${cfg.fontSize}px • Warna: \`${cfg.color}\` • Latar: \`${cfg.bgColor}\`\n\n` +
    `*Style tersedia:*\n` +
    HOOK_STYLES.map((st) => `• \`${st}\` → ${HOOK_STYLE_PRESETS[st].description}`).join("\n") +
    `\n\n*Contoh hook AI:*\n` +
    `• "Kamu gak akan percaya apa yang terjadi selanjutnya..."\n` +
    `• "99% orang salah soal ini!"\n` +
    `• "Ini rahasia yang CEO gak mau kamu tahu"\n\n` +
    `*Cara Ubah (Railway Variables):*\n` +
    `• \`HOOK_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`HOOK_DURATION\` = detik (default: 2)\n` +
    `• \`HOOK_STYLE\` = ${HOOK_STYLES.map((x) => `\`${x}\``).join(" | ")}\n` +
    `• \`HOOK_FONT_SIZE\` = ukuran font (default: 56)\n` +
    `• \`HOOK_COLOR\` = \`white\` / \`#FFFFFF\`\n` +
    `• \`HOOK_BG_COLOR\` = \`#FF0000\`\n\n` +
    `ℹ️ Hook dibuat AI bersamaan dengan analisis momen viral, lalu di-render ke video lewat FFmpeg.`,
    { parse_mode: "Markdown" }
  );
});

// 🎞️ Format Transformatif (BARU!) — command info terpisah. Konfigurasi lengkap:
// src/lib/transform-config.ts (env var TRANSFORM_*), renderer: src/lib/transform-format.ts
bot.command("transform", async (ctx) => {
  await ctx.reply(buildTransformInfoMessage(), { parse_mode: "Markdown" });
});

// 💬 Auto-First Comment (BARU!) — command info terpisah. Konfigurasi lengkap:
// src/lib/auto-comment-config.ts (env var YOUTUBE_AUTO_COMMENT_*), logika posting:
// src/lib/auto-comment.ts
bot.command("autocomment", async (ctx) => {
  const enabled = isAutoCommentEnabled();
  const suffix = getAutoCommentSuffix();
  await ctx.reply(
    `💬 *Auto-First Comment (Pancingan Algoritma):*\n\n` +
    `Status: ${enabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    `Gaya: *${getAutoCommentStyleLabel()}* (\`${getAutoCommentStyle()}\`)\n` +
    `Maks panjang: ${getAutoCommentMaxChars()} karakter\n` +
    `Suffix: ${suffix ? `\`${suffix.replace(/`/g, "'")}\`` : "—"}\n` +
    `Video target: ${getAutoCommentAllowedPrivacy().join(", ")}\n` +
    `Percobaan: ${getAutoCommentRetries()}x • Jeda setelah upload: ${getAutoCommentDelaySeconds()} dtk\n` +
    `Komentar cadangan: ${isCommentFallbackEnabled() ? "✅" : "❌"} • Link untuk pin: ${isCommentPinLinkEnabled() ? "✅" : "❌"}\n\n` +
    `*Gaya tersedia:*\n` +
    AUTO_COMMENT_STYLES.map((st) => `• \`${st}\` → ${AUTO_COMMENT_STYLE_PRESETS[st].description}`).join("\n") +
    `\n\n*Contoh komentar:*\n` +
    AUTO_COMMENT_EXAMPLES.map((x) => `• "${mdEscape(x)}"`).join("\n") +
    `\n\n*Cara Ubah (Railway Variables):*\n` +
    `• \`YOUTUBE_AUTO_COMMENT_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`YOUTUBE_AUTO_COMMENT_STYLE\` = ${AUTO_COMMENT_STYLES.map((x) => `\`${x}\``).join(" | ")}\n` +
    `• \`YOUTUBE_AUTO_COMMENT_SUFFIX\` = teks tambahan (mis. Full video di channel @kamu)\n` +
    `• \`YOUTUBE_AUTO_COMMENT_PROMPT\` = arahan tambahan untuk AI\n\n` +
    `ℹ️ AI membuat komentar bersamaan dengan analisis klip, lalu bot memposting via \`commentThreads.insert\` setelah video terupload. ` +
    `Butuh izin baru: kirim /connect sekali lagi setelah fitur diaktifkan. ` +
    `YouTube API tidak bisa mem-pin otomatis — bot mengirim link komentar untuk kamu pin manual.`,
    { parse_mode: "Markdown" }
  );
});

bot.command("introoutro", async (ctx) => {
  const cfg = getIntroOutroConfig();
  await ctx.reply(
    `🎬 *Konfigurasi Intro / Outro Otomatis:*\n\n` +
    `*INTRO:*\n` +
    `Status: ${cfg.introEnabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    (cfg.introVideoPath ? `File: \`${cfg.introVideoPath}\`\n` : `Mode: Auto-generate (${cfg.introDuration}s)\n`) +
    `Teks: \`${cfg.introText}\`\n` +
    `Warna BG: \`${cfg.introColor}\`\n\n` +
    `*OUTRO:*\n` +
    `Status: ${cfg.outroEnabled ? "✅ Aktif" : "❌ Nonaktif"}\n` +
    (cfg.outroVideoPath ? `File: \`${cfg.outroVideoPath}\`\n` : `Mode: Auto-generate (${cfg.outroDuration}s)\n`) +
    `Teks: \`${cfg.outroText}\`\n` +
    `Warna BG: \`${cfg.outroColor}\`\n\n` +
    `*Cara Ubah (Railway Variables):*\n` +
    `• \`INTRO_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`INTRO_VIDEO_PATH\` = path ke file intro.mp4 (opsional)\n` +
    `• \`INTRO_DURATION\` = durasi intro otomatis dalam detik (default: 3)\n` +
    `• \`INTRO_TEXT\` = teks pada intro otomatis\n` +
    `• \`INTRO_COLOR\` = warna background (\`#000000\` = hitam)\n` +
    `• \`OUTRO_ENABLED\` = \`true\` / \`false\`\n` +
    `• \`OUTRO_VIDEO_PATH\` = path ke file outro.mp4 (opsional)\n` +
    `• \`OUTRO_DURATION\` = durasi outro otomatis dalam detik (default: 3)\n` +
    `• \`OUTRO_TEXT\` = teks pada outro (misal: \`Subscribe! 🔔\`)\n` +
    `• \`OUTRO_COLOR\` = warna background outro\n\n` +
    `💡 *Tips:* Jika tidak ada file video, intro/outro akan di-generate otomatis menggunakan FFmpeg dengan teks yang Anda set.`,
    { parse_mode: "Markdown" }
  );
});

// ===== GOOGLE DRIVE =====
const DRIVE_HELP =
  `\n\n☁️ *Google Drive (auto-upload)*\n` +
  `/drive — status & hubungkan akun\n` +
  `/drivefolder <link> — ganti folder tujuan\n` +
  `/driveon /driveoff — nyalakan/matikan auto-upload`;

// 📡 Auto-Monitor Channel/Playlist (BARU!) — teks bantuan terpisah, murni
// ditambahkan ke pesan /help yang sudah ada (lihat pemanggilannya di bawah),
// tidak mengubah isi `messages.help` / `DRIVE_HELP` sama sekali.
const MONITOR_HELP =
  `\n\n📡 *Auto-Monitor Channel/Playlist*\n` +
  `/monitor <link> — pantau channel/playlist, auto-clip tiap ada upload baru\n` +
  `/monitors — lihat & kelola daftar yang dipantau\n` +
  `/unmonitor <id> — berhenti memantau\n` +
  `/monitoron /monitoroff <id> — nyala/matikan sementara\n` +
  `/monitorinterval <id> <menit> — ubah jeda pengecekan\n` +
  `/monitorupload <id> on|off — atur auto-upload YouTube`;

// 💬 Auto-First Comment (BARU!) — teks bantuan terpisah, ditambahkan ke pesan /help.
const AUTOCOMMENT_HELP =
  `\n\n💬 *Auto-First Comment*\n` +
  `/autocomment — info komentar pancingan otomatis di video yang diupload`;

function mdEscape(text: string): string {
  return text.replace(/([_*`\[\]])/g, "\\$1");
}

async function sendDriveMenu(ctx: Context) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;

  if (!isDriveConfigured()) {
    await ctx.reply(
      `☁️ *Google Drive belum dikonfigurasi di server.*\n\n` +
        `Set variabel berikut di Railway:\n` +
        `• \`GOOGLE_CLIENT_ID\`\n• \`GOOGLE_CLIENT_SECRET\`\n• \`GOOGLE_REDIRECT_URI\`\n\n` +
        `Lalu aktifkan *Google Drive API* di Google Cloud Console.`,
      { parse_mode: "Markdown" }
    );
    return;
  }

  const st = await getDriveStatus(userId);
  const kb = new InlineKeyboard();

  let text = `☁️ *Google Drive Auto-Upload*\n\n`;
  if (!st.globallyEnabled) {
    text += `⛔ Fitur dimatikan oleh admin (\`GOOGLE_DRIVE_ENABLED=false\`).\n\n`;
  }

  if (!st.connected) {
    text +=
      `Status: ❌ Belum terhubung\n\n` +
      `Hubungkan akun Google agar setiap klip hasil AutoClip otomatis tersimpan di Drive-mu.`;
    kb.url("🔗 Hubungkan Google Drive", getDriveAuthUrl(userId));
  } else {
    text +=
      `Status: ✅ Terhubung${st.email ? ` (\`${mdEscape(st.email)}\`)` : ""}\n` +
      `Auto-upload: *${st.autoUpload ? "✅ Aktif" : "❌ Nonaktif"}*\n` +
      `📁 Folder: *${mdEscape(st.folderLabel)}*\n` +
      `🗂 Subfolder per video: *${st.subfolderPerJob ? "Ya" : "Tidak"}*\n` +
      `🔗 Link: *${st.share === "anyone" ? "Siapa saja yang punya link" : "Privat"}*\n\n` +
      `*Ganti folder tujuan:*\n` +
      `\`/drivefolder https://drive.google.com/drive/folders/XXXX\`\n` +
      `\`/drivefolder reset\` → kembali ke default\n\n` +
      `*Ganti akun Google:* tekan "Ganti Akun" lalu login dengan akun lain.`;
    kb.text(st.autoUpload ? "⏸ Matikan Auto-Upload" : "▶️ Nyalakan Auto-Upload", "drive_toggle").row();
    if (st.folderUrl) kb.url("📂 Buka Folder", st.folderUrl).row();
    if (st.folderSource === "user") kb.text("↩️ Reset Folder", "drive_reset_folder").row();
    kb.url("🔄 Ganti Akun", getDriveAuthUrl(userId)).row();
    kb.text("🔌 Putuskan Drive", "drive_disconnect");
  }

  await ctx.reply(text, { parse_mode: "Markdown", reply_markup: kb });
}

bot.command("drive", async (ctx) => {
  await sendDriveMenu(ctx);
});

bot.command("driveon", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const st = await getDriveStatus(userId);
  if (!st.connected) {
    await sendDriveMenu(ctx);
    return;
  }
  await setDriveAutoUpload(userId, true);
  await ctx.reply("✅ Auto-upload Google Drive *diaktifkan*.", { parse_mode: "Markdown" });
});

bot.command("driveoff", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const st = await getDriveStatus(userId);
  if (!st.connected) {
    await ctx.reply("☁️ Google Drive belum terhubung.");
    return;
  }
  await setDriveAutoUpload(userId, false);
  await ctx.reply("⏸ Auto-upload Google Drive *dimatikan*. Nyalakan lagi dengan /driveon.", {
    parse_mode: "Markdown",
  });
});

bot.command("drivedisconnect", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  await disconnectDrive(userId);
  await ctx.reply("✅ Google Drive berhasil diputus. Hubungkan lagi lewat /drive.");
});

bot.command("drivefolder", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const arg = (ctx.match || "").toString().trim();

  const st = await getDriveStatus(userId);
  if (!st.connected) {
    await sendDriveMenu(ctx);
    return;
  }

  if (!arg) {
    await ctx.reply(
      `📁 *Folder tujuan saat ini:* ${mdEscape(st.folderLabel)}\n\n` +
        `Ganti dengan:\n\`/drivefolder <link folder Google Drive>\`\n` +
        `Kembali ke default:\n\`/drivefolder reset\``,
      { parse_mode: "Markdown" }
    );
    return;
  }

  if (/^(reset|default)$/i.test(arg)) {
    await resetDriveFolder(userId);
    const after = await getDriveStatus(userId);
    await ctx.reply(`↩️ Folder direset ke default: *${mdEscape(after.folderLabel)}*`, { parse_mode: "Markdown" });
    return;
  }

  try {
    const folder = await setDriveFolder(userId, arg);
    await ctx.reply(
      `✅ Folder tujuan diganti ke: *${mdEscape(folder.name)}*\n` +
        `Klip berikutnya akan masuk ke folder ini.`,
      { parse_mode: "Markdown" }
    );
  } catch (err) {
    await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`);
  }
});

bot.callbackQuery("drive_menu", async (ctx) => {
  await ctx.answerCallbackQuery();
  await sendDriveMenu(ctx);
});

bot.callbackQuery("drive_toggle", async (ctx) => {
  const userId = ctx.from.id.toString();
  const st = await getDriveStatus(userId);
  if (!st.connected) {
    await ctx.answerCallbackQuery("Drive belum terhubung");
    return;
  }
  await setDriveAutoUpload(userId, !st.autoUpload);
  await ctx.answerCallbackQuery(!st.autoUpload ? "✅ Auto-upload aktif" : "⏸ Auto-upload mati");
  await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
  await sendDriveMenu(ctx);
});

bot.callbackQuery("drive_reset_folder", async (ctx) => {
  await ctx.answerCallbackQuery("↩️ Folder direset");
  await resetDriveFolder(ctx.from.id.toString());
  await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() }).catch(() => {});
  await sendDriveMenu(ctx);
});

bot.callbackQuery("drive_disconnect", async (ctx) => {
  await ctx.answerCallbackQuery("🔌 Drive diputus");
  await disconnectDrive(ctx.from.id.toString());
  await ctx.editMessageText("✅ Google Drive berhasil diputus. Hubungkan lagi kapan saja lewat /drive.");
});

bot.callbackQuery("monitors_menu", async (ctx) => {
  await ctx.answerCallbackQuery();
  const userId = ctx.from?.id?.toString();
  if (!userId) return;

  const monitors = await listMonitorsForUser(userId);
  if (!monitors.length) {
    await ctx.reply(
      "📡 *Auto-Monitor Channel/Playlist*\n\n" +
        "Belum ada channel/playlist yang dipantau.\n\n" +
        "Kirim: `/monitor <link channel atau playlist YouTube>` untuk mulai memantau secara otomatis!",
      { parse_mode: "Markdown" }
    );
    return;
  }

  // Jika sudah ada monitor, tampilkan daftar yang dipantau
  let msg = "📡 *Channel/Playlist yang Dipantau:*\n\n";
  monitors.forEach((m) => {
    msg += `*#${m.id}* — ${mdEscape(m.title || m.externalId)}\n`;
    msg += `   ${m.enabled ? "🟢 Aktif" : "⏸ Nonaktif"} • cek tiap ${m.intervalMinutes} menit • upload: ${m.autoUpload ? "✅" : "❌"}\n\n`;
  });
  msg += "Kelola: `/unmonitor <id>` | Ubah cek: `/monitorinterval <id> <menit>`";

  await ctx.reply(msg, { parse_mode: "Markdown" });
});

// ===== 📡 AUTO-MONITOR CHANNEL/PLAYLIST (BARU!) =====
// Pantau upload baru dari channel/playlist YouTube tertentu secara berkala
// lalu OTOMATIS menjalankan AutoClip (download → analisis AI → potong klip
// → upload) TANPA user perlu kirim link manual lagi. Logika inti ada di
// src/lib/channel-monitor.ts (resolve/CRUD) & src/lib/channel-monitor-worker.ts
// (worker berkala + notifikasi). Konfigurasi lengkap: src/lib/channel-monitor-config.ts.
bot.command("monitor", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  const chatId = ctx.chat?.id?.toString();
  if (!userId || !chatId) return;

  if (!isChannelMonitorEnabled()) {
    await ctx.reply("📡 Fitur Auto-Monitor sedang dinonaktifkan oleh admin (`CHANNEL_MONITOR_ENABLED=false`).", {
      parse_mode: "Markdown",
    });
    return;
  }

  const url = (ctx.match || "").toString().trim();
  if (!url) {
    await ctx.reply(
      "📡 *Auto-Monitor Channel/Playlist*\n\n" +
        "Kirim: `/monitor <link channel atau playlist YouTube>`\n\n" +
        "Contoh:\n" +
        "`/monitor https://www.youtube.com/@namachannel`\n" +
        "`/monitor https://www.youtube.com/playlist?list=PLxxxxxx`\n\n" +
        "Bot akan otomatis mengecek upload baru secara berkala dan langsung memotong + mengupload klip TANPA kamu perlu kirim link lagi. Lihat daftar: /monitors",
      { parse_mode: "Markdown" }
    );
    return;
  }

  const existingCount = await countMonitorsForUser(userId);
  const limit = getMaxMonitorsPerUser();
  if (existingCount >= limit) {
    await ctx.reply(`❌ Batas maksimal *${limit} channel/playlist* per akun sudah tercapai. Hapus salah satu dulu dengan /unmonitor.`, {
      parse_mode: "Markdown",
    });
    return;
  }

  const wait = await ctx.reply("🔎 Mengecek & mendaftarkan channel/playlist...");
  try {
    const monitor = await addMonitor({ telegramUserId: userId, telegramChatId: chatId, url });
    await ctx.api.editMessageText(
      chatId,
      wait.message_id,
      `✅ *Berhasil dipantau!*\n\n` +
        `📡 ${mdEscape(monitor.title || monitor.externalId)}\n` +
        `Jenis: ${monitor.sourceType === "playlist" ? "Playlist" : "Channel"}\n` +
        `Cek tiap: ${monitor.intervalMinutes} menit\n` +
        `Auto-upload: ${monitor.autoUpload ? "✅ Aktif" : "❌ Nonaktif"}\n\n` +
        `Upload baru akan otomatis di-clip & dikirim ke chat ini — tidak perlu kirim link manual lagi!\n\n` +
        `Kelola: /monitors`,
      { parse_mode: "Markdown" }
    );
  } catch (err) {
    await ctx.api.editMessageText(
      chatId,
      wait.message_id,
      `❌ Gagal mendaftarkan: ${err instanceof Error ? err.message : String(err)}\n\n` +
        `Pastikan link channel/playlist valid. Kalau channel pakai @handle baru, coba juga versi link \`/channel/UCxxxx\`.`,
      { parse_mode: "Markdown" }
    ).catch(() => {});
  }
});

bot.command("monitors", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;

  const monitors = await listMonitorsForUser(userId);
  if (!monitors.length) {
    await ctx.reply(
      "📡 Belum ada channel/playlist yang dipantau.\n\nTambahkan dengan: `/monitor <link>`",
      { parse_mode: "Markdown" }
    );
    return;
  }

  let msg = "📡 *Channel/Playlist yang Dipantau:*\n\n";
  monitors.forEach((m) => {
    msg += `*#${m.id}* — ${mdEscape(m.title || m.externalId)}\n`;
    msg += `   ${m.enabled ? "🟢 Aktif" : "⏸ Nonaktif"} • cek tiap ${m.intervalMinutes} menit • upload: ${m.autoUpload ? "✅" : "❌"} • ${m.totalVideosProcessed} video diproses\n`;
    if (m.lastCheckedAt) msg += `   Cek terakhir: ${new Date(m.lastCheckedAt).toLocaleString("id-ID")}\n`;
    if (m.lastError) msg += `   ⚠️ Error terakhir: ${mdEscape(m.lastError).slice(0, 120)}\n`;
    msg += "\n";
  });
  msg +=
    "Kelola:\n" +
    "`/unmonitor <id>` — hapus\n" +
    "`/monitoron <id>` / `/monitoroff <id>` — nyala/matikan\n" +
    "`/monitorinterval <id> <menit>` — ubah jeda cek\n" +
    "`/monitorupload <id> on|off` — atur auto-upload YouTube";

  await ctx.reply(msg, { parse_mode: "Markdown" });
});

bot.command("unmonitor", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const id = parseInt((ctx.match || "").toString().trim(), 10);
  if (!id) {
    await ctx.reply("Gunakan: `/unmonitor <id>` (lihat id lewat /monitors)", { parse_mode: "Markdown" });
    return;
  }
  const ok = await removeMonitor(id, userId);
  await ctx.reply(ok ? `✅ Monitor #${id} dihapus.` : `❌ Monitor #${id} tidak ditemukan.`);
});

bot.command("monitoron", async (ctx) => {
  await toggleMonitor(ctx, true);
});

bot.command("monitoroff", async (ctx) => {
  await toggleMonitor(ctx, false);
});

async function toggleMonitor(ctx: Context, enabled: boolean) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const id = parseInt((ctx.match || "").toString().trim(), 10);
  if (!id) {
    await ctx.reply(`Gunakan: \`/monitor${enabled ? "on" : "off"} <id>\` (lihat id lewat /monitors)`, {
      parse_mode: "Markdown",
    });
    return;
  }
  const ok = await setMonitorEnabled(id, userId, enabled);
  await ctx.reply(
    ok
      ? `✅ Monitor #${id} ${enabled ? "diaktifkan 🟢" : "dinonaktifkan ⏸"}.`
      : `❌ Monitor #${id} tidak ditemukan.`
  );
}

bot.command("monitorinterval", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const [idRaw, minutesRaw] = (ctx.match || "").toString().trim().split(/\s+/);
  const id = parseInt(idRaw, 10);
  const minutes = parseInt(minutesRaw, 10);
  if (!id || !minutes) {
    await ctx.reply("Gunakan: `/monitorinterval <id> <menit>` — contoh: `/monitorinterval 1 15`", {
      parse_mode: "Markdown",
    });
    return;
  }
  const ok = await setMonitorInterval(id, userId, minutes);
  await ctx.reply(ok ? `✅ Monitor #${id} akan dicek tiap ${minutes} menit.` : `❌ Monitor #${id} tidak ditemukan.`);
});

bot.command("monitorupload", async (ctx) => {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const [idRaw, mode] = (ctx.match || "").toString().trim().split(/\s+/);
  const id = parseInt(idRaw, 10);
  if (!id || !/^(on|off)$/i.test(mode || "")) {
    await ctx.reply("Gunakan: `/monitorupload <id> on|off`", { parse_mode: "Markdown" });
    return;
  }
  const ok = await setMonitorAutoUpload(id, userId, /^on$/i.test(mode));
  await ctx.reply(
    ok
      ? `✅ Auto-upload monitor #${id} di-set ke ${/^on$/i.test(mode) ? "ON ✅" : "OFF ❌"}.`
      : `❌ Monitor #${id} tidak ditemukan.`
  );
});

// ===== MESSAGE HANDLER =====
bot.on("message:text", async (ctx) => {
  const text = ctx.message.text;
  const urlMatch = text.match(URL_REGEX);
  if (!urlMatch) {
    if (text.startsWith("/")) return;
    await ctx.reply(
      "Kirim link video YouTube, Facebook, TikTok, atau Instagram untuk mulai! 🎬\n\nGunakan /help untuk panduan lengkap.",
      {
        reply_markup: new InlineKeyboard()
          .text("📚 Panduan", "help")
          .text("🔗 Hubungkan YouTube", "connect"),
      }
    );
    return;
  }
  await handleVideoUrl(ctx, urlMatch[0]);
});

// ===== CALLBACK HANDLERS =====
bot.callbackQuery("help", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply(messages.help, { parse_mode: "Markdown" });
});

bot.callbackQuery("connect", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleConnect(ctx);
});

bot.callbackQuery("settings", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleSettings(ctx);
});

bot.callbackQuery("history", async (ctx) => {
  await ctx.answerCallbackQuery();
  await handleHistory(ctx);
});

// Updated: support 1–10 clips
bot.callbackQuery(/^set_clips_(\d+)$/, async (ctx) => {
  const userId = ctx.from.id.toString();
  const maxClips = parseInt(ctx.match[1]);
  if (maxClips < 1 || maxClips > 10) {
    await ctx.answerCallbackQuery("❌ Nilai tidak valid (1-10)");
    return;
  }
  await ctx.answerCallbackQuery(`✅ Maksimal klip diset ke ${maxClips}`);
  await db
    .update(userSettings)
    .set({ maxClips, updatedAt: new Date() })
    .where(eq(userSettings.telegramUserId, userId));
  const envMax = getMaxClipsConfig();
  await ctx.editMessageText(
    `✅ Setting akun: Maksimal *${maxClips} klip* per video.\n\n` +
    `💡 Catatan: env var \`MAX_CLIPS=${envMax}\` selalu override setting ini.`,
    { parse_mode: "Markdown" }
  );
});

// Pilih durasi klip tetap: 15 | 20 | 30 | 40 | 60 detik
bot.callbackQuery(/^set_duration_(\d+)$/, async (ctx) => {
  const userId = ctx.from.id.toString();
  const duration = parseInt(ctx.match[1], 10);
  if (!isValidClipDuration(duration)) {
    await ctx.answerCallbackQuery(
      `❌ Nilai tidak valid (pilih: ${CLIP_DURATION_OPTIONS.join(", ")})`
    );
    return;
  }
  const { min, max } = getDurationRange(duration);
  await ctx.answerCallbackQuery(`✅ Durasi klip diset ke ${duration} detik`);
  await db
    .update(userSettings)
    .set({ clipDuration: duration, minDuration: min, maxDuration: max, updatedAt: new Date() })
    .where(eq(userSettings.telegramUserId, userId));
  const envDuration = getDefaultClipDuration();
  await ctx.editMessageText(
    `✅ Setting akun: Durasi klip *${duration} detik* per Shorts.\n\n` +
      `💡 Catatan: env var \`CLIP_DURATION=${envDuration}\` dipakai sebagai default untuk user baru.`,
    { parse_mode: "Markdown" }
  );
});

bot.callbackQuery(/^set_privacy_(private|unlisted|public)$/, async (ctx) => {
  const userId = ctx.from.id.toString();
  const privacy = ctx.match[1];
  await ctx.answerCallbackQuery(`✅ Privacy diset ke ${privacy}`);
  await db
    .update(userSettings)
    .set({ defaultPrivacy: privacy, updatedAt: new Date() })
    .where(eq(userSettings.telegramUserId, userId));
  await ctx.editMessageText(`✅ Privacy video diset ke: *${privacy}*`, { parse_mode: "Markdown" });
});

bot.callbackQuery(/^retry_job_(.+)$/, async (ctx) => {
  const jobId = ctx.match[1];
  await ctx.answerCallbackQuery("🔄 Mencoba ulang...");
  const jobs = await db.select().from(clipJobs).where(eq(clipJobs.jobId, jobId));
  if (!jobs.length) {
    await ctx.reply("❌ Job tidak ditemukan.");
    return;
  }
  await db
    .update(clipJobs)
    .set({ status: "queued", errorMessage: null, updatedAt: new Date() })
    .where(eq(clipJobs.jobId, jobId));

  // Memanggil ulang fungsi utama dengan benar
  await processJobWithUpdates(ctx, jobId, true);
});

// ===== HANDLER FUNCTIONS =====
async function handleVideoUrl(ctx: Context, url: string) {
  const userId = ctx.from?.id?.toString();
  const chatId = ctx.chat?.id?.toString();
  const messageId = ctx.message?.message_id;

  if (!userId || !chatId) return;

  await ensureUserSettings(userId);

  const platform = detectPlatform(url);
  if (platform === "unknown") {
    await ctx.reply(messages.invalidUrl, { parse_mode: "Markdown" });
    return;
  }

  // 🛠️ Admin Panel (BARU!) — tolak kalau user kena ban / kuota habis.
  if (!(await guardJobQuota(ctx, userId))) return;

  // 💰 Cost Tracker (BARU!) — tolak job baru kalau batas biaya AI harian (DAILY_BUDGET_USD) tercapai.
  if (!(await guardAiBudget(ctx, userId))) return;

  const jobId = uuidv4();
  await db.insert(clipJobs).values({
    jobId,
    telegramUserId: userId,
    telegramChatId: chatId,
    telegramMessageId: messageId,
    sourceUrl: url,
    platform,
    status: "queued",
  });

  const tokens = await db.select().from(youtubeTokens).where(eq(youtubeTokens.telegramUserId, userId));
  const isConnected = tokens.length > 0;
  const currentMode = getAspectRatioMode();
  const modeLabel = getModeLabel(currentMode);
  const wmCfg = getWatermarkConfig();
  const zoomCfg = getZoomEffectConfig();
  const ioCfg = getIntroOutroConfig();
  const maxClips = getMaxClipsConfig();
  const driveSt = await getDriveStatus(userId).catch(() => null);
  const driveLine = !driveSt?.configured || !driveSt.globallyEnabled
    ? ""
    : `\n☁️ Google Drive: *${
        driveSt.connected
          ? driveSt.autoUpload ? "✅ Auto-upload aktif" : "⏸ Dimatikan"
          : "❌ Belum terhubung (/drive)"
      }*`;

  const featureInfo =
    `📐 Mode 9:16: *${modeLabel}*\n` +
    `✂️ AutoClip: *${maxClips} klip* (ubah: \`MAX_CLIPS\` atau /clips)\n` +
    `💧 Watermark: *${wmCfg.enabled ? `✅ "${wmCfg.text}"` : "❌ Nonaktif"}*\n` +
    `🔍 Zoom Effect: *${zoomCfg.enabled ? `✅ ${zoomCfg.mode} (${zoomCfg.type})` : "❌ Nonaktif"}*\n` +
    `🎬 Intro/Outro: *${ioCfg.introEnabled || ioCfg.outroEnabled ? "✅ Aktif" : "❌ Nonaktif"}*` +
    driveLine;

  if (!isConnected) {
    await ctx.reply(
      `${getPlatformEmoji(platform)} *Video terdeteksi!*\n\n` +
      `⚠️ YouTube belum terhubung. Klip akan dikirim ke Telegram saja.\n\n` +
      `${featureInfo}\n\n` +
      `Hubungkan YouTube untuk auto-upload ke YouTube Studio!`,
      {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard()
          .url("🔗 Hubungkan YouTube", await getConnectUrl(userId))
          .row()
          .text("▶️ Proses Tanpa YouTube", `process_${jobId}`),
      }
    );
  } else {
    await ctx.reply(
      `${getPlatformEmoji(platform)} *Video terdeteksi!*\n\n` +
      `Platform: ${platform.toUpperCase()}\n` +
      `URL: \`${url.slice(0, 50)}${url.length > 50 ? "..." : ""}\`\n\n` +
      `${featureInfo}\n\n` +
      `Pilih format output:`,
      {
        parse_mode: "Markdown",
        reply_markup: new InlineKeyboard()
          .text(`📱 Vertikal 9:16 (${modeLabel})`, `process_v_${jobId}`)
          .row()
          .text("🎬 Original (Keep Ratio)", `process_o_${jobId}`),
      }
    );
  }
}

bot.callbackQuery(/^process_v_(.+)$/, async (ctx) => {
  const jobId = ctx.match[1];
  await ctx.answerCallbackQuery("  Memproses video...");
  await ctx.editMessageText("  Memulai proses... Mohon tunggu!", { parse_mode: "Markdown" });
  // Hapus await, biarkan berjalan di background
  processJobWithUpdates(ctx, jobId, true).catch(console.error);
});

bot.callbackQuery(/^process_o_(.+)$/, async (ctx) => {
  const jobId = ctx.match[1];
  await ctx.answerCallbackQuery("  Memproses video...");
  await ctx.editMessageText("  Memulai proses... Mohon tunggu!", { parse_mode: "Markdown" });
  // Hapus await
  processJobWithUpdates(ctx, jobId, false).catch(console.error);
});

bot.callbackQuery(/^process_(.+)$/, async (ctx) => {
  const rawMatch = ctx.match[1];
  if (rawMatch.startsWith("v_") || rawMatch.startsWith("o_")) return;
  const jobId = rawMatch;
  await ctx.answerCallbackQuery("  Memproses video...");
  await ctx.editMessageText("  Memulai proses... Mohon tunggu!", { parse_mode: "Markdown" });
  // Hapus await
  processJobWithUpdates(ctx, jobId, true).catch(console.error);
});

async function processJobWithUpdates(
  ctx: Context,
  jobId: string,
  makeVertical: boolean = true
) {
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  const jobRows = await db.select().from(clipJobs).where(eq(clipJobs.jobId, jobId));
  const jobForTitle = jobRows[0];
  const trackerTitle = jobForTitle
    ? `${getPlatformEmoji(jobForTitle.platform)}${jobForTitle.platform.toUpperCase()}`
    : "Video";

  const trackerLabel = jobForTitle?.sourceUrl
    ? `  \`${jobForTitle.sourceUrl.slice(0, 60)}${jobForTitle.sourceUrl.length > 60 ? "..." : ""}\``
    : undefined;

  const tracker = new TelegramProgressTracker({
    api: ctx.api,
    chatId,
    jobId,
    title: trackerTitle,
    jobLabel: trackerLabel,
  });

  await tracker.start();

  const onStatusUpdate = async (
    status: string,
    message: string,
    meta?: { step?: string; percent?: number }
  ) => {
    const safeMessage = message ? message.replace(/([_*`\[\]])/g, "\\$1") : "";
    if (status === "error") {
      await tracker.fail(message);
      return;
    }
    await tracker.update(meta?.step ?? status, { detail: message, percent: meta?.percent });
  };

  try {
    // 1. Potong klip saja (tanpa langsung upload otomatis)
    if (isSchedulerEnabled()) {
      await processClipsOnly(jobId, onStatusUpdate);
    } else {
      await processJob(jobId, onStatusUpdate);
    }

    const jobs = await db.select().from(clipJobs).where(eq(clipJobs.jobId, jobId));
    const job = jobs[0];

    // 2. Kirim video klip dan thumbnail ke chat Telegram untuk dipreview
    if ((job.status === "done" || job.status === "clips_ready") && job.clips) {
      const clips = job.clips as ClipResult[];
      const successClips = clips.filter((c) => c.filePath);
      await tracker.finishSuccess(`  *${successClips.length} klip berhasil dibuat!* Mengirim ke chat...`);

      for (let i = 0; i < successClips.length; i++) {
        const clip = successClips[i];
        if (!clip.filePath || !fs.existsSync(clip.filePath)) continue;
        const caption = [
          `  Klip ${i + 1}/${successClips.length}`,
          `  ${clip.title}`,
          ``,
          `  Durasi: ${clip.duration}s`,
          `  Viral Score: ${clip.viralScore}/10`,
          `  ${clip.reason}`,
          clip.thumbnailPath ? `  Thumbnail: ✅` : ``,
          clip.youtubeUrl ? `\n  YouTube: ${clip.youtubeUrl}` : ``,
          clip.driveUrl ? `\n  Drive: ${clip.driveUrl}` : ``,
        ]
          .join("\n")
          .trim();

        try {
          if (clip.thumbnailPath && fs.existsSync(clip.thumbnailPath)) {
            await ctx.api.sendPhoto(chatId, new InputFile(clip.thumbnailPath), {
              caption: `  Thumbnail Klip ${i + 1}`,
              parse_mode: "HTML",
            });
          }
          await ctx.api.sendVideo(chatId, new InputFile(clip.filePath!), {
            caption,
            parse_mode: "HTML",
          });
        } catch (err) {
          console.error(`Failed to send clip ${i + 1}:`, err);
        }
      }

      // 3. Tampilkan Tombol Penjadwalan Upload ke User
      if (job.status === "clips_ready") {
        const userRow = await db
          .select()
          .from(userSettings)
          .where(eq(userSettings.telegramUserId, chatId.toString()));
        const slotsInfo = await getOptimalSlots(userRow[0]?.nichePrompt, job.platform);

        const kb = new InlineKeyboard();
        kb.text("🚀 Post Sekarang", `publish_now_${jobId}`).row();
        slotsInfo.slots.forEach((slot) => {
          kb.text(`🤖 AI: ${slot.label}`, `sched_ai_${slot.date.getTime()}_${jobId}`).row();
        });

        const safeReason = slotsInfo.reason.replace(/[_*[\]()~`>#+\-=|{}.!]/g, " ");

        await ctx.api.sendMessage(
          chatId,
          `✅ *Klip Siap!*\n\n🤖 *Rekomendasi AI (${slotsInfo.nicheLabel}):*\n${safeReason}\n\nKapan klip ingin dipublish ke YouTube?`,
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } else {
        const hasYoutube = successClips.some((c) => c.youtubeUrl);
        const summaryKeyboard = new InlineKeyboard();
        if (hasYoutube) {
          summaryKeyboard
            .url("  Buka YouTube Studio", "https://studio.youtube.com/channel/videos/upload")
            .row();
        }
        summaryKeyboard.text("  Proses Video Lain", "help");
        await ctx.api.sendMessage(
          chatId,
          messages.resultSummary(
            successClips.map((c) => ({
              title: c.title,
              duration: c.duration,
              youtubeUrl: c.youtubeUrl,
              viralScore: c.viralScore,
              hasThumbnail: !!(c.thumbnailPath && fs.existsSync(c.thumbnailPath)),
            }))
          ),
          { parse_mode: "Markdown", reply_markup: summaryKeyboard }
        );
      }

      // Cleanup file sementara setelah 30 detik
      setTimeout(() => {
        successClips.forEach((c) => {
          if (c.filePath && fs.existsSync(c.filePath)) {
            try { fs.unlinkSync(c.filePath); } catch {}
          }
          if (c.thumbnailPath && fs.existsSync(c.thumbnailPath)) {
            try { fs.unlinkSync(c.thumbnailPath); } catch {}
          }
        });
      }, 30000);
    } else if (job.status === "error") {
      // 🛡️ Anti-Bot (BARU!) — diagnosis penyebab error + tombol 🔄 Coba Lagi
      await reportDiagnosedError(ctx, chatId, jobId, job.errorMessage || "Terjadi kesalahan tidak diketahui", tracker);
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    // 🛡️ Anti-Bot (BARU!) — diagnosis penyebab error + tombol 🔄 Coba Lagi
    await reportDiagnosedError(ctx, chatId, jobId, errorMsg, tracker).catch(() => {});
  }
}

async function handleConnect(ctx: Context) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  const connectUrl = await getConnectUrl(userId);
  await ctx.reply(messages.connecting, {
    parse_mode: "Markdown",
    reply_markup: new InlineKeyboard()
      .url("🔗 Login ke YouTube Studio", connectUrl)
      .row()
      .text("ℹ️ Bantuan", "help"),
  });
}

async function getConnectUrl(userId: string): Promise<string> {
  try {
    return getAuthUrl(userId);
  } catch {
    return "https://accounts.google.com";
  }
}

async function handleSettings(ctx: Context) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;
  await ensureUserSettings(userId);

  const settingsRows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.telegramUserId, userId));
  const settings = settingsRows[0];

  const tokens = await db
    .select()
    .from(youtubeTokens)
    .where(eq(youtubeTokens.telegramUserId, userId));

  const currentMode = getAspectRatioMode();
  const modeLabel = getModeLabel(currentMode);
  const wmCfg = getWatermarkConfig();
  const zoomCfg = getZoomEffectConfig();
  const ioCfg = getIntroOutroConfig();
  const envMaxClips = getMaxClipsConfig();
  const envClipDuration = getDefaultClipDuration();
  const activeDuration = settings.clipDuration || envClipDuration;

  const extraInfo =
    `\n\n*Fitur Aktif:*\n` +
    `• Mode 9:16: *${modeLabel}*\n` +
    `• AutoClip: *${envMaxClips} klip* (env \`MAX_CLIPS\`   /clips untuk ubah)\n` +
    `• Durasi Klip: *${activeDuration} detik* (env \`CLIP_DURATION\`   /duration untuk ubah)\n` +
    `• Watermark: *${wmCfg.enabled ? `"${wmCfg.text}" @ ${wmCfg.position}` : "Nonaktif"}*\n` +
    `• Zoom Effect: *${zoomCfg.enabled ? `${zoomCfg.mode} (${zoomCfg.type})` : "Nonaktif"}*\n` +
    `• Intro: *${ioCfg.introEnabled ? `✅ "${ioCfg.introText}"` : "❌"}* | Outro: *${ioCfg.outroEnabled ? `✅ "${ioCfg.outroText}"` : "❌"}*\n` +
    `• 🎯 Niche Prompt: *${getNichePromptLabel(settings.nichePrompt)}*\n` +
    `• 🧹 Duplicate Filter: *${getDuplicateFilterConfig().enabled ? `✅ Aktif (${getDuplicateFilterConfig().scope})` : "❌ Nonaktif"}*\n\n` +
    `_Gunakan /clips /duration /watermark /zoom /introoutro /thumbnail /mode /niche /dupfilter untuk info detail_`;

  const durationKeyboardRow = new InlineKeyboard();
  CLIP_DURATION_OPTIONS.forEach((d) => {
    durationKeyboardRow.text(d === activeDuration ? `✅ ${d}s` : `${d}s`, `set_duration_${d}`);
  });

  await ctx.reply(
    messages.settings({
      maxClips: settings.maxClips || envMaxClips,
      clipDuration: activeDuration,
      minDuration: settings.minDuration || 20,
      maxDuration: settings.maxDuration || 40,
      defaultPrivacy: settings.defaultPrivacy || "private",
      youtubeConnected: tokens.length > 0,
    }) + extraInfo,
    {
      parse_mode: "Markdown",
      reply_markup: new InlineKeyboard()
        .text("1️⃣ Klip", "set_clips_1")
        .text("2️⃣ Klip", "set_clips_2")
        .text("3️⃣ Klip", "set_clips_3")
        .text("4️⃣ Klip", "set_clips_4")
        .text("5️⃣ Klip ⭐", "set_clips_5")
        .row()
        .append(durationKeyboardRow)
        .row()
        .text("🔒 Private", "set_privacy_private")
        .text("🔗 Unlisted", "set_privacy_unlisted")
        .text("🌐 Public", "set_privacy_public")
        .row()
        .text("🎯 Niche Prompt", "niche_menu")
        .row()
        .text("🔗 Hubungkan YouTube", "connect")
        .text("☁️ Google Drive", "drive_menu"),
    }
  );
}

async function handleHistory(ctx: Context) {
  const userId = ctx.from?.id?.toString();
  if (!userId) return;

  const jobs = await db
    .select()
    .from(clipJobs)
    .where(eq(clipJobs.telegramUserId, userId))
    .orderBy(desc(clipJobs.createdAt))
    .limit(10);

  if (!jobs.length) {
    await ctx.reply("📭 Belum ada riwayat. Kirim link video untuk memulai!", {
      reply_markup: new InlineKeyboard().text("📚 Panduan", "help"),
    });
    return;
  }

  const statusEmoji: Record<string, string> = {
    queued: "⏳", downloading: "⬇️", analyzing: "🧠",
    clipping: "✂️", uploading: "📤", done: "✅", error: "❌",
  };

  let msg = `📋 *Riwayat (${jobs.length} job terbaru):*\n\n`;
  jobs.forEach((job, i) => {
    const clips = (job.clips as ClipResult[] | null) || [];
    const doneClips = clips.filter((c) => c.youtubeUrl).length;
    msg += `${i + 1}. ${statusEmoji[job.status] || "❓"} *${(job.videoTitle || "Video").slice(0, 35)}*\n`;
    msg += ` ${getPlatformEmoji(job.platform)} ${job.platform} | ${job.status}`;
    if (job.status === "done" && clips.length) {
      msg += ` | ${clips.length} klip`;
      if (doneClips) msg += ` (${doneClips} di YT)`;
    }
    msg += `\n`;
  });

  await ctx.reply(msg, { parse_mode: "Markdown" });
}

async function ensureUserSettings(userId: string): Promise<void> {
  if (!userId) return;
  const existing = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.telegramUserId, userId));

  if (!existing.length) {
    const envMaxClips = getMaxClipsConfig();
    const envClipDuration = getDefaultClipDuration();
    const { min, max } = getDurationRange(envClipDuration);
    await db.insert(userSettings).values({
      telegramUserId: userId,
      maxClips: envMaxClips,
      clipDuration: envClipDuration,
      minDuration: min,
      maxDuration: max,
      defaultPrivacy: "private",
      language: "id",
    });
  }
}

bot.catch((err) => {
  console.error("Bot error:", err);
  // 🛠️ Admin Panel (BARU!) — notifikasi error otomatis ke admin.
  void reportError("Bot error", err.error ?? err, { userId: err.ctx?.from?.id });
});

export default bot;
export { formatDuration };

bot.callbackQuery(/^publish_now_(.+)$/, async (ctx) => {
  const jobId = ctx.match[1];
  await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() });
  await ctx.reply("🚀 Memulai upload ke YouTube...");
  try {
    await publishJobClips(jobId);
    await ctx.reply("✅ Upload selesai! Cek Draft YouTube Studio Anda.");
  } catch (err) {
    await ctx.reply("❌ Upload gagal: " + String(err));
  }
});

bot.callbackQuery(/^sched_ai_(\d+)_(.+)$/, async (ctx) => {
  const timestamp = parseInt(ctx.match[1], 10);
  const jobId = ctx.match[2];
  const userId = ctx.from.id.toString();

  await ctx.answerCallbackQuery("🗓 Menjadwalkan klip...");
  await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard() });

  const date = new Date(timestamp);
  await createScheduledUpload({
    jobId,
    telegramUserId: userId,
    telegramChatId: ctx.chat?.id?.toString() || userId,
    mode: "ai_recommended",
    scheduledAt: date,
  });

  await ctx.reply(`✅ *Berhasil Dijadwalkan!*\n\nKlip akan di-upload otomatis pada:\n🗓 *${formatScheduleLabel(date)}*`, { parse_mode: "Markdown" });
});