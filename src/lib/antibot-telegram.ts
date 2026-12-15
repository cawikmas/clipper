/**
 * 🛡️ PERINTAH TELEGRAM ANTI-BOT (FITUR BARU!)
 * =====================================================================
 * Didaftarkan ke bot lewat satu baris di src/lib/telegram-bot.ts:
 *     registerAntiBotCommands(bot, { runJob: (ctx, jobId) => processJobWithUpdates(ctx, jobId, true) });
 *
 * Perintah:
 *   /cookies                     → panel cookie YouTube (admin): status tiap slot + tombol
 *   /cookies add <string>        → simpan cookie dari string "nama=nilai; nama2=nilai2"
 *   /cookies test                → tes IP server & kesehatan semua cookie
 *   /cookies remove <nomor>      → hapus satu slot
 *   /cookies clear               → hapus semua slot
 *   (kirim file cookies.txt / JSON / tempel isinya langsung → otomatis disimpan)
 *   /retry                       → daftar job error milikmu + tombol ulangi
 *   /retry <job_id>              → ulangi job error (boleh 8 huruf pertama ID)
 *
 * Admin = ID di ADMIN_TELEGRAM_IDS (Railway Variables). Pengaturan & teks
 * diagnosis: src/lib/antibot-config.ts.
 */
import { Bot, Context, InlineKeyboard } from "grammy";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { clipJobs } from "@/db/schema";
import { getAdminTimezone, getAdminIds, isAdmin } from "@/lib/admin-config";
import { escapeHtmlText as esc } from "@/lib/admin-notify";
import {
  STRATEGY_LABELS,
  diagnoseError,
  getAntiBotConfigSummary,
  getCookieMaxSlots,
  getProxy,
  type Diagnosis,
} from "@/lib/antibot-config";
import { addCookieSlot, clearCookieSlots, deleteCookieSlot, looksLikeCookieText, type CookieSlotInfo } from "@/lib/antibot-cookies";
import { testCookieHealth, type CookieTestReport } from "@/lib/antibot-downloader";
import { getAntiBotStats } from "@/lib/antibot-stats";

const HTML = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };

/** Dipakai di /help (format Markdown, sama seperti COST_HELP). */
export const ANTIBOT_HELP =
  `\n\n🛡️ *Anti-Bot Downloader:*\n` +
  `/cookies - Kelola & cek kesehatan cookie YouTube (admin)\n` +
  `/retry - Ulangi job yang error (/retry lalu pilih, atau /retry ID)`;

export interface AntiBotTelegramDeps {
  /** Menjalankan ulang pipeline job (disuplai telegram-bot.ts → processJobWithUpdates). */
  runJob: (ctx: Context, jobId: string) => Promise<void>;
}

// ─── FORMAT ────────────────────────────────────────────────────────────
function fmtDate(d: Date | null | undefined): string {
  if (!d || isNaN(d.getTime())) return "-";
  try {
    return d.toLocaleString("id-ID", { timeZone: getAdminTimezone(), hour12: false, dateStyle: "medium", timeStyle: "short" });
  } catch {
    return d.toISOString();
  }
}

function fmtAgo(d: Date | null | undefined): string {
  if (!d) return "belum pernah";
  const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
  if (s < 60) return `${s} dtk lalu`;
  if (s < 3600) return `${Math.round(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.round(s / 3600)} jam lalu`;
  return `${Math.round(s / 86400)} hari lalu`;
}

function slotIcon(s: CookieSlotInfo): string {
  const now = Date.now();
  if (s.status === "expired" || (s.authExpiresAt && s.authExpiresAt.getTime() < now)) return "❌";
  if (s.cooldownUntil && s.cooldownUntil.getTime() > now) return "⛔";
  if (s.authExpiresAt && s.authExpiresAt.getTime() - now < 7 * 86400_000) return "⚠️";
  if (s.status === "ok") return "✅";
  return "❔";
}

function slotLine(s: CookieSlotInfo): string {
  const now = Date.now();
  const parts = [`${s.cookieCount} cookie`];
  if (s.authExpiresAt) parts.push(s.authExpiresAt.getTime() < now ? `kedaluwarsa ${fmtDate(s.authExpiresAt)}` : `berlaku s/d ${fmtDate(s.authExpiresAt)}`);
  parts.push(`${s.successCount}✓ ${s.failCount}✗`);
  parts.push(`dipakai ${fmtAgo(s.lastUsedAt)}`);
  if (s.cooldownUntil && s.cooldownUntil.getTime() > now) parts.push(`cooldown s/d ${fmtDate(s.cooldownUntil)}`);
  let line = `${slotIcon(s)} <b>#${s.id} ${esc(s.label)}</b>\n    ${esc(parts.join(" · "))}`;
  if (s.lastError && s.status !== "ok") line += `\n    <i>${esc(s.lastError.slice(0, 110))}</i>`;
  return line;
}

// ─── DIAGNOSIS ERROR + TOMBOL COBA LAGI ────────────────────────────────
function extractDetail(raw: string): string {
  const unescaped = raw.replace(/\\([_*`[\]])/g, "$1");
  const m = unescaped.match(/Detail:\s*([\s\S]+)$/);
  let d = (m ? m[1] : unescaped).replace(/^Gagal mengunduh:\s*/i, "").replace(/\(ab:[a-z]+\)\s*/gi, "");
  d = d.replace(/\s+/g, " ").trim();
  return d.length > 260 ? d.slice(0, 257) + "..." : d;
}

export function buildDiagnosisHtml(jobId: string, rawMessage: string, d: Diagnosis = diagnoseError(rawMessage)): string {
  const detail = extractDetail(rawMessage);
  const short = jobId.slice(0, 8);
  return (
    `${d.emoji} <b>${esc(d.title)}</b>\n\n` +
    `📌 <b>Penyebab:</b> ${esc(d.cause)}\n` +
    `🛠 <b>Solusi:</b> ${esc(d.fix)}\n` +
    (detail ? `\n🔎 <code>${esc(detail)}</code>\n` : "") +
    `\n🆔 Job <code>${esc(short)}</code> — ulangi: <code>/retry ${esc(short)}</code>`
  );
}

export function buildErrorKeyboard(jobId: string, d: Diagnosis, viewerIsAdmin: boolean): InlineKeyboard {
  const kb = new InlineKeyboard().text("🔄 Coba Lagi", `retry_job_${jobId}`);
  if (viewerIsAdmin && d.needsCookie) kb.row().text("🍪 Kelola Cookie", "ab_cookies");
  return kb;
}

type TrackerLike = { finishError: (msg: string, extra?: { reply_markup?: unknown }) => Promise<void> };

/**
 * Menggantikan pesan error generik pada progress Telegram: progress diberi judul
 * singkat, lalu dikirim pesan diagnosis lengkap + tombol [🔄 Coba Lagi].
 * Dipanggil dari processJobWithUpdates di src/lib/telegram-bot.ts.
 */
export async function reportDiagnosedError(
  ctx: Pick<Context, "api">,
  chatId: number | string,
  jobId: string,
  rawMessage: string,
  tracker: TrackerLike
): Promise<void> {
  const d = diagnoseError(rawMessage);
  const kb = buildErrorKeyboard(jobId, d, isAdmin(chatId));
  await tracker.finishError(`${d.emoji} ${d.title}`).catch(() => {});
  try {
    await ctx.api.sendMessage(chatId, buildDiagnosisHtml(jobId, rawMessage, d), { ...HTML, reply_markup: kb });
  } catch (err) {
    console.warn("[antibot] Gagal kirim diagnosis, tombol dipasang di pesan progress:", err instanceof Error ? err.message : err);
    await tracker.finishError(`${d.emoji} ${d.title}`, { reply_markup: kb }).catch(() => {});
  }
}

// ─── STATE "MENUNGGU COOKIE" (in-memory, 10 menit) ─────────────────────
const awaiting = new Map<string, number>();
const AWAIT_MS = 10 * 60_000;
function setAwaiting(uid: string) {
  awaiting.set(uid, Date.now() + AWAIT_MS);
}
function isAwaiting(uid: string): boolean {
  const t = awaiting.get(uid);
  if (!t) return false;
  if (t < Date.now()) {
    awaiting.delete(uid);
    return false;
  }
  return true;
}

// ─── PANEL /cookies ────────────────────────────────────────────────────
async function buildPanel(): Promise<{ text: string; kb: InlineKeyboard }> {
  const cfg = getAntiBotConfigSummary();
  const stats = await getAntiBotStats(24).catch(() => null);
  const slots = stats?.slots ?? [];

  const lines: string[] = [];
  lines.push(`🍪 <b>Cookie YouTube — Anti-Bot</b>`);
  lines.push(
    `Anti-Bot: ${cfg.enabled ? "✅ aktif" : "❌ nonaktif (ANTIBOT_ENABLED=false)"} • Cookie: ${cfg.cookiesEnabled ? "✅ aktif" : "❌ nonaktif (YTDLP_COOKIES_ENABLED=false)"}`
  );
  lines.push(`Urutan: ${esc(cfg.order.map((o) => STRATEGY_LABELS[o]).join(" → "))}`);
  lines.push(`Retry: <b>${cfg.maxRetries}x</b> • jeda ${cfg.retryDelaySeconds}s (×${cfg.retryBackoff}, maks ${cfg.retryMaxDelaySeconds}s)`);
  lines.push(
    `Cobalt: ${cfg.cobaltUrl ? `✅ <code>${esc(cfg.cobaltUrl)}</code>` : "— (isi YTDLP_FALLBACK_COBALT_URL)"} • Proxy: ${getProxy() ? "✅" : "—"}`
  );
  lines.push("");
  lines.push(`<b>Slot cookie (${slots.length}/${getCookieMaxSlots()}):</b>`);
  lines.push(slots.length ? slots.map(slotLine).join("\n") : "— belum ada. Kirim file <code>cookies.txt</code> ke chat ini.");
  if (stats) {
    lines.push("");
    lines.push(`📊 24 jam: ✅ ${stats.totalOk} sukses • ❌ ${stats.totalFailed} gagal` + (stats.byReason[0] ? ` (terbanyak: ${esc(stats.byReason[0].reason)})` : ""));
  }
  lines.push("");
  lines.push(
    `<b>Cara upload:</b> kirim file <code>cookies.txt</code> (Netscape / JSON ekspor ekstensi) ke chat ini, tempel isinya langsung, atau <code>/cookies add nama=nilai; nama2=nilai2</code>.\n` +
      `Cookie disimpan di database — aman setelah redeploy Railway. Pesan berisi cookie otomatis dihapus bila bisa.`
  );

  const kb = new InlineKeyboard().text("🧪 Tes Kesehatan", "ab_cookie_test").text("➕ Upload Cookie", "ab_cookie_add");
  if (slots.length) {
    kb.row();
    slots.slice(0, 5).forEach((s) => kb.text(`🗑 #${s.id}`, `ab_cookie_del_${s.id}`));
    kb.row().text("🧹 Hapus Semua", "ab_cookie_clear_ask");
  }
  return { text: lines.join("\n"), kb };
}

function formatTestReport(rep: CookieTestReport, withIp: boolean): string {
  const lines: string[] = [`🧪 <b>Hasil tes</b>`];
  if (withIp) {
    lines.push(
      `🌐 IP server tanpa cookie: ${rep.ip.ok ? "✅ diterima YouTube (cookie belum wajib)" : `❌ ${esc(diagnoseError(rep.ip.message).title)}`}`
    );
  }
  if (!rep.slots.length) lines.push("— belum ada cookie tersimpan untuk dites.");
  for (const s of rep.slots) {
    lines.push(
      s.ok
        ? `✅ #${s.id} ${esc(s.label)} — sehat`
        : `❌ #${s.id} ${esc(s.label)} — ${esc(diagnoseError(s.message).title)}\n    <i>${esc(s.message.slice(0, 120))}</i>`
    );
  }
  if (rep.slots.length && rep.slots.every((s) => !s.ok)) {
    lines.push("\nSemua cookie ditolak. Ekspor cookie baru (login di jendela incognito → ekspor → tutup) lalu kirim lagi.");
  }
  return lines.join("\n");
}

// ─── REGISTER ──────────────────────────────────────────────────────────
export function registerAntiBotCommands(bot: Bot<Context>, deps: AntiBotTelegramDeps): void {
  async function requireAdmin(ctx: Context): Promise<boolean> {
    if (isAdmin(ctx.from?.id)) return true;
    const hint = getAdminIds().length ? "" : "\n\nBelum ada admin: isi <code>ADMIN_TELEGRAM_IDS</code> di Railway Variables (ID Telegram, pisah koma).";
    const text = `🔒 Perintah ini khusus admin.${hint}`;
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Khusus admin", show_alert: true }).catch(() => {});
    else await ctx.reply(text, HTML);
    return false;
  }

  async function sendPanel(ctx: Context, edit = false) {
    const { text, kb } = await buildPanel();
    if (edit && ctx.callbackQuery) {
      try {
        await ctx.editMessageText(text, { ...HTML, reply_markup: kb });
        return;
      } catch {
        /* jatuh ke pesan baru */
      }
    }
    await ctx.reply(text, { ...HTML, reply_markup: kb });
  }

  /** Simpan cookie hasil unggahan/tempel, lalu langsung tes kesehatannya. */
  async function ingestCookies(ctx: Context, raw: string, label?: string, deleteSource = false) {
    const uid = String(ctx.from?.id ?? "");
    awaiting.delete(uid);
    if (deleteSource) await ctx.deleteMessage().catch(() => {});

    const res = await addCookieSlot(raw, { uploadedBy: uid, label });
    if (!res.ok || !res.id) {
      await ctx.reply(`❌ <b>Cookie ditolak</b>\n${esc(res.error || "Format tidak valid.")}`, HTML);
      return;
    }
    const p = res.parsed!;
    const head =
      `✅ <b>Cookie ${res.replaced ? "diperbarui" : "tersimpan"}</b> sebagai slot <b>#${res.id}</b>\n` +
      `${p.count} cookie • login: ${p.hasAuth ? "✅" : "❌"} • berlaku s/d: ${p.authExpiresAt ? esc(fmtDate(p.authExpiresAt)) : "tidak diketahui"}` +
      (p.warnings.length ? `\n⚠️ ${p.warnings.map(esc).join("\n⚠️ ")}` : "") +
      (deleteSource ? "\n🧹 Pesan berisi cookie sudah dihapus." : "\n💡 Hapus pesan/file cookie tadi dari chat bila perlu.");
    const sent = await ctx.reply(`${head}\n\n🧪 Mengetes cookie ke YouTube...`, HTML);

    try {
      const rep = await testCookieHealth(res.id);
      const r = rep.slots[0];
      const verdict = r?.ok
        ? "✅ <b>Cookie sehat</b> — YouTube menerima cookie ini dan siap dirotasi."
        : `❌ <b>Tes gagal:</b> ${esc(diagnoseError(r?.message).title)}\n<i>${esc((r?.message || "").slice(0, 140))}</i>`;
      await ctx.api.editMessageText(sent.chat.id, sent.message_id, `${head}\n\n${verdict}`, HTML);
    } catch (err) {
      console.error("[antibot] tes cookie gagal:", err);
      await ctx.api.editMessageText(sent.chat.id, sent.message_id, `${head}\n\n⚠️ Tes tidak bisa dijalankan. Coba /cookies → 🧪 Tes Kesehatan.`, HTML).catch(() => {});
    }
  }

  // ── /cookies ──
  bot.command("cookies", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const arg = String(ctx.match || "").trim();
    const [sub, ...rest] = arg.split(/\s+/);
    const value = arg.slice(sub?.length ?? 0).trim();
    const cmd = (sub || "").toLowerCase();

    try {
      if (cmd === "add" || cmd === "tambah") {
        if (!value) {
          setAwaiting(String(ctx.from!.id));
          await ctx.reply("📤 Kirim file <code>cookies.txt</code> atau tempel isi cookie sekarang (berlaku 10 menit).", HTML);
          return;
        }
        await ingestCookies(ctx, value, undefined, true);
        return;
      }
      if (cmd === "test" || cmd === "tes" || cmd === "cek") {
        const wait = await ctx.reply("🧪 Mengetes IP server & semua cookie... (bisa sampai 1-2 menit)");
        const rep = await testCookieHealth();
        await ctx.api.editMessageText(wait.chat.id, wait.message_id, formatTestReport(rep, true), HTML);
        return;
      }
      if (cmd === "remove" || cmd === "hapus" || cmd === "del") {
        const id = parseInt(value, 10);
        if (!Number.isFinite(id)) {
          await ctx.reply("Format: <code>/cookies remove &lt;nomor slot&gt;</code>", HTML);
          return;
        }
        const ok = await deleteCookieSlot(id);
        await ctx.reply(ok ? `🗑 Slot #${id} dihapus.` : `❌ Slot #${id} tidak ditemukan.`);
        return;
      }
      if (cmd === "clear" || cmd === "reset") {
        const n = await clearCookieSlots();
        await ctx.reply(`🧹 ${n} slot cookie dihapus.`);
        return;
      }
      await sendPanel(ctx);
    } catch (err) {
      console.error("[antibot] /cookies gagal:", err);
      await ctx.reply(`❌ Gagal: ${esc(err instanceof Error ? err.message : String(err))}`, HTML);
    }
  });

  bot.callbackQuery("ab_cookies", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    await ctx.answerCallbackQuery();
    await sendPanel(ctx);
  });

  bot.callbackQuery("ab_cookie_add", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    setAwaiting(String(ctx.from.id));
    await ctx.answerCallbackQuery();
    await ctx.reply(
      "📤 <b>Upload cookie</b>\nKirim file <code>cookies.txt</code> (Netscape) atau JSON ekspor ekstensi, atau tempel isinya / string cookie “nama=nilai; nama2=nilai2” di chat ini. Berlaku 10 menit.\n\n" +
        "Tips: login YouTube di jendela <i>incognito</i>, buka youtube.com/robots.txt, ekspor cookie dengan ekstensi “Get cookies.txt LOCALLY”, lalu tutup jendela incognito.",
      HTML
    );
  });

  bot.callbackQuery("ab_cookie_test", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    await ctx.answerCallbackQuery("🧪 Mengetes...");
    const wait = await ctx.reply("🧪 Mengetes IP server & semua cookie... (bisa sampai 1-2 menit)");
    try {
      const rep = await testCookieHealth();
      await ctx.api.editMessageText(wait.chat.id, wait.message_id, formatTestReport(rep, true), HTML);
    } catch (err) {
      await ctx.api.editMessageText(wait.chat.id, wait.message_id, `❌ Tes gagal: ${esc(err instanceof Error ? err.message : String(err))}`, HTML).catch(() => {});
    }
  });

  bot.callbackQuery(/^ab_cookie_del_(\d+)$/, async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const id = parseInt(ctx.match[1], 10);
    const ok = await deleteCookieSlot(id);
    await ctx.answerCallbackQuery(ok ? `🗑 Slot #${id} dihapus` : "Slot tidak ditemukan");
    await sendPanel(ctx, true);
  });

  bot.callbackQuery("ab_cookie_clear_ask", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    await ctx.answerCallbackQuery();
    await ctx.reply("⚠️ Hapus <b>semua</b> slot cookie dari database?", {
      ...HTML,
      reply_markup: new InlineKeyboard().text("Ya, hapus semua", "ab_cookie_clear_yes").text("Batal", "ab_cookie_clear_no"),
    });
  });
  bot.callbackQuery("ab_cookie_clear_yes", async (ctx) => {
    if (!(await requireAdmin(ctx))) return;
    const n = await clearCookieSlots();
    await ctx.answerCallbackQuery(`🧹 ${n} slot dihapus`);
    await ctx.editMessageText(`🧹 ${n} slot cookie dihapus.`).catch(() => {});
  });
  bot.callbackQuery("ab_cookie_clear_no", async (ctx) => {
    await ctx.answerCallbackQuery("Dibatalkan");
    await ctx.editMessageText("Dibatalkan.").catch(() => {});
  });

  // ── Unggah file cookie (admin) ──
  bot.on("message:document", async (ctx, next) => {
    const uid = String(ctx.from?.id ?? "");
    if (!isAdmin(uid)) return next();
    const doc = ctx.message.document;
    const name = (doc.file_name || "").toLowerCase();
    const caption = ctx.message.caption || "";
    const waiting = isAwaiting(uid);
    const plausible = waiting || /cookie/.test(name) || /^\/cookies/i.test(caption) || /\.(txt|json)$/.test(name);
    if (!plausible) return next();
    if ((doc.file_size ?? 0) > 1_000_000) {
      if (waiting || /cookie/.test(name)) await ctx.reply("❌ File terlalu besar (maks 1 MB).");
      return next();
    }
    try {
      const f = await ctx.api.getFile(doc.file_id);
      if (!f.file_path) throw new Error("Telegram tidak memberi path file");
      const res = await fetch(`https://api.telegram.org/file/bot${ctx.api.token}/${f.file_path}`);
      if (!res.ok) throw new Error(`Unduh file dari Telegram gagal (HTTP ${res.status})`);
      const text = await res.text();
      if (!waiting && !/cookie/.test(name) && !/^\/cookies/i.test(caption) && !looksLikeCookieText(text)) return next();
      await ingestCookies(ctx, text, (doc.file_name || "").replace(/\.[a-z0-9]+$/i, "").slice(0, 40) || undefined, false);
    } catch (err) {
      console.error("[antibot] unggah file cookie gagal:", err);
      await ctx.reply(`❌ Gagal membaca file: ${esc(err instanceof Error ? err.message : String(err))}`, HTML);
    }
  });

  // ── Tempel cookie sebagai teks (admin) — harus sebelum handler link video ──
  bot.on("message:text", async (ctx, next) => {
    const text = ctx.message.text;
    if (text.startsWith("/")) return next();
    const uid = String(ctx.from?.id ?? "");
    if (!isAdmin(uid)) return next();
    if (!isAwaiting(uid) && !looksLikeCookieText(text)) return next();
    try {
      await ingestCookies(ctx, text, undefined, true);
    } catch (err) {
      console.error("[antibot] simpan cookie teks gagal:", err);
      await ctx.reply(`❌ Gagal menyimpan cookie: ${esc(err instanceof Error ? err.message : String(err))}`, HTML);
    }
  });

  // ── /retry ──
  async function startRetry(ctx: Context, jobId: string) {
    await db.update(clipJobs).set({ status: "queued", errorMessage: null, updatedAt: new Date() }).where(eq(clipJobs.jobId, jobId));
    void deps.runJob(ctx, jobId).catch((err) => console.error("[antibot] /retry gagal:", err));
  }

  bot.command("retry", async (ctx) => {
    const uid = String(ctx.from?.id ?? "");
    if (!uid) return;
    const arg = String(ctx.match || "").trim().replace(/^#/, "");
    const admin = isAdmin(uid);

    try {
      if (!arg) {
        const rows = await db
          .select()
          .from(clipJobs)
          .where(admin ? eq(clipJobs.status, "error") : and(eq(clipJobs.status, "error"), eq(clipJobs.telegramUserId, uid)))
          .orderBy(desc(clipJobs.updatedAt))
          .limit(6);
        if (!rows.length) {
          await ctx.reply("✅ Tidak ada job berstatus error. Kirim link video untuk mulai.");
          return;
        }
        const kb = new InlineKeyboard();
        const lines = rows.map((j, i) => {
          const d = diagnoseError(j.errorMessage);
          kb.text(`🔄 ${j.jobId.slice(0, 8)}`, `retry_job_${j.jobId}`);
          if (i % 2 === 1) kb.row();
          return `• <code>${esc(j.jobId.slice(0, 8))}</code> ${d.emoji} ${esc(d.title)} — ${esc(fmtAgo(j.updatedAt))}\n   <i>${esc((j.videoTitle || j.sourceUrl).slice(0, 70))}</i>`;
        });
        await ctx.reply(`🔄 <b>Job error${admin ? " (semua user)" : ""}</b>\n\n${lines.join("\n")}\n\nTekan tombol atau ketik <code>/retry ID</code>.`, { ...HTML, reply_markup: kb });
        return;
      }

      if (!/^[a-f0-9-]{6,36}$/i.test(arg)) {
        await ctx.reply("Format: <code>/retry &lt;job_id&gt;</code> (ID penuh atau 6–8 huruf pertama). Ketik /retry saja untuk melihat daftar.", HTML);
        return;
      }
      const rows = await db
        .select()
        .from(clipJobs)
        .where(sql`${clipJobs.jobId} LIKE ${arg.toLowerCase() + "%"}`)
        .limit(3);
      if (!rows.length) {
        await ctx.reply("❌ Job tidak ditemukan.");
        return;
      }
      if (rows.length > 1) {
        await ctx.reply("⚠️ ID terlalu pendek — cocok dengan lebih dari satu job. Tulis lebih banyak karakter.");
        return;
      }
      const job = rows[0];
      if (job.telegramUserId !== uid && !admin) {
        await ctx.reply("🔒 Job ini bukan milikmu.");
        return;
      }
      if (job.status !== "error") {
        await ctx.reply(`ℹ️ Job <code>${esc(job.jobId.slice(0, 8))}</code> berstatus <b>${esc(job.status)}</b> — /retry hanya untuk job berstatus error.`, HTML);
        return;
      }
      await ctx.reply(`🔄 Mengulang job <code>${esc(job.jobId.slice(0, 8))}</code>...`, HTML);
      await startRetry(ctx, job.jobId);
    } catch (err) {
      console.error("[antibot] /retry gagal:", err);
      await ctx.reply(`❌ Gagal: ${esc(err instanceof Error ? err.message : String(err))}`, HTML);
    }
  });
}
