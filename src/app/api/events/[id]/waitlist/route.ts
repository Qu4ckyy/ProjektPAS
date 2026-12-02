// POST /api/events/:id/waitlist — zapis na listę oczekujących (CONTRACT.md §3 [E4] „Zapis”). Właściciel: Kamil.
import { NextResponse } from "next/server";
import { jsonError, rateLimited, withErrorHandling } from "@/lib/errors";
import { rateLimit } from "@/lib/rateLimit";
import type { JoinWaitlistResponse } from "@/lib/types";
import { readJsonBody, validateWaitlistBody } from "@/lib/validation";
import { joinWaitlist, WAITLIST_ERRORS } from "@/lib/waitlist";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

type Ctx = { params: Promise<{ id: string }> };

export const POST = withErrorHandling("POST /api/events/:id/waitlist", async (req: Request, { params }: Ctx) => {
  // Limit przed walidacją — liczą się też złe żądania (D7, Z61).
  const limit = await rateLimit(req, "waitlist");
  if (!limit.ok) return rateLimited(limit.retryAfterSeconds);

  const body = await readJsonBody(req);
  if (!body.ok) return jsonError(400, "VALIDATION_ERROR", body.message);
  const input = validateWaitlistBody(body.value);
  if (!input.ok) return jsonError(400, "VALIDATION_ERROR", input.message);

  const { id } = await params;
  const result = await joinWaitlist(id, input.value);
  if (!result.ok) {
    const { status, message } = WAITLIST_ERRORS[result.error];
    return jsonError(status, result.error, message);
  }
  const res: JoinWaitlistResponse = { waitlistId: result.waitlistId, position: result.position };
  // Powtórzony zapis tego samego e-maila → 200 z tym samym waitlistId (D23, Z60), nowy → 201.
  return NextResponse.json(res, { status: result.created ? 201 : 200, headers: NO_STORE });
});
