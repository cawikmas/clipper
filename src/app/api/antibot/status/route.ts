import { getAntiBotConfigSummary } from "@/lib/antibot-config";
import { getAntiBotStats } from "@/lib/antibot-stats";

export const dynamic = "force-dynamic";

/**
 * 🛡️ Anti-Bot — status konfigurasi, slot cookie (tanpa isi cookie) & statistik 24 jam.
 * Aman dibuka publik: tidak memuat nilai cookie / API key.
 */
export async function GET() {
  const config = getAntiBotConfigSummary();
  try {
    const stats = await getAntiBotStats(24);
    return Response.json({ ok: true, config, stats });
  } catch (err) {
    return Response.json({ ok: false, config, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
