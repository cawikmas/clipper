/**
 * 🛡️ ANTI-BOT — STATISTIK (dashboard + /cookies di Telegram)
 * Hanya membaca; tidak mengubah apa pun. Nilai cookie tidak pernah ikut keluar.
 */
import { desc, gte, sql } from "drizzle-orm";
import { db } from "@/db";
import { downloadAttempts } from "@/db/schema";
import { ensureAntiBotTables, listCookieSlots, type CookieSlotInfo } from "@/lib/antibot-cookies";

export interface AntiBotStats {
  windowHours: number;
  byStrategy: { strategy: string; ok: number; failed: number }[];
  byReason: { reason: string; count: number }[];
  recent: { jobId: string; round: number; strategy: string; ok: boolean; reasonCode: string | null; message: string | null; createdAt: Date }[];
  slots: CookieSlotInfo[];
  totalOk: number;
  totalFailed: number;
}

export async function getAntiBotStats(windowHours = 24): Promise<AntiBotStats> {
  await ensureAntiBotTables();
  const since = new Date(Date.now() - windowHours * 3600_000);

  const strat = await db
    .select({
      strategy: downloadAttempts.strategy,
      ok: downloadAttempts.ok,
      n: sql<number>`count(*)::int`,
    })
    .from(downloadAttempts)
    .where(gte(downloadAttempts.createdAt, since))
    .groupBy(downloadAttempts.strategy, downloadAttempts.ok);

  const map = new Map<string, { strategy: string; ok: number; failed: number }>();
  for (const r of strat) {
    const e = map.get(r.strategy) ?? { strategy: r.strategy, ok: 0, failed: 0 };
    if (r.ok) e.ok += r.n;
    else e.failed += r.n;
    map.set(r.strategy, e);
  }
  const byStrategy = [...map.values()];

  const reasons = await db
    .select({ reason: downloadAttempts.reasonCode, n: sql<number>`count(*)::int` })
    .from(downloadAttempts)
    .where(sql`${downloadAttempts.createdAt} >= ${since} AND ${downloadAttempts.ok} = false`)
    .groupBy(downloadAttempts.reasonCode)
    .orderBy(desc(sql`count(*)`));

  const recent = await db
    .select({
      jobId: downloadAttempts.jobId,
      round: downloadAttempts.round,
      strategy: downloadAttempts.strategy,
      ok: downloadAttempts.ok,
      reasonCode: downloadAttempts.reasonCode,
      message: downloadAttempts.message,
      createdAt: downloadAttempts.createdAt,
    })
    .from(downloadAttempts)
    .orderBy(desc(downloadAttempts.id))
    .limit(8);

  return {
    windowHours,
    byStrategy,
    byReason: reasons.map((r) => ({ reason: r.reason || "unknown", count: r.n })),
    recent,
    slots: await listCookieSlots(),
    totalOk: byStrategy.reduce((a, b) => a + b.ok, 0),
    totalFailed: byStrategy.reduce((a, b) => a + b.failed, 0),
  };
}
