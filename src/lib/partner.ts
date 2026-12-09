// [E5] Jedna logika rezerwacji dla API partnera (karta A) i MCP (karta C) — CONTRACT.md §0c D37–D40, D45,
// §3 „Partnerzy — szczegóły”. Właściciel: Kamil (karta A). Route'y i narzędzia MCP to tylko adaptery:
// partnerId zawsze z klucza (Partner), nigdy z body ani argumentów narzędzia (Z93).
import { ObjectId, type Collection } from "mongodb";
import { runAfterResponse } from "@/lib/after";
import { getDb, isDuplicateKeyError, RESERVATIONS_COLLECTION } from "@/lib/db";
import { getEvent, getEvents } from "@/lib/events";
import { notifyPartner } from "@/lib/partnerEvents";
import { generateCode } from "@/lib/payments";
import { createReservation, getReservation, RESERVATION_ERRORS } from "@/lib/reservations";
import type {
  ErrorCode,
  EventDetailsResponse,
  Partner,
  PartnerChannel,
  PartnerReservationResponse,
  Reservation,
  TrainEvent,
} from "@/lib/types";
import { isReservationId, validateReservationBody } from "@/lib/validation";
import { getEventAvailability } from "@/lib/waitlist";

/** Najwyżej tyle nieopłaconych, ważnych rezerwacji partnera naraz — API i MCP razem (D45, Z92). */
export const PARTNER_MAX_HELD = 30;

/** Ile razy losujemy nowy kod biletu przy kolizji unikalnego indeksu (jak acceptPayment). */
const MAX_CODE_ATTEMPTS = 5;

export type PartnerFailure = {
  ok: false;
  status: number;
  code: ErrorCode;
  message: string;
};

export type ReservePartnerSeatResult =
  | {
      ok: true;
      status: 200 | 201;
      reservationId: string;
      expiresAt: Date;
      amount: number;
    }
  | PartnerFailure;

export type ConfirmPartnerReservationResult = { ok: true; code: string } | PartnerFailure;

/** Komunikaty kodów [E5] (§4) — wspólne dla REST i MCP. */
export const PARTNER_MESSAGES = {
  NOT_FOUND: "Nie ma takiego endpointu.",
  PARTNER_HOLD_LIMIT: `Masz już ${PARTNER_MAX_HELD} nieopłaconych rezerwacji — potwierdź albo poczekaj, aż wygasną.`,
  ASSISTANT_RESERVATION: "Rezerwację asystenta opłaca klient przez link do płatności.",
} as const;

async function reservationsCollection(): Promise<Collection<Reservation>> {
  return (await getDb()).collection<Reservation>(RESERVATIONS_COLLECTION);
}

function failure(code: keyof typeof RESERVATION_ERRORS, message?: string): PartnerFailure {
  const known = RESERVATION_ERRORS[code];
  return {
    ok: false,
    status: known.status,
    code,
    message: message ?? known.message,
  };
}

/** GET /api/partner/v1/events — to samo co publiczne GET /api/events. */
export async function getPartnerEvents(): Promise<TrainEvent[]> {
  return getEvents();
}

/** GET /api/partner/v1/events/:id — to samo co publiczne GET /api/events/:id (z przesunięciem kolejki i soldOut). */
export async function getPartnerEventDetails(id: string): Promise<EventDetailsResponse | null> {
  const event = await getEvent(id);
  if (!event) return null;
  const { takenSeats, soldOut } = await getEventAvailability(event);
  return { event, takenSeats, soldOut };
}

/**
 * Rezerwacja dla partnera (REST: channel "api", MCP: "mcp"). Walidacja jak w publicznym API — MCP nie ma
 * własnych reguł (D40). Pola partnerId / channel / amount z body są ignorowane (Z93).
 * STUB — implementuje Kamil: limit PARTNER_MAX_HELD (D45).
 */
export async function reservePartnerSeat(
  partner: Pick<Partner, "_id">,
  body: unknown,
  channel: PartnerChannel,
): Promise<ReservePartnerSeatResult> {
  const input = validateReservationBody(body);
  if (!input.ok)
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: input.message,
    };

  const result = await createReservation(input.value, {
    partnerId: partner._id,
    channel,
  });
  if (!result.ok) return failure(result.error, result.message);
  return {
    ok: true,
    status: result.replay ? 200 : 201,
    reservationId: result.reservationId,
    expiresAt: result.expiresAt,
    amount: result.amount,
  };
}

/**
 * Rezerwacja tego partnera albo null (zły id, nie ma, cudza albo ze strony — D37, Z77). Najpierw
 * notifyPartner (karta B) — po nim stan jest końcowy (wygasła rezerwacja zamknięta, zdarzenie utworzone).
 */
export async function getPartnerReservation(
  partner: Pick<Partner, "_id">,
  id: string,
): Promise<PartnerReservationResponse | null> {
  if (!isReservationId(id)) return null;
  const reservations = await reservationsCollection();
  const owned = await reservations.findOne(
    { _id: new ObjectId(id), "partner.id": partner._id },
    { projection: { _id: 1 } },
  );
  if (!owned) return null;
  await notifyPartner(id);
  const reservation = await getReservation(id);
  if (!reservation) return null;
  // Jawna lista pól — bez e-maila, imienia i danych partnera (Z89).
  return {
    reservationId: reservation.reservationId,
    eventId: reservation.eventId,
    seatId: reservation.seatId,
    status: reservation.status,
    expiresAt: reservation.expiresAt,
    ...(reservation.status === "paid" && reservation.code ? { code: reservation.code } : {}),
  };
}

/**
 * Sprzedaż przez partnera (D38): jedno atomowe held → paid bez Stripe, punktów i maila z biletem.
 * STUB — implementuje Kamil: na razie każde „nie trafiło” → 404 (bez 200 z tym samym kodem, 409 i 410).
 */
export async function confirmPartnerReservation(
  partner: Pick<Partner, "_id">,
  id: string,
): Promise<ConfirmPartnerReservationResult> {
  if (!isReservationId(id)) return failure("RESERVATION_NOT_FOUND");
  const reservations = await reservationsCollection();
  const _id = new ObjectId(id);

  for (let attempt = 0; ; attempt++) {
    try {
      const now = new Date();
      const paid = await reservations.findOneAndUpdate(
        {
          _id,
          "partner.id": partner._id,
          "partner.channel": "api",
          status: "held",
          active: true,
          expiresAt: { $gt: now },
        },
        [
          {
            $set: {
              status: "paid",
              code: generateCode(),
              paidAt: now,
              "partner.confirmedAt": now,
              pointsUsed: 0,
              cardAmount: "$amount",
              pointsEarned: 0,
              ticketEmail: { status: "skipped", attempts: 0, at: now },
            },
          },
        ],
        { returnDocument: "after", projection: { code: 1 } },
      );
      if (paid?.code) {
        await runAfterResponse("partner:confirm", () => notifyPartner(id));
        return { ok: true, code: paid.code };
      }
      return failure("RESERVATION_NOT_FOUND");
    } catch (err) {
      // Kolizja kodu z unikalnym indeksem — losujemy nowy.
      if (!isDuplicateKeyError(err) || attempt === MAX_CODE_ATTEMPTS - 1) throw err;
    }
  }
}
