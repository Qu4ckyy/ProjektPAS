// POST /api/webhooks/resend — CONTRACT.md §3 [E4], D31, Z66, Z67. Właściciel: Mateusz (wyjątek w katalogu Eryka).
// Bez limitu ruchu. Surowe body — podpis Svix liczy się z dokładnie tych bajtów. Zły podpis → 400 i nic się
// nie zmienia (Z66); svix-id już w resend_events → 200 bez zmian (Z67); błąd bazy → 500, Resend ponowi.
import { NextResponse } from "next/server";
import { getDb, RESEND_EVENTS_COLLECTION } from "@/lib/db";
import { jsonError, withErrorHandling } from "@/lib/errors";
import { handleResendEvent, verifyResendSignature } from "@/lib/resendWebhook";
import type { ResendEventLog, ResendWebhookEvent } from "@/lib/types";
import { readBodyBytes } from "@/lib/validation";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

/** Zdarzenia Resend mają kilka kB; większego body nawet nie weryfikujemy. */
const MAX_WEBHOOK_BYTES = 1024 * 1024;

function invalidSignature() {
  return jsonError(400, "INVALID_SIGNATURE", "Nieprawidłowy podpis zdarzenia.");
}

export const POST = withErrorHandling("POST /api/webhooks/resend", async (req: Request) => {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error("[resend-webhook] Brak RESEND_WEBHOOK_SECRET — nie da się zweryfikować zdarzenia.");
    return invalidSignature();
  }

  const body = await readBodyBytes(req, MAX_WEBHOOK_BYTES);
  if (!body.ok) return invalidSignature();
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(body.value);
  } catch {
    return invalidSignature();
  }
  if (!verifyResendSignature(raw, req.headers, secret)) return invalidSignature();

  let event: ResendWebhookEvent;
  try {
    event = JSON.parse(raw) as ResendWebhookEvent;
  } catch {
    return invalidSignature();
  }
  const svixId = req.headers.get("svix-id") ?? "";

  // Resend ponawia webhooki — to samo zdarzenie drugi raz nic nie zmienia (Z67).
  const seen = await (await getDb()).collection<ResendEventLog>(RESEND_EVENTS_COLLECTION).findOne({ _id: svixId });
  if (!seen) await handleResendEvent(event, svixId);

  return NextResponse.json({ received: true }, { headers: NO_STORE });
});
