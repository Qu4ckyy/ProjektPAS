// [E5] GET /api/cron/partner-events — zegar zdarzeń partnerów (CONTRACT.md §0c D41–D42, §3, Z83).
// Właściciel: Eryk. Woła go cron-job.org co minutę z Authorization: Bearer <CRON_SECRET>. Bez limitu ruchu.
import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/app/api/cron/authorized";
import { jsonError, withErrorHandling } from "@/lib/errors";
import { deliverDueWebhooks, sweepPartnerEvents } from "@/lib/partnerEvents";

export const dynamic = "force-dynamic";

export const GET = withErrorHandling("GET /api/cron/partner-events", async (req: Request) => {
  if (!isCronAuthorized(req)) return jsonError(401, "UNAUTHORIZED", "Brak dostępu.");
  const events = await sweepPartnerEvents();
  const { delivered, failed } = await deliverDueWebhooks();
  return NextResponse.json({ events, delivered, failed }, { headers: { "Cache-Control": "no-store" } });
});
