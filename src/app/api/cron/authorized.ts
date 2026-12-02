// Sprawdzenie sekretu crona — wspólne dla /api/cron/settle (Vercel Cron) i [E4] /api/cron/waitlist
// (cron-job.org co minutę + Vercel raz dziennie). Właściciel: Eryk.
import { timingSafeEqual } from "node:crypto";

/** Authorization: Bearer <CRON_SECRET>. Brak sekretu w env → zawsze false; porównanie stałoczasowe. */
export function isCronAuthorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(req.headers.get("authorization") ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
