// GET i DELETE /api/waitlist/:id — odczyt i wypisanie z listy oczekujących (CONTRACT.md §3 [E4], D30, D33).
// Właściciel: Kamil. Odpowiedź bez e-maila i imienia (Z62).
import { NextResponse } from "next/server";
import { jsonError, rateLimited, withErrorHandling } from "@/lib/errors";
import { rateLimit } from "@/lib/rateLimit";
import { getWaitlistStatus, leaveWaitlist, WAITLIST_ERRORS } from "@/lib/waitlist";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

type Ctx = { params: Promise<{ id: string }> };

function notFound() {
  const { status, message } = WAITLIST_ERRORS.WAITLIST_NOT_FOUND;
  return jsonError(status, "WAITLIST_NOT_FOUND", message);
}

export const GET = withErrorHandling("GET /api/waitlist/:id", async (req: Request, { params }: Ctx) => {
  const limit = await rateLimit(req, "waitlist");
  if (!limit.ok) return rateLimited(limit.retryAfterSeconds);

  const { id } = await params;
  // Zły format id → null bez zapytania do bazy (Z62).
  const entry = await getWaitlistStatus(id);
  if (!entry) return notFound();
  return NextResponse.json(entry, { headers: NO_STORE });
});

export const DELETE = withErrorHandling("DELETE /api/waitlist/:id", async (req: Request, { params }: Ctx) => {
  const limit = await rateLimit(req, "waitlist");
  if (!limit.ok) return rateLimited(limit.retryAfterSeconds);

  const { id } = await params;
  const result = await leaveWaitlist(id);
  if (!result.ok) {
    const { status, message } = WAITLIST_ERRORS[result.error];
    return jsonError(status, result.error, message);
  }
  return NextResponse.json(result.response, { headers: NO_STORE });
});
