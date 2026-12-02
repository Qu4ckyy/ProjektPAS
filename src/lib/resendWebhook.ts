// Webhook Resend: podpis Svix i obsługa odbić (karta C) — CONTRACT.md §0b D29, D31, §3 „Webhook Resend”, Z65–Z67.
// Właściciel: Mateusz. Bez paczki svix — node:crypto.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Collection } from "mongodb";
import { getDb, isDuplicateKeyError, RESEND_EVENTS_COLLECTION, RESERVATIONS_COLLECTION, WAITLIST_COLLECTION } from "@/lib/db";
import { markOfferUndeliverable } from "@/lib/offers";
import {
  WAITLIST_ID_REGEX,
  type Reservation,
  type ResendEventLog,
  type ResendEventOutcome,
  type ResendWebhookEvent,
  type WaitlistEntry,
} from "@/lib/types";

/** Nagłówki, które Svix dokłada do każdego webhooka Resend. */
export type SvixHeaders = Pick<Headers, "get">;

/** Znacznik czasu dalej niż tyle od teraz → odrzucamy (ochrona przed powtórzeniem starego żądania, D31). */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Odbicie, którego zwycięzca (pierwsze przetworzenie) nie dokończył dłużej niż tyle — kolejne
 * przetworzenie (ponowienie Resend) zamyka ofertę samo. Chroni przed ofertą wiszącą po awarii funkcji.
 */
const STALE_BOUNCE_MS = 30_000;

/** Typy zdarzeń, które oznaczają, że mail nie dojdzie (D31). */
const UNDELIVERABLE_TYPES = new Set(["email.bounced", "email.failed"]);

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Podpis Svix (D31): HMAC-SHA256 z "<svix-id>.<svix-timestamp>.<body>" kluczem z base64 po zdjęciu "whsec_",
 * wynik base64 porównany stałoczasowo z każdym "v1,<podpis>" z nagłówka svix-signature (oddzielone spacjami).
 * Znacznik czasu najwyżej ±5 min od now. Brak któregokolwiek nagłówka albo złe dane → false.
 */
export function verifyResendSignature(rawBody: string, headers: SvixHeaders, secret: string, now: number = Date.now()): boolean {
  const id = headers.get("svix-id");
  const timestamp = headers.get("svix-timestamp");
  const signatures = headers.get("svix-signature");
  if (!id || !timestamp || !signatures || !secret) return false;

  if (!/^\d{1,15}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");

  let valid = false;
  for (const part of signatures.split(" ")) {
    const comma = part.indexOf(",");
    if (comma < 0 || part.slice(0, comma) !== "v1") continue;
    // Bez wczesnego wyjścia: każdy podpis porównany stałoczasowo.
    if (constantTimeEqual(part.slice(comma + 1), expected)) valid = true;
  }
  return valid;
}

/**
 * Tag z webhooka. Resend oddaje tagi w zdarzeniu jako obiekt { name: value } (dokumentacja webhooków),
 * a przy wysyłce przyjmuje tablicę [{ name, value }] — obsługujemy oba kształty.
 */
export function tagValue(tags: unknown, name: string): string | null {
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      if (tag && typeof tag === "object" && (tag as { name?: unknown }).name === name) {
        const value = (tag as { value?: unknown }).value;
        return typeof value === "string" ? value : null;
      }
    }
    return null;
  }
  if (tags && typeof tags === "object") {
    const value = (tags as Record<string, unknown>)[name];
    return typeof value === "string" ? value : null;
  }
  return null;
}

async function collections() {
  const db = await getDb();
  return {
    waitlist: db.collection<WaitlistEntry>(WAITLIST_COLLECTION),
    reservations: db.collection<Reservation>(RESERVATIONS_COLLECTION),
    events: db.collection<ResendEventLog>(RESEND_EVENTS_COLLECTION),
  };
}

/** Zapis oferty, którego dotyczy odbicie: po tagu waitlist_id, a bez niego po offerEmail.resendId. */
async function findOfferEntry(
  waitlist: Collection<WaitlistEntry>,
  event: ResendWebhookEvent,
  emailId: string | null,
): Promise<WaitlistEntry | null> {
  const tagged = tagValue(event.data?.tags, "waitlist_id");
  if (tagged && WAITLIST_ID_REGEX.test(tagged)) {
    const entry = await waitlist.findOne({ _id: tagged });
    if (entry) return entry;
  }
  if (!emailId) return null;
  return waitlist.findOne({ "offerEmail.resendId": emailId });
}

/**
 * Odbity mail z ofertą: offerEmail → bounced i markOfferUndeliverable (D29). Przy równoległych powtórkach
 * tego samego zdarzenia (Z67) ofertę zamyka tylko ten, kto przestawił status na bounced; późniejsze
 * ponowienie domyka ją, jeśli zwycięzca padł w połowie.
 */
async function bounceOffer(waitlist: Collection<WaitlistEntry>, entry: WaitlistEntry): Promise<void> {
  const now = new Date();
  const flipped = await waitlist.updateOne(
    { _id: entry._id, "offerEmail.status": { $ne: "bounced" } },
    { $set: { "offerEmail.status": "bounced", "offerEmail.at": now } },
  );
  if (flipped.modifiedCount === 1) {
    await markOfferUndeliverable(entry._id, "bounced");
    return;
  }
  const fresh = await waitlist.findOne({ _id: entry._id }, { projection: { status: 1, offerEmail: 1 } });
  const staleBounce = fresh?.offerEmail?.at && fresh.offerEmail.at.getTime() < now.getTime() - STALE_BOUNCE_MS;
  if (fresh?.status === "offered" && staleBounce) await markOfferUndeliverable(entry._id, "bounced");
}

/**
 * Zdarzenie z webhooka Resend (§3 „Webhook Resend”): email.bounced / email.failed → oferta niedoręczona
 * (offer_undeliverable) albo odbity mail z biletem (ticket_bounced — bilet działa dalej), nic → unmatched
 * (sendOfferEmail zastosuje je po zapisaniu resendId); inne typy → ignored. svixId → wpis w resend_events
 * dopiero po przetworzeniu (błąd w środku → Resend ponowi). Błąd bazy rzuca — route odpowiada 500.
 */
export async function handleResendEvent(event: ResendWebhookEvent, svixId?: string): Promise<ResendEventOutcome> {
  const { waitlist, reservations, events } = await collections();
  const type = typeof event?.type === "string" ? event.type : "";
  const emailId = typeof event?.data?.email_id === "string" && event.data.email_id ? event.data.email_id : null;

  let outcome: ResendEventOutcome = "ignored";
  if (UNDELIVERABLE_TYPES.has(type)) {
    const entry = await findOfferEntry(waitlist, event, emailId);
    if (entry) {
      await bounceOffer(waitlist, entry);
      outcome = "offer_undeliverable";
    } else if (
      emailId &&
      (await reservations.updateOne({ "ticketEmail.resendId": emailId }, { $set: { "ticketEmail.status": "bounced" } }))
        .matchedCount > 0
    ) {
      // Tylko informacja — bilet jest opłacony i działa bez maila (D19).
      outcome = "ticket_bounced";
    } else {
      outcome = "unmatched";
    }
  }

  if (svixId) {
    try {
      await events.insertOne({ _id: svixId, type: type.slice(0, 100), emailId, outcome, receivedAt: new Date() });
    } catch (err) {
      // To samo zdarzenie przetworzone równolegle — wpis już jest.
      if (!isDuplicateKeyError(err)) throw err;
    }
  }
  return outcome;
}
