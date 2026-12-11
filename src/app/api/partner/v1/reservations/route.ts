// [E5] POST /api/partner/v1/reservations — rezerwacja dla klienta partnera, opcjonalny Idempotency-Key
// (CONTRACT.md §0c D37, D39, D45, §3). Właściciel: Kamil.
// Kolejność: auth → limit (withPartnerApi) → body (≤ 10 kB, JSON obiekt) → walidacja pól → Idempotency-Key
// → reservePartnerSeat. 400 walidacji nie trafia do zapisanych odpowiedzi (D39).
import { partnerError } from "@/lib/errors";
import { readIdempotencyKey, withIdempotency } from "@/lib/idempotency";
import { reservePartnerSeat } from "@/lib/partner";
import { partnerMethodNotAllowed, readPartnerBody, withPartnerApi } from "@/lib/partnerAuth";
import type { PartnerCreateReservationResponse } from "@/lib/types";
import { validateReservationBody } from "@/lib/validation";

export const dynamic = "force-dynamic";

export const POST = withPartnerApi("POST /api/partner/v1/reservations", async (req, partner) => {
  const body = await readPartnerBody(req);
  if (!body.ok) return body.response;
  const input = validateReservationBody(body.value);
  if (!input.ok) return partnerError(400, "VALIDATION_ERROR", input.message);
  const key = readIdempotencyKey(req);
  if (!key.ok) return key.response;

  return withIdempotency(partner._id, key.key, body.value, async () => {
    const result = await reservePartnerSeat(partner, body.value, "api");
    if (!result.ok) return { status: result.status, body: { error: { code: result.code, message: result.message } } };
    const res: PartnerCreateReservationResponse = {
      reservationId: result.reservationId,
      expiresAt: result.expiresAt.toISOString(),
    };
    return { status: result.status, body: res };
  });
});

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/reservations", ["POST"]);
