// [E5] GET /api/cron/partner-events — zegar zdarzeń partnerów (CONTRACT.md §0c D41–D42, §3, Z83).
// Właściciel: Eryk. Woła go cron-job.org co minutę z Authorization: Bearer <CRON_SECRET>. Bez limitu ruchu.
import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/app/api/cron/authorized";
import { jsonError, withErrorHandling } from "@/lib/errors";
import { CLOCK_BUDGET_MS, deliverDueWebhooks, sweepPartnerEvents } from "@/lib/partnerEvents";

export const dynamic = "force-dynamic";

/**
 * Odpowiedź wychodzi przed 30 s cron-job.org (CLOCK_BUDGET_MS + jedna próba ≤ 5 s). Pierwsze próby nowych
 * zdarzeń idą po odpowiedzi (after) — Vercel daje funkcji na to do 60 s.
 */
export const maxDuration = 60;

export const GET = withErrorHandling("GET /api/cron/partner-events", async (req: Request) => {
  if (!isCronAuthorized(req)) return jsonError(401, "UNAUTHORIZED", "Brak dostępu.");
  // Jeden budżet na cały przebieg: sweep i dostawy zaczynają nową pracę tylko do deadline.
  const deadline = Date.now() + CLOCK_BUDGET_MS;
  const events = await sweepPartnerEvents(deadline);
  const { delivered, failed } = await deliverDueWebhooks(deadline);
  return NextResponse.json({ events, delivered, failed }, { headers: { "Cache-Control": "no-store" } });
});
