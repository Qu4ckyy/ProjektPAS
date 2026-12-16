// [E5] POST /api/partner/v1/reservations/:id/confirm — sprzedaż przez partnera bez płatności
// (CONTRACT.md §0c D38, §3). Właściciel: Kamil.
import { partnerError, partnerJson } from "@/lib/errors";
import { confirmPartnerReservation } from "@/lib/partner";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const POST = withPartnerApi<Ctx>(
  "POST /api/partner/v1/reservations/:id/confirm",
  async (_req, partner, { params }) => {
    const { id } = await params;
    const result = await confirmPartnerReservation(partner, id);
    if (!result.ok) return partnerError(result.status, result.code, result.message);
    return partnerJson({ code: result.code });
  },
);

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/reservations/:id/confirm", ["POST"]);
