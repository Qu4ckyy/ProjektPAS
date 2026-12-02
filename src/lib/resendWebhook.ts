// Webhook Resend: podpis Svix i obsługa odbić (karta C) — CONTRACT.md §0b D31, §3 „Webhook Resend”, Z65–Z67.
// Właściciel: Mateusz.
//
// STUB — implementuje Mateusz (prompt M2). Zaślepka odrzuca każdy podpis, więc route zawsze daje 400
// i nic w bazie się nie zmienia — bez prawdziwej weryfikacji nie wolno ruszać ofert (Z66).
import type { ResendEventOutcome, ResendWebhookEvent } from "@/lib/types";

/** Nagłówki, które Svix dokłada do każdego webhooka Resend. */
export type SvixHeaders = Pick<Headers, "get">;

/**
 * Podpis Svix: HMAC-SHA256 z "<svix-id>.<svix-timestamp>.<body>" kluczem z base64 po zdjęciu "whsec_",
 * porównany stałoczasowo z każdym "v1,<podpis>"; znacznik czasu najwyżej ±5 min od now.
 */
export function verifyResendSignature(rawBody: string, headers: SvixHeaders, secret: string, now: number = Date.now()): boolean {
  void rawBody;
  void headers;
  void secret;
  void now;
  return false;
}

/**
 * email.bounced / email.failed → oferta niedoręczona (markOfferUndeliverable) albo mail z biletem odbity;
 * inne typy → ignored. svixId — wpis w resend_events po przetworzeniu (Z67).
 */
export async function handleResendEvent(event: ResendWebhookEvent, svixId?: string): Promise<ResendEventOutcome> {
  void event;
  void svixId;
  return "ignored";
}
