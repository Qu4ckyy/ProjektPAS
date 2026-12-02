// GET /api/cron/waitlist — zegar kolejek (CONTRACT.md §3 [E4], D26, Z69). Właściciel: Eryk.
// Woła go cron-job.org co minutę i Vercel Cron raz dziennie (zapas), z Authorization: Bearer <CRON_SECRET>.
// Bez limitu ruchu.
import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/app/api/cron/authorized";
import { jsonError, withErrorHandling } from "@/lib/errors";
import { retryOfferEmails } from "@/lib/mail";
import { processAllWaitlists } from "@/lib/offers";
import type { CronWaitlistResponse } from "@/lib/types";

export const dynamic = "force-dynamic";

export const GET = withErrorHandling("GET /api/cron/waitlist", async (req: Request) => {
  if (!isCronAuthorized(req)) return jsonError(401, "UNAUTHORIZED", "Brak dostępu.");
  const { events, offered, missed } = await processAllWaitlists();
  const emails = await retryOfferEmails();
  const res: CronWaitlistResponse = { events, offered, missed, emails };
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
});
