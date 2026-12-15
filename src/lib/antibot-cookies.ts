/**
 * 🍪 COOKIE STORE + COOKIE ROTATOR (FITUR BARU!)
 * =====================================================================
 * - Menyimpan beberapa set cookie YouTube di database (tabel antibot_cookies)
 *   sehingga TETAP ADA setelah redeploy Railway (filesystem container reset,
 *   database tidak).
 * - Menerima 3 format input: cookies.txt Netscape, JSON hasil ekspor
 *   ekstensi browser, atau string "Cookie: a=b; c=d" dari DevTools.
 * - Rotator: set cookie dipakai bergantian (yang paling lama tidak dipakai
 *   lebih dulu). Set yang kena "bot check" diistirahatkan (cooldown) lalu
 *   dicoba lagi; set yang ditolak YouTube ditandai kedaluwarsa.
 * - Cookie terbaru juga disalin ke ./cookies.txt (YTDLP_COOKIES_SYNC_LEGACY)
 *   supaya modul lama (Auto-Monitor, Source Guard, Transform) ikut memakainya.
 *
 * Diunggah lewat Telegram → src/lib/antibot-telegram.ts (/cookies).
 * Pengaturan: src/lib/antibot-config.ts. Nilai cookie TIDAK PERNAH dikirim
 * ke dashboard / log.
 */
import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { antibotCookies } from "@/db/schema";
import {
  getCookieCooldownMinutes,
  getCookieMaxSlots,
  getCookieMaxTries,
  isCookieLegacySyncEnabled,
  isCookiesEnabled,
  type FailureCode,
} from "@/lib/antibot-config";

export const ANTIBOT_TMP_DIR = process.env.TMP_DIR || "/tmp/autoclip";

// ─── TABEL (dibuat otomatis, sama seperti pola ensureDriveTable) ────────
let tablesReady: Promise<void> | null = null;
export function ensureAntiBotTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS antibot_cookies (
          id serial PRIMARY KEY,
          label text NOT NULL,
          content text NOT NULL,
          source text NOT NULL DEFAULT 'telegram',
          uploaded_by text,
          cookie_count integer NOT NULL DEFAULT 0,
          auth_expires_at timestamp,
          status text NOT NULL DEFAULT 'unknown',
          success_count integer NOT NULL DEFAULT 0,
          fail_count integer NOT NULL DEFAULT 0,
          last_used_at timestamp,
          last_checked_at timestamp,
          last_error text,
          cooldown_until timestamp,
          created_at timestamp NOT NULL DEFAULT now()
        )
      `);
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS download_attempts (
          id serial PRIMARY KEY,
          job_id text NOT NULL,
          round integer NOT NULL DEFAULT 0,
          strategy text NOT NULL,
          ok boolean NOT NULL,
          reason_code text,
          message text,
          duration_ms integer,
          created_at timestamp NOT NULL DEFAULT now()
        )
      `);
    })().catch((err) => {
      tablesReady = null;
      throw err;
    });
  }
  return tablesReady;
}

// ─── PARSER INPUT COOKIE ───────────────────────────────────────────────
const AUTH_COOKIE_NAMES = [
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "SAPISID",
  "LOGIN_INFO",
  "__Secure-1PSID",
  "__Secure-3PSID",
  "__Secure-1PAPISID",
  "__Secure-3PAPISID",
];
// Cookie yang benar-benar menandakan sesi login (dipakai untuk menghitung masa berlaku).
const SESSION_KEY_NAMES = ["SID", "__Secure-1PSID", "__Secure-3PSID", "SAPISID", "LOGIN_INFO"];

export interface ParsedCookies {
  ok: boolean;
  error?: string;
  netscape: string;
  count: number;
  hasAuth: boolean;
  /** Kedaluwarsa tercepat dari cookie sesi utama (null = tidak diketahui / session cookie). */
  authExpiresAt: Date | null;
  warnings: string[];
}

interface CookieRow {
  domain: string;
  includeSub: boolean;
  path: string;
  secure: boolean;
  expires: number; // epoch detik; 0 = session
  name: string;
  value: string;
  httpOnly: boolean;
}

function rowToLine(c: CookieRow): string {
  const domain = (c.httpOnly ? "#HttpOnly_" : "") + c.domain;
  return [domain, c.includeSub ? "TRUE" : "FALSE", c.path || "/", c.secure ? "TRUE" : "FALSE", String(Math.max(0, Math.floor(c.expires))), c.name, c.value].join("\t");
}

function parseNetscape(text: string): CookieRow[] {
  const rows: CookieRow[] = [];
  for (const rawLine of text.split("\n")) {
    let line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.trim().startsWith("#")) {
      continue;
    }
    let parts = line.split("\t");
    if (parts.length < 7) {
      // Hasil copy-paste Telegram kadang mengubah TAB menjadi spasi.
      const tokens = line.trim().split(/\s+/);
      if (tokens.length < 7) continue;
      parts = [...tokens.slice(0, 6), tokens.slice(6).join(" ")];
    }
    const [domain, sub, p, secure, exp, name, ...rest] = parts;
    if (!domain || !name) continue;
    const expires = Number(exp);
    if (!/^(TRUE|FALSE)$/i.test(sub) || !/^(TRUE|FALSE)$/i.test(secure) || !Number.isFinite(expires)) continue;
    rows.push({
      domain: domain.trim(),
      includeSub: /^TRUE$/i.test(sub),
      path: p || "/",
      secure: /^TRUE$/i.test(secure),
      expires,
      name: name.trim(),
      value: rest.join("\t").replace(/\r$/, ""),
      httpOnly,
    });
  }
  return rows;
}

function parseJsonCookies(text: string): CookieRow[] | null {
  const t = text.trim();
  if (!(t.startsWith("[") || t.startsWith("{"))) return null;
  try {
    const parsed = JSON.parse(t);
    const arr: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cookies) ? parsed.cookies : [];
    const rows: CookieRow[] = [];
    for (const item of arr) {
      const c = item as Record<string, unknown>;
      if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
      const exp = Number(c.expirationDate ?? c.expires ?? c.expiry ?? 0);
      rows.push({
        domain: c.domain,
        includeSub: c.hostOnly === true ? false : c.domain.startsWith("."),
        path: typeof c.path === "string" ? c.path : "/",
        secure: c.secure === true,
        expires: Number.isFinite(exp) ? exp : 0,
        name: c.name,
        value: String(c.value ?? ""),
        httpOnly: c.httpOnly === true,
      });
    }
    return rows;
  } catch {
    return null;
  }
}

function parseHeaderString(text: string): CookieRow[] | null {
  let t = text.trim().replace(/^cookie:\s*/i, "");
  if (t.includes("\n") || t.includes("\t")) return null;
  t = t.replace(/;\s*$/, "");
  const pairs = t.split(/;\s*/);
  if (!pairs.length || !pairs.every((p) => /^[^\s=;]+=/.test(p))) return null;
  const oneYear = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
  return pairs.map((p) => {
    const i = p.indexOf("=");
    const name = p.slice(0, i);
    return {
      domain: ".youtube.com",
      includeSub: true,
      path: "/",
      secure: true,
      expires: oneYear,
      name,
      value: p.slice(i + 1),
      httpOnly: false,
    };
  });
}

/** Cepat menilai apakah teks "terlihat seperti" cookie YouTube (dipakai handler pesan Telegram). */
export function looksLikeCookieText(text: string): boolean {
  const t = text.trim();
  if (t.length < 40) return false;
  if (/^#\s*Netscape HTTP Cookie File/i.test(t)) return true;
  if (/\t(TRUE|FALSE)\t/.test(t) && /(youtube|google)\.com/i.test(t)) return true;
  if (/(^|[;\s"])(SID|__Secure-3PSID|__Secure-1PSID|SAPISID|LOGIN_INFO)=/.test(t) && t.includes(";")) return true;
  if (t.startsWith("[") && /"name"\s*:/.test(t) && /"domain"\s*:/.test(t)) return true;
  return false;
}

export function parseCookieInput(rawInput: string): ParsedCookies {
  const fail = (error: string): ParsedCookies => ({ ok: false, error, netscape: "", count: 0, hasAuth: false, authExpiresAt: null, warnings: [] });
  const text = rawInput.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) return fail("Isi cookie kosong.");
  if (text.length > 1_500_000) return fail("Cookie terlalu besar (maks ±1 MB).");

  let rows: CookieRow[] = parseJsonCookies(text) ?? [];
  if (!rows.length) rows = parseNetscape(text);
  if (!rows.length) rows = parseHeaderString(text) ?? [];
  if (!rows.length) {
    return fail("Format cookie tidak dikenali. Kirim file cookies.txt (Netscape), JSON ekspor ekstensi browser, atau string cookie “nama=nilai; nama2=nilai2”.");
  }

  const warnings: string[] = [];
  const ytRows = rows.filter((r) => /(youtube|google)\.com/i.test(r.domain));
  if (!ytRows.length) warnings.push("Tidak ada cookie untuk domain youtube.com / google.com.");

  const authRows = ytRows.filter((r) => AUTH_COOKIE_NAMES.includes(r.name));
  const hasAuth = authRows.length > 0;
  if (!hasAuth) warnings.push("Tidak ada cookie login (SID / __Secure-3PSID / LOGIN_INFO) — kemungkinan besar tidak membantu melewati bot check. Pastikan ekspor dilakukan saat sudah login YouTube.");

  const nowSec = Date.now() / 1000;
  const sessionExp = authRows
    .filter((r) => SESSION_KEY_NAMES.includes(r.name) && r.expires > 0)
    .map((r) => r.expires);
  const authExpiresAt = sessionExp.length ? new Date(Math.min(...sessionExp) * 1000) : null;
  if (authExpiresAt && authExpiresAt.getTime() / 1000 < nowSec) warnings.push("Cookie login sudah kedaluwarsa menurut tanggal di file.");

  const netscape = ["# Netscape HTTP Cookie File", "# Dibuat oleh Anti-Bot Cookie Store", "", ...rows.map(rowToLine), ""].join("\n");
  return { ok: true, netscape, count: rows.length, hasAuth, authExpiresAt, warnings };
}

// ─── CRUD SLOT ─────────────────────────────────────────────────────────
export type CookieStatus = "unknown" | "ok" | "blocked" | "expired";

export interface CookieSlotInfo {
  id: number;
  label: string;
  source: string;
  uploadedBy: string | null;
  cookieCount: number;
  authExpiresAt: Date | null;
  status: CookieStatus;
  successCount: number;
  failCount: number;
  lastUsedAt: Date | null;
  lastCheckedAt: Date | null;
  lastError: string | null;
  cooldownUntil: Date | null;
  createdAt: Date;
}

const SAFE_COLUMNS = {
  id: antibotCookies.id,
  label: antibotCookies.label,
  source: antibotCookies.source,
  uploadedBy: antibotCookies.uploadedBy,
  cookieCount: antibotCookies.cookieCount,
  authExpiresAt: antibotCookies.authExpiresAt,
  status: antibotCookies.status,
  successCount: antibotCookies.successCount,
  failCount: antibotCookies.failCount,
  lastUsedAt: antibotCookies.lastUsedAt,
  lastCheckedAt: antibotCookies.lastCheckedAt,
  lastError: antibotCookies.lastError,
  cooldownUntil: antibotCookies.cooldownUntil,
  createdAt: antibotCookies.createdAt,
};

export async function listCookieSlots(): Promise<CookieSlotInfo[]> {
  await ensureAntiBotTables();
  const rows = await db.select(SAFE_COLUMNS).from(antibotCookies).orderBy(asc(antibotCookies.id));
  return rows as CookieSlotInfo[];
}

export async function getCookieSlot(id: number): Promise<(CookieSlotInfo & { content: string }) | null> {
  await ensureAntiBotTables();
  const rows = await db.select().from(antibotCookies).where(eq(antibotCookies.id, id));
  return (rows[0] as (CookieSlotInfo & { content: string }) | undefined) ?? null;
}

function hashContent(s: string): string {
  return createHash("sha256").update(s.trim()).digest("hex");
}

/** Nilai cookie sesi (mis. __Secure-3PSID) sebagai sidik jari akun — mendeteksi unggahan ulang akun yang sama. */
function sessionFingerprint(netscape: string): string | null {
  const rows = parseNetscape(netscape).filter((r) => /(youtube|google)\.com/i.test(r.domain));
  const key = rows.find((r) => r.name === "__Secure-3PSID") || rows.find((r) => r.name === "SID") || rows.find((r) => r.name === "LOGIN_INFO");
  return key ? hashContent(key.name + "=" + key.value.slice(0, 40)) : null;
}

export interface AddCookieResult {
  ok: boolean;
  error?: string;
  id?: number;
  replaced?: boolean;
  parsed?: ParsedCookies;
}

export async function addCookieSlot(rawInput: string, opts: { uploadedBy?: string; label?: string; source?: string } = {}): Promise<AddCookieResult> {
  await ensureAntiBotTables();
  const parsed = parseCookieInput(rawInput);
  if (!parsed.ok) return { ok: false, error: parsed.error, parsed };

  const existing = await db.select({ id: antibotCookies.id, content: antibotCookies.content, label: antibotCookies.label }).from(antibotCookies).orderBy(asc(antibotCookies.id));
  const newFp = sessionFingerprint(parsed.netscape);
  const dup = existing.find((e) => hashContent(e.content) === hashContent(parsed.netscape) || (newFp && sessionFingerprint(e.content) === newFp));

  const values = {
    content: parsed.netscape,
    cookieCount: parsed.count,
    authExpiresAt: parsed.authExpiresAt,
    status: "unknown",
    lastError: null,
    cooldownUntil: null,
    uploadedBy: opts.uploadedBy ?? null,
  };

  if (dup) {
    await db.update(antibotCookies).set(values).where(eq(antibotCookies.id, dup.id));
    await syncLegacyCookieFile().catch(() => {});
    return { ok: true, id: dup.id, replaced: true, parsed };
  }

  if (existing.length >= getCookieMaxSlots()) {
    return {
      ok: false,
      error: `Slot cookie penuh (${existing.length}/${getCookieMaxSlots()}). Hapus salah satu dengan /cookies remove <nomor> atau naikkan YTDLP_COOKIES_MAX_SLOTS.`,
      parsed,
    };
  }

  const label = (opts.label || "").trim().slice(0, 40) || `Cookie ${new Date().toISOString().slice(0, 10)}`;
  const inserted = await db
    .insert(antibotCookies)
    .values({ ...values, label, source: opts.source || "telegram" })
    .returning({ id: antibotCookies.id });
  await syncLegacyCookieFile().catch(() => {});
  return { ok: true, id: inserted[0].id, replaced: false, parsed };
}

export async function deleteCookieSlot(id: number): Promise<boolean> {
  await ensureAntiBotTables();
  const res = await db.delete(antibotCookies).where(eq(antibotCookies.id, id)).returning({ id: antibotCookies.id });
  return res.length > 0;
}

export async function clearCookieSlots(): Promise<number> {
  await ensureAntiBotTables();
  const res = await db.delete(antibotCookies).returning({ id: antibotCookies.id });
  return res.length;
}

// ─── ROTATOR ───────────────────────────────────────────────────────────
export interface CookieCandidate {
  /** 0 = cookies.txt bawaan repo (tidak ada di database). */
  id: number;
  label: string;
  content: string;
}

// Cooldown set bawaan (id 0) disimpan di memori — tidak punya baris database.
let bundledCooldownUntil = 0;

function readBundledCookies(): string | null {
  try {
    const p = path.join(process.cwd(), "cookies.txt");
    if (!fs.existsSync(p)) return null;
    const text = fs.readFileSync(p, "utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

export interface CandidateSelection {
  candidates: CookieCandidate[];
  total: number;
  /** Jumlah set yang dilewati karena cooldown / kedaluwarsa. */
  skipped: number;
}

/** Urutan rotasi: yang paling lama tidak dipakai lebih dulu; set bawaan repo selalu terakhir. */
export async function getCookieCandidates(): Promise<CandidateSelection> {
  if (!isCookiesEnabled()) return { candidates: [], total: 0, skipped: 0 };
  await ensureAntiBotTables();
  const now = new Date();
  const rows = await db
    .select()
    .from(antibotCookies)
    .orderBy(sql`last_used_at ASC NULLS FIRST`, asc(antibotCookies.id));

  const eligible = rows.filter(
    (r) =>
      r.status !== "expired" &&
      !(r.cooldownUntil && r.cooldownUntil > now) &&
      !(r.authExpiresAt && r.authExpiresAt < now)
  );
  const candidates: CookieCandidate[] = eligible.map((r) => ({ id: r.id, label: r.label, content: r.content }));
  let total = rows.length;
  let skipped = rows.length - eligible.length;

  const bundled = readBundledCookies();
  if (bundled) {
    const bundledParsed = parseCookieInput(bundled);
    const bundledHash = bundledParsed.ok ? hashContent(bundledParsed.netscape) : null;
    const sameAsSlot = bundledHash ? rows.some((r) => hashContent(r.content) === bundledHash) : false;
    const bundledFp = bundledParsed.ok ? sessionFingerprint(bundledParsed.netscape) : null;
    const sameAccount = bundledFp ? rows.some((r) => sessionFingerprint(r.content) === bundledFp) : false;
    if (!sameAsSlot && !sameAccount) {
      total += 1;
      if (Date.now() >= bundledCooldownUntil) candidates.push({ id: 0, label: "cookies.txt bawaan", content: bundled });
      else skipped += 1;
    }
  }
  return { candidates: candidates.slice(0, getCookieMaxTries()), total, skipped };
}

/** Tulis cookie ke file sementara (yt-dlp boleh menimpanya; aslinya aman di database). */
export function materializeCookieFile(content: string, name: string): { filePath: string; cleanup: () => void } {
  const dir = path.join(ANTIBOT_TMP_DIR, "antibot-cookies");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${name.replace(/[^\w.-]/g, "_")}.txt`);
  fs.writeFileSync(filePath, content.endsWith("\n") ? content : content + "\n", { mode: 0o600 });
  return {
    filePath,
    cleanup: () => {
      try {
        fs.unlinkSync(filePath);
      } catch {
        /* ignore */
      }
    },
  };
}

export async function markCookieResult(id: number, ok: boolean, code?: FailureCode, message?: string): Promise<void> {
  try {
    if (id === 0) {
      if (!ok && (code === "botcheck" || code === "cookiesinvalid")) bundledCooldownUntil = Date.now() + getCookieCooldownMinutes() * 60_000;
      if (ok) bundledCooldownUntil = 0;
      return;
    }
    await ensureAntiBotTables();
    const now = new Date();
    if (ok) {
      await db
        .update(antibotCookies)
        .set({
          successCount: sql`${antibotCookies.successCount} + 1`,
          status: "ok",
          lastUsedAt: now,
          lastError: null,
          cooldownUntil: null,
        })
        .where(eq(antibotCookies.id, id));
      return;
    }
    const patch: Partial<typeof antibotCookies.$inferInsert> = {
      lastUsedAt: now,
      lastError: (message || code || "gagal").slice(0, 300),
    };
    if (code === "botcheck") {
      patch.status = "blocked";
      patch.cooldownUntil = new Date(now.getTime() + getCookieCooldownMinutes() * 60_000);
    } else if (code === "cookiesinvalid") {
      patch.status = "expired";
    }
    await db
      .update(antibotCookies)
      .set({ ...patch, failCount: sql`${antibotCookies.failCount} + 1` })
      .where(eq(antibotCookies.id, id));
  } catch (err) {
    console.error("[antibot] markCookieResult gagal:", err);
  }
}

/** Dipakai tes kesehatan: simpan hasil tes ke baris slot. */
export async function recordCookieHealthCheck(id: number, ok: boolean, code: FailureCode | null, message: string | null): Promise<void> {
  if (id === 0) {
    if (ok) bundledCooldownUntil = 0;
    return;
  }
  await ensureAntiBotTables();
  const now = new Date();
  const status: CookieStatus = ok ? "ok" : code === "cookiesinvalid" ? "expired" : "blocked";
  await db
    .update(antibotCookies)
    .set({
      status,
      lastCheckedAt: now,
      lastError: ok ? null : (message || code || "gagal").slice(0, 300),
      cooldownUntil: ok ? null : code === "botcheck" ? new Date(now.getTime() + getCookieCooldownMinutes() * 60_000) : null,
    })
    .where(eq(antibotCookies.id, id));
}

// ─── SINKRON KE ./cookies.txt (modul lama) ─────────────────────────────
/** Salin set cookie terbaik ke ./cookies.txt — best-effort, tidak pernah melempar error. */
export async function syncLegacyCookieFile(): Promise<boolean> {
  if (!isCookieLegacySyncEnabled() || !isCookiesEnabled()) return false;
  try {
    await ensureAntiBotTables();
    const rows = await db
      .select({ content: antibotCookies.content, status: antibotCookies.status, authExpiresAt: antibotCookies.authExpiresAt })
      .from(antibotCookies)
      .where(sql`${antibotCookies.status} <> 'expired'`)
      .orderBy(desc(antibotCookies.id));
    const now = new Date();
    const best =
      rows.find((r) => r.status === "ok" && !(r.authExpiresAt && r.authExpiresAt < now)) ||
      rows.find((r) => !(r.authExpiresAt && r.authExpiresAt < now));
    if (!best) return false;
    fs.writeFileSync(path.join(process.cwd(), "cookies.txt"), best.content, { mode: 0o600 });
    return true;
  } catch (err) {
    console.warn("[antibot] Sinkron cookies.txt dilewati:", err instanceof Error ? err.message : err);
    return false;
  }
}

/** Dipanggil saat boot (src/instrumentation.ts) — memulihkan cookie unggahan admin setelah redeploy. */
export async function restoreAntiBotCookies(): Promise<void> {
  try {
    const ok = await syncLegacyCookieFile();
    if (ok) console.log("[antibot] Cookie dari database dipulihkan ke cookies.txt");
  } catch (err) {
    console.warn("[antibot] Restore cookie gagal:", err instanceof Error ? err.message : err);
  }
}
