// [E5] POST /api/partner/v1/reservations — rezerwacja dla klienta partnera, opcjonalny Idempotency-Key
// (CONTRACT.md §0c D37, D39, D45, §3). Właściciel: Kamil.
import { partnerError } from "@/lib/errors";
import { withIdempotency } from "@/lib/idempotency";
import { reservePartnerSeat } from "@/lib/partner";
import { withPartnerApi } from "@/lib/partnerAuth";
import type { PartnerCreateReservationResponse } from "@/lib/types";
import { readJsonBody } from "@/lib/validation";

export const dynamic = "force-dynamic";

export const POST = withPartnerApi("POST /api/partner/v1/reservations", async (req, partner) => {
  const body = await readJsonBody(req);
  if (!body.ok) return partnerError(400, "VALIDATION_ERROR", body.message);

  return withIdempotency(partner._id, req.headers.get("idempotency-key"), body.value, async () => {
    const result = await reservePartnerSeat(partner, body.value, "api");
    if (!result.ok)
      return {
        status: result.status,
        body: { error: { code: result.code, message: result.message } },
      };
    const res: PartnerCreateReservationResponse = {
      reservationId: result.reservationId,
      expiresAt: result.expiresAt.toISOString(),
    };
    return { status: result.status, body: res };
  });
});
