// [E5] DELETE /api/partner/v1/webhooks/:id — wyłącza wysyłanie na ten adres (CONTRACT.md §0c D43, §3).
// Właściciel: Eryk.
import { partnerError, partnerJson } from "@/lib/errors";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";
import { disableWebhook } from "@/lib/partnerWebhooks";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const DELETE = withPartnerApi<Ctx>("DELETE /api/partner/v1/webhooks/:id", async (_req, partner, { params }) => {
  const { id } = await params;
  if (!(await disableWebhook(partner._id, id)))
    return partnerError(404, "WEBHOOK_NOT_FOUND", "Nie znaleziono webhooka.");
  return partnerJson({ webhookId: id, active: false });
});

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { GET, POST, PUT, PATCH } = partnerMethodNotAllowed("/api/partner/v1/webhooks/:id", ["DELETE"]);
