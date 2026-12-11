// [E5] POST /api/partner/v1/webhooks — rejestracja adresu na zdarzenia (CONTRACT.md §0c D43, §3).
// Właściciel: Eryk.
import { partnerError, partnerJson } from "@/lib/errors";
import { partnerMethodNotAllowed, withPartnerApi } from "@/lib/partnerAuth";
import { registerWebhook } from "@/lib/partnerWebhooks";
import type { PartnerWebhookCreatedResponse } from "@/lib/types";
import { readJsonBody } from "@/lib/validation";

export const dynamic = "force-dynamic";

export const POST = withPartnerApi("POST /api/partner/v1/webhooks", async (req, partner) => {
  const body = await readJsonBody(req);
  if (!body.ok) return partnerError(400, "VALIDATION_ERROR", body.message);
  const result = await registerWebhook(partner._id, body.value);
  if (!result.ok) return partnerError(result.status, result.code, result.message);
  const res: PartnerWebhookCreatedResponse = {
    webhookId: result.webhookId,
    secret: result.secret,
  };
  return partnerJson(res, 201);
});

// Pozostałe metody → 405 METHOD_NOT_ALLOWED w formacie D35 (z Allow), a nie puste 405 z Next.
export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("/api/partner/v1/webhooks", ["POST"]);
