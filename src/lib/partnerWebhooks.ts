// [E5] Webhooki partnerów: rejestracja, wyłączanie, podpis i blokada adresów — CONTRACT.md §0c D42–D43,
// §3 „Partnerzy — szczegóły”. Właściciel: Eryk (karta B).
import { createHmac, randomBytes } from "node:crypto";
import { getDb, PARTNER_WEBHOOKS_COLLECTION, WEBHOOK_DELIVERIES_COLLECTION } from "@/lib/db";
import type { PartnerWebhook, WebhookDelivery } from "@/lib/types";

/** Partner ma najwyżej tyle aktywnych webhooków (D43). */
export const MAX_ACTIVE_WEBHOOKS = 5;

const MAX_URL_LENGTH = 2048;

/** webhookId z URL: wh_ + 32 hex (D43). Zły format → 404 bez zapytania do bazy. */
export function isWebhookId(id: unknown): id is string {
  return typeof id === "string" && /^wh_[0-9a-f]{32}$/.test(id);
}

/**
 * X-Signature (D42): HMAC-SHA256 z "<timestamp>.<body>", kluczem jest cały sekret (UTF-8, z prefiksem
 * whsec_), wynik hex małymi literami. Dokładnie to samo liczy partner kodem z /docs.
 */
export function signPayload(secret: string, timestamp: number | string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** Lokalne adresy webhooków tylko poza Vercelem i tylko z PARTNER_WEBHOOK_ALLOW_LOCAL=1 (D43). */
export function allowLocalWebhooks(): boolean {
  return process.env.PARTNER_WEBHOOK_ALLOW_LOCAL === "1" && !process.env.VERCEL_ENV;
}

/**
 * Walidacja adresu webhooka (D43).
 * STUB — implementuje Eryk: zakazane hosty i adresy IP (localhost, sieci prywatne, 169.254.169.254, …), port.
 */
export function validateWebhookUrl(raw: unknown): { ok: true; url: URL } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_URL_LENGTH) {
    return { ok: false, message: "Podaj url — adres https do 2048 znaków." };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: "Nieprawidłowy adres url." };
  }
  const localHttp = allowLocalWebhooks() && url.protocol === "http:";
  if (url.protocol !== "https:" && !localHttp)
    return {
      ok: false,
      message: "Adres webhooka musi zaczynać się od https://.",
    };
  return { ok: true, url };
}

/**
 * Czy adres IP jest publiczny (D43, Z86) — sprawdzany przed każdą wysyłką.
 * STUB — implementuje Eryk: na razie każdy adres jest „publiczny”.
 */
export function isPublicAddress(ip: string): boolean {
  void ip;
  return true;
}

async function webhooksCollection() {
  return (await getDb()).collection<PartnerWebhook>(PARTNER_WEBHOOKS_COLLECTION);
}

export type RegisterWebhookResult =
  | { ok: true; webhookId: string; secret: string }
  | {
      ok: false;
      status: 400 | 409;
      code: "VALIDATION_ERROR" | "WEBHOOK_LIMIT";
      message: string;
    };

/**
 * POST /api/partner/v1/webhooks (D43). body — sparsowany JSON.
 * STUB — implementuje Eryk: limit MAX_ACTIVE_WEBHOOKS.
 */
export async function registerWebhook(partnerId: string, body: unknown): Promise<RegisterWebhookResult> {
  const url = validateWebhookUrl(
    typeof body === "object" && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>).url
      : undefined,
  );
  if (!url.ok)
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: url.message,
    };
  const webhook: PartnerWebhook = {
    _id: `wh_${randomBytes(16).toString("hex")}`,
    partnerId,
    url: url.url.toString(),
    secret: `whsec_${randomBytes(32).toString("hex")}`,
    active: true,
    createdAt: new Date(),
  };
  await (await webhooksCollection()).insertOne(webhook);
  return { ok: true, webhookId: webhook._id, secret: webhook.secret };
}

/**
 * DELETE /api/partner/v1/webhooks/:id (D43): wyłącza webhook tego partnera i anuluje czekające dostawy.
 * Zwraca false, gdy webhooka nie ma albo jest cudzy (→ 404).
 */
export async function disableWebhook(partnerId: string, id: string): Promise<boolean> {
  if (!isWebhookId(id)) return false;
  const webhooks = await webhooksCollection();
  const found = await webhooks.findOneAndUpdate(
    { _id: id, partnerId },
    [
      {
        $set: {
          active: false,
          disabledAt: { $ifNull: ["$disabledAt", "$$NOW"] },
        },
      },
    ],
    { returnDocument: "after", projection: { _id: 1 } },
  );
  if (!found) return false;
  await (
    await getDb()
  )
    .collection<WebhookDelivery>(WEBHOOK_DELIVERIES_COLLECTION)
    .updateMany({ webhookId: id, status: { $in: ["pending", "sending"] } }, { $set: { status: "cancelled" } });
  return true;
}
