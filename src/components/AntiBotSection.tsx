/**
 * 🛡️ ANTI-BOT DOWNLOADER, COOKIE ROTATOR & AUTO-RETRY — section dashboard (FITUR BARU!)
 * Server component terpisah supaya src/app/page.tsx hampir tidak berubah (hanya 1 import + 1 baris).
 * Konfigurasi: src/lib/antibot-config.ts · Downloader: src/lib/antibot-downloader.ts
 * Cookie diunggah lewat Telegram (/cookies) — nilai cookie TIDAK pernah ditampilkan di sini.
 */
import { STRATEGY_LABELS, getAntiBotConfigSummary } from "@/lib/antibot-config";
import { getAntiBotStats } from "@/lib/antibot-stats";

async function loadStats() {
  try {
    return await getAntiBotStats(24);
  } catch {
    return null;
  }
}

function Row({ k, v, hint }: { k: string; v: string; hint?: string }) {
  return (
    <div>
      <span className="text-yellow-300">{k}</span> = <span className="text-emerald-400">{v}</span>
      {hint && <span className="text-slate-600"> ← {hint}</span>}
    </div>
  );
}

function fmt(d: Date | null | undefined): string {
  if (!d) return "–";
  try {
    return d.toLocaleString("id-ID", { timeZone: process.env.SCHEDULER_TIMEZONE || "Asia/Jakarta", hour12: false, dateStyle: "short", timeStyle: "short" });
  } catch {
    return d.toISOString();
  }
}

const STATUS_STYLE: Record<string, string> = {
  ok: "text-emerald-300",
  unknown: "text-slate-400",
  blocked: "text-amber-300",
  expired: "text-red-400",
};

export default async function AntiBotSection() {
  const cfg = getAntiBotConfigSummary();
  const stats = await loadStats();
  const now = Date.now();
  const slots = stats?.slots ?? [];
  const healthy = slots.filter(
    (s) => s.status !== "expired" && !(s.cooldownUntil && s.cooldownUntil.getTime() > now) && !(s.authExpiresAt && s.authExpiresAt.getTime() < now)
  ).length;

  return (
    <section className="bg-gradient-to-br from-rose-500/10 to-orange-600/10 border-2 border-rose-500/40 rounded-2xl p-6 space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-bold text-white flex items-center gap-2">
            🛡️ Anti-Bot Downloader, Cookie Rotator &amp; Auto-Retry
            <span className="text-[10px] bg-rose-500 text-white px-2 py-0.5 rounded-full font-semibold">BARU!</span>
          </h2>
          <p className="text-slate-400 text-sm mt-1 max-w-3xl">
            IP datacenter Railway sering diblokir YouTube (“Sign in to confirm you’re not a bot” / HTTP 403). Download kini
            otomatis fallback: yt-dlp → yt-dlp + cookies (diputar antar akun) → Cobalt / Piped / Invidious, lalu diulang
            maksimal {cfg.maxRetries}x dengan jeda exponential backoff. Error Telegram disertai diagnosis + tombol 🔄 Coba Lagi.
          </p>
        </div>
        <span
          className={`text-xs px-3 py-1.5 rounded-full border font-semibold ${
            cfg.enabled ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300" : "bg-slate-700/40 border-slate-600 text-slate-400"
          }`}
        >
          {cfg.enabled ? "✅ AKTIF" : "⚪ NONAKTIF (downloader lama)"}
        </span>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-center">
        <div className="bg-slate-900/60 rounded-xl p-3 border border-slate-700/50">
          <div className="text-xs text-slate-500">Cookie siap pakai</div>
          <div className={`font-semibold mt-1 ${healthy > 0 ? "text-emerald-300" : "text-amber-300"}`}>
            {cfg.cookiesEnabled ? `${healthy} / ${slots.length} slot` : "⚪ Nonaktif"}
          </div>
        </div>
        <div className="bg-slate-900/60 rounded-xl p-3 border border-slate-700/50">
          <div className="text-xs text-slate-500">Auto-retry</div>
          <div className="text-emerald-300 font-semibold mt-1">
            {cfg.maxRetries}x • {cfg.retryDelaySeconds}s ×{cfg.retryBackoff}
          </div>
        </div>
        <div className="bg-slate-900/60 rounded-xl p-3 border border-slate-700/50">
          <div className="text-xs text-slate-500">Download sukses (24 jam)</div>
          <div className="text-green-400 font-bold text-xl mt-1">{stats?.totalOk ?? "–"}</div>
        </div>
        <div className="bg-slate-900/60 rounded-xl p-3 border border-slate-700/50">
          <div className="text-xs text-slate-500">Percobaan gagal (24 jam)</div>
          <div className="text-red-400 font-bold text-xl mt-1">{stats?.totalFailed ?? "–"}</div>
        </div>
      </div>

      <div className="bg-slate-900/50 rounded-xl p-4 border border-slate-700/50">
        <div className="text-sm font-semibold text-slate-300 mb-2">🔗 Urutan fallback aktif</div>
        <div className="flex flex-wrap items-center gap-1 text-xs">
          {cfg.order.map((id, i) => {
            const skipped =
              (id === "cobalt" && !cfg.cobaltUrl) || (id === "ytdlp_cookies" && !cfg.cookiesEnabled);
            return (
              <span key={id} className="flex items-center gap-1">
                {i > 0 && <span className="text-slate-600">→</span>}
                <span
                  className={`px-2 py-1 rounded-lg border ${
                    skipped ? "bg-slate-800/60 border-slate-700 text-slate-600 line-through" : "bg-rose-500/10 border-rose-500/30 text-rose-200"
                  }`}
                >
                  {STRATEGY_LABELS[id]}
                </span>
              </span>
            );
          })}
        </div>
        <p className="text-xs text-slate-500 mt-2">
          Cobalt hanya aktif bila <code className="text-blue-300">YTDLP_FALLBACK_COBALT_URL</code> diisi. Piped &amp; Invidious khusus link YouTube.
        </p>
      </div>

      <div className="bg-slate-900/50 rounded-xl p-4 border border-slate-700/50">
        <div className="text-sm font-semibold text-slate-300 mb-2">🍪 Slot cookie YouTube (diunggah admin via Telegram <code className="text-blue-300">/cookies</code>)</div>
        {slots.length === 0 ? (
          <p className="text-xs text-slate-500">
            Belum ada cookie di database. Kirim file <code className="text-blue-300">cookies.txt</code> ke bot Telegram (akun admin) — tersimpan
            permanen, tidak perlu redeploy Railway.
          </p>
        ) : (
          <div className="space-y-1.5">
            {slots.map((s) => (
              <div key={s.id} className="text-xs flex justify-between gap-2 flex-wrap border-b border-slate-800 pb-1.5 last:border-0 last:pb-0">
                <span className="text-slate-300">
                  #{s.id} {s.label} <span className="text-slate-500">· {s.cookieCount} cookie</span>
                </span>
                <span className="text-slate-500">
                  <span className={`font-semibold uppercase ${STATUS_STYLE[s.status] || "text-slate-400"}`}>{s.status}</span> · {s.successCount}✓ {s.failCount}✗ · berlaku s/d {fmt(s.authExpiresAt)}
                  {s.cooldownUntil && s.cooldownUntil.getTime() > now ? ` · cooldown s/d ${fmt(s.cooldownUntil)}` : ""}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {stats && (stats.byStrategy.length > 0 || stats.byReason.length > 0) && (
        <div className="grid md:grid-cols-2 gap-3">
          <div className="bg-slate-900/50 rounded-xl p-4 border border-slate-700/50">
            <div className="text-sm font-semibold text-slate-300 mb-2">📊 Per metode (24 jam)</div>
            <div className="space-y-1 text-xs">
              {stats.byStrategy.map((s) => (
                <div key={s.strategy} className="flex justify-between">
                  <span className="text-slate-300">{STRATEGY_LABELS[s.strategy as keyof typeof STRATEGY_LABELS] ?? s.strategy}</span>
                  <span>
                    <span className="text-green-400">{s.ok}✓</span> <span className="text-red-400">{s.failed}✗</span>
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="bg-slate-900/50 rounded-xl p-4 border border-slate-700/50">
            <div className="text-sm font-semibold text-slate-300 mb-2">🩺 Penyebab gagal (24 jam)</div>
            <div className="space-y-1 text-xs">
              {stats.byReason.length === 0 && <span className="text-slate-500">Tidak ada kegagalan 🎉</span>}
              {stats.byReason.map((r) => (
                <div key={r.reason} className="flex justify-between">
                  <span className="text-slate-300">{r.reason}</span>
                  <span className="text-amber-300">{r.count}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="bg-slate-900/80 rounded-xl p-4 border border-slate-700/50 text-xs font-mono space-y-1">
        <div className="text-slate-400 font-sans text-sm font-semibold mb-1">⚙️ Cara mengubah (Railway → Variables → restart)</div>
        <Row k="ANTIBOT_ENABLED" v={String(cfg.enabled)} hint="false = kembali ke downloader lama" />
        <Row k="YTDLP_COOKIES_ENABLED" v={String(cfg.cookiesEnabled)} hint="pakai cookie dari /cookies" />
        <Row k="YTDLP_FALLBACK_COBALT_URL" v={cfg.cobaltUrl || "(kosong)"} hint="mis. https://api.cobalt.tools" />
        <Row k="YTDLP_FALLBACK_COBALT_API_KEY" v={cfg.cobaltKeySet ? "(terpasang)" : "(kosong)"} hint="opsional" />
        <Row k="YTDLP_FALLBACK_PIPED_URL" v={cfg.pipedUrls.join(",")} hint="pisah koma" />
        <Row k="YTDLP_FALLBACK_INVIDIOUS_URL" v={cfg.invidiousUrls.join(",")} hint="pisah koma" />
        <Row k="YTDLP_FALLBACK_ORDER" v={cfg.order.join(",")} hint="ytdlp, ytdlp_cookies, cobalt, piped, invidious" />
        <Row k="YTDLP_PROXY" v={cfg.proxySet ? "(terpasang)" : "(kosong)"} hint="proxy residential = solusi paling ampuh" />
        <Row k="JOB_MAX_RETRIES" v={String(cfg.maxRetries)} />
        <Row k="JOB_RETRY_DELAY_SECONDS" v={String(cfg.retryDelaySeconds)} hint={`× JOB_RETRY_BACKOFF=${cfg.retryBackoff}, maks ${cfg.retryMaxDelaySeconds}s`} />
        <Row k="YTDLP_COOKIES_COOLDOWN_MINUTES" v={String(cfg.cookieCooldownMinutes)} hint="istirahat cookie yang kena bot-check" />
        <Row k="YTDLP_COOKIES_MAX_SLOTS" v={String(cfg.cookieMaxSlots)} />
        <div className="text-slate-500 font-sans pt-2">
          💬 Telegram (admin): <code className="text-blue-300">/cookies</code> · <code className="text-blue-300">/retry</code> — logika:{" "}
          <code className="text-blue-300">src/lib/antibot-downloader.ts</code>, pengaturan &amp; teks diagnosis:{" "}
          <code className="text-blue-300">src/lib/antibot-config.ts</code>
        </div>
      </div>
    </section>
  );
}
