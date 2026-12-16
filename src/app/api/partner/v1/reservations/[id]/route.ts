// [E5] GET /api/partner/v1/reservations/:id — tylko rezerwacje tego partnera (CONTRACT.md §0c D37, §3).
// Właściciel: Kamil.
import { partnerError, partnerJson } from "@/lib/errors";
import { getPartnerReservation } from "@/lib/partner";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = withPartnerApi<Ctx>("GET /api/partner/v1/reservations/:id", async (_req, partner, { params }) => {
  const { id } = await params;
  const reservation = await getPartnerReservation(partner, id);
  if (!reservation) return partnerError(404, "RESERVATION_NOT_FOUND", "Nie znaleziono rezerwacji.");
  return partnerJson(reservation);
});

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/reservations/:id", ["GET"]);
