// [E5] POST /api/partner/v1/reservations/:id/confirm — sprzedaż przez partnera bez płatności
// (CONTRACT.md §0c D38, §3). Właściciel: Kamil.
import { partnerError, partnerJson } from "@/lib/errors";
import { confirmPartnerReservation } from "@/lib/partner";
import { withPartnerApi } from "@/lib/partnerAuth";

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
